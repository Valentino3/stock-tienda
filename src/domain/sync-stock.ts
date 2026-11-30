import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  externalOrders, productVariants, products, stockMovements, stockSyncPendiente, storeIntegrations,
  variantExternalLinks, PROVEEDORES_STOCK,
} from "@/db/schema";
import { applyStockMovement } from "@/domain/stock";
import { marcarParaSincronizar } from "@/domain/sync-pendiente";
import { createSyncNotification } from "@/domain/notifications";

/**
 * Sincronización de stock con otras plataformas (Tienda Nube, MercadoLibre).
 *
 * Esta app es la fuente de verdad: es la que el local actualiza todo el día.
 *
 * - Acá cambia el stock de una variante vinculada → `applyStockMovement`
 *   anota un pendiente en la misma transacción (src/domain/sync-pendiente.ts)
 *   → `empujarPendientes` le manda a cada plataforma el stock ABSOLUTO.
 * - Una plataforma vende → `aplicarVentaExterna` lo descuenta acá (una sola
 *   vez por orden, aunque la notificación llegue diez veces) → eso deja su
 *   propio pendiente → se vuelve a empujar el absoluto, que corrige a la
 *   plataforma si quedó distinta.
 *
 * Siempre absoluto, nunca deltas: es lo que hace que un reintento, una
 * notificación repetida o un empuje que se cruza con una venta terminen en el
 * mismo número. Un delta repetido es stock inventado.
 *
 * Lo que hable con cada plataforma vive en un adaptador (`AdaptadorStock`);
 * acá no hay HTTP. Los tests usan uno falso.
 */

export type Proveedor = (typeof PROVEEDORES_STOCK)[number];

export const esProveedor = (p: unknown): p is Proveedor =>
  typeof p === "string" && (PROVEEDORES_STOCK as readonly string[]).includes(p);

export type PublicacionExterna = { externalProductId: string; externalVariantId: string | null };

/** Lo único que el motor le pide a una plataforma. */
export interface AdaptadorStock {
  provider: Proveedor;
  /** Deja la publicación con exactamente `cantidad` unidades. Tira si no pudo. */
  ponerStock(publicacion: PublicacionExterna, cantidad: number): Promise<void>;
}

/** La referencia que va al libro de stock: "tiendanube:123456". */
export const referenciaExterna = (provider: Proveedor, externalOrderId: string) =>
  `${provider}:${externalOrderId}`;

// ---------------------------------------------------------------------------
// Vínculos

/**
 * Vincula una variante de acá con una publicación de la plataforma y deja el
 * pendiente: lo primero que pasa al vincular es que la plataforma recibe el
 * stock de acá.
 */
export async function vincularVariante(
  db: any,
  input: { storeId: number; provider: Proveedor; variantId: number } & PublicacionExterna,
) {
  if (!esProveedor(input.provider)) throw new Error("PROVEEDOR_INVALIDO");
  return db.transaction(async (tx: any) => {
    const [v] = await tx.select({ id: productVariants.id }).from(productVariants)
      .where(and(eq(productVariants.id, input.variantId), eq(productVariants.storeId, input.storeId)));
    if (!v) throw new Error("VARIANT_NOT_FOUND");
    const [link] = await tx.insert(variantExternalLinks).values({
      storeId: input.storeId,
      variantId: input.variantId,
      provider: input.provider,
      externalProductId: input.externalProductId,
      externalVariantId: input.externalVariantId,
    }).returning();
    await marcarParaSincronizar(tx, input.storeId, [input.variantId]);
    return link;
  });
}

// ---------------------------------------------------------------------------
// Ventas de otra plataforma

export type LineaExterna = PublicacionExterna & {
  /** Por si la publicación todavía no está vinculada: se busca por SKU. */
  sku?: string | null;
  cantidad: number;
  /** Para el aviso si no se encuentra. */
  titulo?: string;
};

export type ResultadoVentaExterna =
  | {
      estado: "aplicada" | "reabierta";
      descontadas: { variantId: number; cantidad: number; stock: number }[];
      sinVincular: LineaExterna[];
    }
  | { estado: "duplicada" };

