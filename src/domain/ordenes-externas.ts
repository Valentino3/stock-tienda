import { and, asc, eq, isNull, lte, or, sql } from "drizzle-orm";
import { ordenesExternasPendientes, storeIntegrations } from "@/db/schema";
import {
  aplicarVentaExterna, esperaReintento, esProveedor, revertirVentaExterna,
  type LineaExterna, type Proveedor,
} from "@/domain/sync-stock";
import { createSyncNotification } from "@/domain/notifications";

/**
 * Órdenes que llegan de una plataforma por webhook.
 *
 * El webhook no procesa: anota la orden (`anotarOrdenExterna`) y contesta. La
 * plataforma corta a los 3 segundos, y leer la orden por su API más descontar
 * stock no siempre entra. Después, `procesarOrdenesPendientes` lee cada orden
 * anotada y aplica su estado ACTUAL (`reconciliarOrdenExterna`).
 *
 * Leer el estado actual en vez de confiar en el aviso es lo que hace que el
 * orden de llegada no importe: si "cancelada" llega antes que "creada", las
 * dos lecturas dicen "cancelada" y no se descuenta nada.
 */

/** Lo que importa de una orden de la plataforma, ya traducido. */
export type OrdenExterna = {
  cancelada: boolean;
  lineas: LineaExterna[];
  /** Cuándo se creó en la plataforma, si se sabe. Ver `desde` en `procesarOrdenesPendientes`. */
  creadaEn?: Date | null;
};

/**
 * Anota que una orden cambió. Devuelve la tienda, o null si la tienda de la
 * plataforma no está conectada a ninguna de acá (o se desconectó): ese aviso
 * se descarta, porque no hay stock que tocar.
 */
export async function anotarOrdenExterna(
  db: any,
  input: { provider: Proveedor; externalStoreId: string; externalOrderId: string },
): Promise<{ storeId: number } | null> {
  if (!esProveedor(input.provider)) throw new Error("PROVEEDOR_INVALIDO");
  const orderId = input.externalOrderId?.trim();
  if (!orderId) throw new Error("ORDEN_SIN_ID");
  const [integracion] = await db.select({ storeId: storeIntegrations.storeId })
    .from(storeIntegrations)
    .where(and(
      eq(storeIntegrations.provider, input.provider),
      eq(storeIntegrations.externalStoreId, input.externalStoreId),
      eq(storeIntegrations.activa, true),
    ));
  if (!integracion) return null;

  await db.insert(ordenesExternasPendientes)
    .values({ storeId: integracion.storeId, provider: input.provider, externalOrderId: orderId })
    .onConflictDoUpdate({
      target: [ordenesExternasPendientes.storeId, ordenesExternasPendientes.provider, ordenesExternasPendientes.externalOrderId],
      set: {
        recibidaEn: sql`now()`,
        version: sql`${ordenesExternasPendientes.version} + 1`,
        intentos: 0, ultimoError: null, proximoIntento: null,
      },
    });
  return { storeId: integracion.storeId };
}

/**
 * Deja el stock de acá como corresponde al estado actual de la orden:
 * cancelada devuelve lo descontado, cualquier otro estado lo descuenta (una
 * sola vez). Las dos cosas son idempotentes, así que reconciliar la misma
 * orden diez veces es lo mismo que una.
 */
export async function reconciliarOrdenExterna(
  db: any,
  input: { storeId: number; provider: Proveedor; externalOrderId: string; orden: OrdenExterna },
) {
  if (input.orden.cancelada) {
    return revertirVentaExterna(db, {
      storeId: input.storeId, provider: input.provider, externalOrderId: input.externalOrderId,
    });
  }
  // Una línea en 0 (la plataforma a veces deja la línea de un producto
  // borrado) no es una venta: se saca antes de validar.
  const lineas = input.orden.lineas.filter((l) => l.cantidad > 0);
  return aplicarVentaExterna(db, {
    storeId: input.storeId, provider: input.provider, externalOrderId: input.externalOrderId,
    lineas, reabrir: true,
  });
}

