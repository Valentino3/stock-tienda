import { and, asc, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import { externalOrders, ordenesExternasPendientes, storeIntegrations } from "@/db/schema";
import {
  ajustarVentaExterna, aplicarVentaExterna, esperaReintento, esProveedor, revertirVentaExterna,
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
  input: { provider: Proveedor; externalStoreId: string; externalOrderId: string; ahora?: Date },
): Promise<{ storeId: number } | null> {
  if (!esProveedor(input.provider)) throw new Error("PROVEEDOR_INVALIDO");
  const ahora = input.ahora ?? new Date();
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
    // La hora sale de JS, no de `now()`: se compara contra la hora de JS al
    // procesar, y una base en otra zona horaria correría la cuenta horas.
    .values({ storeId: integracion.storeId, provider: input.provider, externalOrderId: orderId, recibidaEn: ahora })
    .onConflictDoUpdate({
      target: [ordenesExternasPendientes.storeId, ordenesExternasPendientes.provider, ordenesExternasPendientes.externalOrderId],
      set: {
        recibidaEn: ahora,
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
  const r = await aplicarVentaExterna(db, {
    storeId: input.storeId, provider: input.provider, externalOrderId: input.externalOrderId,
    lineas, reabrir: true,
  });
  if (r.estado !== "duplicada") return r;
  // Ya estaba aplicada: si la editaron allá (sacaron una línea, cambiaron
  // una cantidad), se corrige la diferencia.
  return ajustarVentaExterna(db, {
    storeId: input.storeId, provider: input.provider, externalOrderId: input.externalOrderId, lineas,
  });
}

export type ResultadoOrdenes = { procesadas: number; fallidas: number; descartadas: number };

/** Cuánto dura la marca de "procesando" de una orden si el proceso se cae a mitad. */
const PROCESANDO_MS = 2 * 60_000;
/** Una orden recién creada puede no estar todavía en la API de la plataforma. */
const RECIENTE_MS = 10 * 60_000;
/** Vueltas por orden si siguen llegando avisos mientras se procesa. */
const VUELTAS = 3;

class OrdenTodaviaNoDisponible extends Error {
  constructor() { super("La plataforma todavía no devuelve la orden."); }
}

/**
 * Procesa las órdenes anotadas de una tienda. `leerOrden` habla con la
 * plataforma; devuelve null si la orden no existe, y tira si no pudo leerla
 * (red, token, límite): eso se reintenta más tarde.
 *
 * Sin transacción alrededor, por lo mismo que el empuje: hay HTTP en el medio.
 * En su lugar, cada orden se reserva con `procesandoHasta` antes de leerla,
 * así dos procesos no la aplican a la vez con lecturas distintas (uno la lee
 * abierta, el otro cancelada, y la cancelación corre antes de que exista el
 * descuento). Si mientras se procesaba llegó otro aviso (subió `version`), se
 * vuelve a leer en la misma pasada; la fila se borra solo cuando lo aplicado
 * es lo último que se avisó.
 */
export async function procesarOrdenesPendientes(
  db: any,
  input: {
    storeId: number; provider: Proveedor;
    leerOrden: (externalOrderId: string) => Promise<OrdenExterna | null>;
    /**
     * Órdenes creadas antes de esto se descartan: son de antes de conectar,
     * y su venta ya estaba en el stock de acá. Sin esto, el aviso de que una
     * orden vieja se despachó la descontaría por primera vez. Una orden que
     * YA se descontó no se descarta nunca: su cancelación tiene que volver.
     */
    desde?: Date | null;
    limite?: number; ahora?: Date;
  },
): Promise<ResultadoOrdenes> {
  const ahora = input.ahora ?? new Date();
  const resultado: ResultadoOrdenes = { procesadas: 0, fallidas: 0, descartadas: 0 };
  const libre = or(isNull(ordenesExternasPendientes.procesandoHasta), lt(ordenesExternasPendientes.procesandoHasta, ahora));
  const candidatas = await db.select().from(ordenesExternasPendientes)
    .where(and(
      eq(ordenesExternasPendientes.storeId, input.storeId),
      eq(ordenesExternasPendientes.provider, input.provider),
      or(isNull(ordenesExternasPendientes.proximoIntento), lte(ordenesExternasPendientes.proximoIntento, ahora)),
      libre,
    ))
    .orderBy(asc(ordenesExternasPendientes.recibidaEn))
    .limit(input.limite ?? 50);

  for (const c of candidatas as any[]) {
    const clave = and(
      eq(ordenesExternasPendientes.storeId, c.storeId),
      eq(ordenesExternasPendientes.provider, c.provider),
      eq(ordenesExternasPendientes.externalOrderId, c.externalOrderId),
    );
    // Reservarla. Si otro proceso la tomó entre la lectura y acá, se saltea.
    const [reservada] = await db.update(ordenesExternasPendientes)
      .set({ procesandoHasta: new Date(ahora.getTime() + PROCESANDO_MS) })
      .where(and(clave, libre))
      .returning();
    if (!reservada) continue;

    let fila = reservada;
    try {
      for (let vuelta = 0; vuelta < VUELTAS; vuelta++) {
        const orden = await input.leerOrden(fila.externalOrderId);
        const reciente = ahora.getTime() - new Date(fila.recibidaEn).getTime() < RECIENTE_MS;
        if (orden == null && reciente && fila.intentos < 3) throw new OrdenTodaviaNoDisponible();
        if (orden == null || (await esViejaSinAplicar(db, input, fila.externalOrderId, orden))) {
          resultado.descartadas++;
        } else {
          await reconciliarOrdenExterna(db, {
            storeId: input.storeId, provider: input.provider, externalOrderId: fila.externalOrderId, orden,
          });
          resultado.procesadas++;
        }
        const borradas = await db.delete(ordenesExternasPendientes)
          .where(and(clave, eq(ordenesExternasPendientes.version, fila.version)))
          .returning({ v: ordenesExternasPendientes.version });
        if (borradas.length > 0) break;
        // Llegó otro aviso mientras tanto: se relee la orden con lo último.
        const [nueva] = await db.select().from(ordenesExternasPendientes).where(clave);
        if (!nueva) break;
        fila = nueva;
      }
    } catch (err) {
      const intentos = fila.intentos + 1;
      const mensaje = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      await db.update(ordenesExternasPendientes)
        .set({ intentos, ultimoError: mensaje, proximoIntento: new Date(ahora.getTime() + esperaReintento(intentos)) })
        .where(and(clave, eq(ordenesExternasPendientes.version, fila.version)));
      // Un aviso por orden, la primera vez que falla de verdad: si la
      // plataforma está caída, veinte órdenes no son veinte avisos cada hora.
      // Y si el aviso mismo falla, que no frene al resto de las órdenes.
      if (intentos === 1 && !(err instanceof OrdenTodaviaNoDisponible)) {
        try {
          await createSyncNotification(db, {
            storeId: input.storeId, userId: null, type: "sync_externa",
            label: `Orden #${fila.externalOrderId}`,
            message: `No se pudo procesar la orden #${fila.externalOrderId} de la plataforma (${mensaje}). Se reintenta sola; si sigue, revisá la conexión en Integraciones.`,
          });
        } catch (e) {
          console.error("[sync] aviso de orden:", e instanceof Error ? e.message : e);
        }
      }
      resultado.fallidas++;
    } finally {
      // Si la fila sigue (falló, o quedó un aviso sin aplicar), se libera
      // para la próxima pasada.
      await db.update(ordenesExternasPendientes).set({ procesandoHasta: null }).where(clave);
    }
  }
  return resultado;
}

/** Creada antes de conectar y nunca descontada acá: no es asunto nuestro. */
async function esViejaSinAplicar(
  db: any,
  input: { storeId: number; provider: Proveedor; desde?: Date | null },
  externalOrderId: string,
  orden: OrdenExterna,
): Promise<boolean> {
  if (!orden.creadaEn || !input.desde || orden.creadaEn.getTime() >= input.desde.getTime()) return false;
  const [aplicada] = await db.select({ id: externalOrders.id }).from(externalOrders).where(and(
    eq(externalOrders.storeId, input.storeId), eq(externalOrders.provider, input.provider),
    eq(externalOrders.externalOrderId, externalOrderId),
  ));
  return !aplicada;
}