/**
 * Descuenta acá lo que se vendió en otra plataforma.
 *
 * Idempotente por (tienda, plataforma, orden): la orden se registra en la
 * misma transacción que los descuentos, así que una notificación repetida —o
 * dos que llegan a la vez— descuenta una sola vez.
 *
 * Permite stock negativo, por el mismo motivo que una venta offline: la venta
 * ya ocurrió allá y rechazarla acá no devuelve la mercadería, solo borra el
 * registro. Queda un aviso para que el dueño lo vea.
 *
 * Una línea que no se puede resolver (publicación sin vincular y sin SKU que
 * coincida) no frena la orden: se descuenta lo que se pudo y se avisa.
 *
 * `reabrir`: una orden que se canceló y después se reabrió en la plataforma
 * vuelve a descontar. Solo lo pide quien leyó el estado ACTUAL de la orden
 * (`reconciliarOrdenExterna`); un aviso de "orden creada" que llega tarde no
 * puede reabrir nada.
 */
export async function aplicarVentaExterna(
  db: any,
  input: {
    storeId: number; provider: Proveedor; externalOrderId: string; lineas: LineaExterna[];
    reabrir?: boolean;
  },
): Promise<ResultadoVentaExterna> {
  if (!esProveedor(input.provider)) throw new Error("PROVEEDOR_INVALIDO");
  const orderId = input.externalOrderId?.trim();
  if (!orderId) throw new Error("ORDEN_SIN_ID");
  if (input.lineas.some((l) => !Number.isInteger(l.cantidad) || l.cantidad <= 0)) {
    throw new Error("INVALID_QUANTITY");
  }
  const ref = referenciaExterna(input.provider, orderId);

  return db.transaction(async (tx: any) => {
    const [nueva] = await tx.insert(externalOrders)
      .values({ storeId: input.storeId, provider: input.provider, externalOrderId: orderId })
      .onConflictDoNothing()
      .returning({ id: externalOrders.id });
    let estado: "aplicada" | "reabierta" = "aplicada";
    if (!nueva) {
      if (!input.reabrir) return { estado: "duplicada" as const };
      // El UPDATE toma el lock de la fila: dos reaperturas a la vez
      // descuentan una sola vez.
      const [reabierta] = await tx.update(externalOrders)
        .set({ estado: "aplicada", canceladaAt: null })
        .where(and(
          eq(externalOrders.storeId, input.storeId), eq(externalOrders.provider, input.provider),
          eq(externalOrders.externalOrderId, orderId), eq(externalOrders.estado, "cancelada"),
        ))
        .returning({ id: externalOrders.id });
      if (!reabierta) return { estado: "duplicada" as const };
      estado = "reabierta";
    }

    // Resolver cada línea: primero por vínculo, después por SKU.
    const porVariante = new Map<number, number>();
    const sinVincular: LineaExterna[] = [];
    for (const l of input.lineas) {
      const variantId = await resolverVariante(tx, input.storeId, input.provider, l);
      if (variantId == null) sinVincular.push(l);
      else porVariante.set(variantId, (porVariante.get(variantId) ?? 0) + l.cantidad);
    }

    const descontadas: { variantId: number; cantidad: number; stock: number }[] = [];
    for (const [variantId, cantidad] of porVariante) {
      const stock = await applyStockMovement(tx, {
        variantId, storeId: input.storeId, type: "venta_externa", quantity: -cantidad,
        userId: null, externalRef: ref, reason: `venta en ${nombreProveedor(input.provider)}`,
        permitirNegativo: true,
      });
      descontadas.push({ variantId, cantidad, stock });
      if (stock < 0) {
        await createSyncNotification(tx, {
          storeId: input.storeId, userId: null, type: "stock_negativo", variantId,
          label: `Venta en ${nombreProveedor(input.provider)} #${orderId}`,
          message: `Se vendió en ${nombreProveedor(input.provider)} algo que acá no alcanzaba: el stock quedó en ${stock}. Corregilo con un ajuste.`,
          stockAtCreate: stock,
        });
      }
    }

    if (sinVincular.length > 0) {
      await createSyncNotification(tx, {
        storeId: input.storeId, userId: null, type: "sync_externa",
        label: `Venta en ${nombreProveedor(input.provider)} #${orderId}`,
        message: `No se pudo descontar acá: ${sinVincular.map((l) => `${l.cantidad}× ${l.titulo ?? l.sku ?? l.externalProductId}`).join(", ")}. La publicación no está vinculada a ningún producto. Vinculala y ajustá el stock a mano.`,
      });
    }

    return { estado, descontadas, sinVincular };
  });
}