export type ResultadoOrdenes = { procesadas: number; fallidas: number; descartadas: number };

/**
 * Procesa las órdenes anotadas de una tienda. `leerOrden` habla con la
 * plataforma; devuelve null si la orden no existe (se borró), y tira si no
 * pudo leerla (red, token, límite): eso se reintenta más tarde.
 *
 * Sin transacción alrededor, por lo mismo que el empuje: hay HTTP en el medio.
 * La fila se borra solo si no llegó otro aviso mientras se procesaba.
 */
export async function procesarOrdenesPendientes(
  db: any,
  input: {
    storeId: number; provider: Proveedor;
    leerOrden: (externalOrderId: string) => Promise<OrdenExterna | null>;
    /**
     * Órdenes creadas antes de esto se descartan: son de antes de conectar,
     * y su venta ya estaba en el stock de acá. Sin esto, el aviso de que una
     * orden vieja se despachó la descontaría por primera vez.
     */
    desde?: Date | null;
    limite?: number; ahora?: Date;
  },
): Promise<ResultadoOrdenes> {
  const ahora = input.ahora ?? new Date();
  const resultado: ResultadoOrdenes = { procesadas: 0, fallidas: 0, descartadas: 0 };
  const pendientes = await db.select().from(ordenesExternasPendientes)
    .where(and(
      eq(ordenesExternasPendientes.storeId, input.storeId),
      eq(ordenesExternasPendientes.provider, input.provider),
      or(isNull(ordenesExternasPendientes.proximoIntento), lte(ordenesExternasPendientes.proximoIntento, ahora)),
    ))
    .orderBy(asc(ordenesExternasPendientes.recibidaEn))
    .limit(input.limite ?? 50);

  for (const p of pendientes as any[]) {
    try {
      const orden = await input.leerOrden(p.externalOrderId);
      const vieja = orden?.creadaEn && input.desde && orden.creadaEn.getTime() < input.desde.getTime();
      if (orden == null || vieja) {
        resultado.descartadas++;
      } else {
        await reconciliarOrdenExterna(db, {
          storeId: input.storeId, provider: input.provider, externalOrderId: p.externalOrderId, orden,
        });
        resultado.procesadas++;
      }
      await db.delete(ordenesExternasPendientes).where(and(
        eq(ordenesExternasPendientes.storeId, p.storeId),
        eq(ordenesExternasPendientes.provider, p.provider),
        eq(ordenesExternasPendientes.externalOrderId, p.externalOrderId),
        eq(ordenesExternasPendientes.version, p.version),
      ));
    } catch (err) {
      const intentos = p.intentos + 1;
      const mensaje = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      await db.update(ordenesExternasPendientes)
        .set({
          intentos, ultimoError: mensaje,
          proximoIntento: new Date(ahora.getTime() + esperaReintento(intentos)),
        })
        .where(and(
          eq(ordenesExternasPendientes.storeId, p.storeId),
          eq(ordenesExternasPendientes.provider, p.provider),
          eq(ordenesExternasPendientes.externalOrderId, p.externalOrderId),
          eq(ordenesExternasPendientes.version, p.version),
        ));
      // Un aviso por orden, la primera vez que falla: si la plataforma está
      // caída, veinte órdenes no son veinte avisos repetidos cada hora.
      if (intentos === 1) {
        await createSyncNotification(db, {
          storeId: input.storeId, userId: null, type: "sync_externa",
          label: `Orden #${p.externalOrderId}`,
          message: `No se pudo leer la orden #${p.externalOrderId} de la plataforma (${mensaje}). Se reintenta sola; si sigue, revisá la conexión en Integraciones.`,
        });
      }
      resultado.fallidas++;
    }
  }
  return resultado;
}