/**
 * Devuelve el stock de una orden externa cancelada. Idempotente: una orden
 * ya cancelada, o que nunca se aplicó, no hace nada.
 *
 * Devuelve exactamente lo que se descontó —lo dice el libro, por la
 * referencia—, no lo que diga la cancelación: si una línea no se pudo
 * descontar, tampoco se devuelve. Es el NETO de la referencia (descuentos
 * menos devoluciones), así una orden cancelada, reabierta y vuelta a cancelar
 * devuelve una vez lo de la última apertura, no las dos.
 */
export async function revertirVentaExterna(
  db: any,
  input: { storeId: number; provider: Proveedor; externalOrderId: string },
): Promise<{ estado: "revertida"; devueltas: number } | { estado: "sin_cambios" }> {
  if (!esProveedor(input.provider)) throw new Error("PROVEEDOR_INVALIDO");
  const orderId = input.externalOrderId?.trim();
  if (!orderId) throw new Error("ORDEN_SIN_ID");
  const ref = referenciaExterna(input.provider, orderId);

  return db.transaction(async (tx: any) => {
    const [cancelada] = await tx.update(externalOrders)
      .set({ estado: "cancelada", canceladaAt: sql`now()` })
      .where(and(
        eq(externalOrders.storeId, input.storeId), eq(externalOrders.provider, input.provider),
        eq(externalOrders.externalOrderId, orderId), eq(externalOrders.estado, "aplicada"),
      ))
      .returning({ id: externalOrders.id });
    if (!cancelada) return { estado: "sin_cambios" as const };

    const descontado = await tx
      .select({
        variantId: stockMovements.variantId,
        cantidad: sql<number>`-sum(${stockMovements.quantity})`.mapWith(Number),
      })
      .from(stockMovements)
      .innerJoin(productVariants, eq(stockMovements.variantId, productVariants.id))
      .where(and(
        eq(stockMovements.externalRef, ref),
        inArray(stockMovements.type, ["venta_externa", "anulacion"]),
        eq(productVariants.storeId, input.storeId),
      ))
      .groupBy(stockMovements.variantId);

    let devueltas = 0;
    for (const d of descontado as { variantId: number; cantidad: number }[]) {
      if (d.cantidad <= 0) continue;
      await applyStockMovement(tx, {
        variantId: d.variantId, storeId: input.storeId, type: "anulacion", quantity: d.cantidad,
        userId: null, externalRef: ref, reason: `cancelada en ${nombreProveedor(input.provider)}`,
        permitirNegativo: true,
      });
      devueltas += d.cantidad;
    }
    return { estado: "revertida" as const, devueltas };
  });
}

async function resolverVariante(
  tx: any, storeId: number, provider: Proveedor, l: LineaExterna,
): Promise<number | null> {
  const [link] = await tx.select({ variantId: variantExternalLinks.variantId }).from(variantExternalLinks)
    .where(and(
      eq(variantExternalLinks.storeId, storeId), eq(variantExternalLinks.provider, provider),
      eq(variantExternalLinks.externalProductId, l.externalProductId),
      l.externalVariantId == null
        ? isNull(variantExternalLinks.externalVariantId)
        : eq(variantExternalLinks.externalVariantId, l.externalVariantId),
    ));
  if (link) return link.variantId;

  const sku = l.sku?.trim();
  if (!sku) return null;
  const [v] = await tx.select({ id: productVariants.id }).from(productVariants)
    .where(and(eq(productVariants.storeId, storeId), eq(productVariants.sku, sku)));
  return v?.id ?? null;
}

const nombreProveedor = (p: Proveedor) => (p === "tiendanube" ? "Tienda Nube" : "MercadoLibre");

// ---------------------------------------------------------------------------
// Empuje

/**
 * Espera antes de reintentar un empuje que falló: 1 min, 5, 30, 2 h y ahí se
 * queda. Una plataforma caída no se martilla, y una que vuelve se entera sola.
 */
export function esperaReintento(intentos: number): number {
  const minutos = [1, 5, 30, 120];
  return minutos[Math.min(Math.max(intentos, 1), minutos.length) - 1] * 60_000;
}

/**
 * Lo que se le publica a una plataforma: nunca negativo (las plataformas lo
 * rechazan, y un negativo acá es un error a corregir, no stock), y 0 si
 * acá no se vende.
 */
export function stockAPublicar(v: { stock: number; activa: boolean; productoActivo: boolean; llevaStock: boolean }, colchon: number) {
  if (!v.activa || !v.productoActivo) return 0;
  return Math.max(0, v.stock - colchon);
}

export type ResultadoEmpuje = { empujadas: number; fallidas: number; descartadas: number };

/**
 * Empuja a una plataforma el stock de las variantes pendientes de una tienda.
 *
 * NO corre en una transacción: habla con la red, y una transacción abierta
 * durante un HTTP lento bloquea ventas. Por eso el pendiente se borra solo si
 * no se volvió a marcar mientras tanto (misma `version` que la leída): una
 * venta que entra durante el empuje deja su pendiente y se empuja en la
 * próxima pasada.
 */
export async function empujarPendientes(
  db: any,
  input: { storeId: number; adaptador: AdaptadorStock; limite?: number; ahora?: Date },
): Promise<ResultadoEmpuje> {
  const provider = input.adaptador.provider;
  const ahora = input.ahora ?? new Date();
  const resultado: ResultadoEmpuje = { empujadas: 0, fallidas: 0, descartadas: 0 };

  const [integracion] = await db.select().from(storeIntegrations)
    .where(and(eq(storeIntegrations.storeId, input.storeId), eq(storeIntegrations.provider, provider)));
  if (!integracion || !integracion.activa) return resultado;

  const pendientes = await db.select().from(stockSyncPendiente)
    .where(and(
      eq(stockSyncPendiente.storeId, input.storeId), eq(stockSyncPendiente.provider, provider),
      or(isNull(stockSyncPendiente.proximoIntento), lte(stockSyncPendiente.proximoIntento, ahora)),
    ))
    .orderBy(asc(stockSyncPendiente.marcadoEn))
    .limit(input.limite ?? 50);
  if (pendientes.length === 0) return resultado;

  const ids = pendientes.map((p: any) => p.variantId as number);
  const [variantes, links] = await Promise.all([
    db.select({
      id: productVariants.id, stock: productVariants.stock, activa: productVariants.active,
      productoActivo: products.active, llevaStock: products.tracksStock,
    })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(eq(productVariants.storeId, input.storeId), inArray(productVariants.id, ids))),
    db.select().from(variantExternalLinks)
      .where(and(
        eq(variantExternalLinks.storeId, input.storeId), eq(variantExternalLinks.provider, provider),
        inArray(variantExternalLinks.variantId, ids),
      )),
  ]);
  const varPorId = new Map((variantes as any[]).map((v) => [v.id, v]));

  for (const p of pendientes as any[]) {
    const v = varPorId.get(p.variantId);
    const publicaciones = (links as any[]).filter((l) => l.variantId === p.variantId);
    // Sin publicación vinculada o sin stock que llevar: no hay nada que
    // empujar. Se descarta (si no cambió mientras tanto).
    if (!v || publicaciones.length === 0 || !v.llevaStock) {
      await borrarSiNoCambio(db, p);
      resultado.descartadas++;
      continue;
    }

    const cantidad = stockAPublicar(v, integracion.colchon);
    try {
      for (const l of publicaciones) {
        await input.adaptador.ponerStock(
          { externalProductId: l.externalProductId, externalVariantId: l.externalVariantId }, cantidad,
        );
      }
      await borrarSiNoCambio(db, p);
      resultado.empujadas++;
    } catch (err) {
      const intentos = p.intentos + 1;
      await db.update(stockSyncPendiente)
        .set({
          intentos,
          ultimoError: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          proximoIntento: new Date(ahora.getTime() + esperaReintento(intentos)),
        })
        .where(and(
          eq(stockSyncPendiente.storeId, p.storeId), eq(stockSyncPendiente.variantId, p.variantId),
          eq(stockSyncPendiente.provider, p.provider), eq(stockSyncPendiente.version, p.version),
        ));
      resultado.fallidas++;
    }
  }

  await db.update(storeIntegrations)
    .set(resultado.fallidas > 0
      ? { ultimaSincronizacion: ahora, ultimoError: `${resultado.fallidas} variante(s) no se pudieron actualizar` }
      : { ultimaSincronizacion: ahora, ultimoError: null })
    .where(eq(storeIntegrations.id, integracion.id));

  return resultado;
}

async function borrarSiNoCambio(db: any, p: { storeId: number; variantId: number; provider: string; version: number }) {
  await db.delete(stockSyncPendiente).where(and(
    eq(stockSyncPendiente.storeId, p.storeId), eq(stockSyncPendiente.variantId, p.variantId),
    eq(stockSyncPendiente.provider, p.provider), eq(stockSyncPendiente.version, p.version),
  ));
}
