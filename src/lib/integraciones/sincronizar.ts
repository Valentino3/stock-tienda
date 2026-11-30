import { after } from "next/server";
import { and, eq } from "drizzle-orm";
import { db as dbApp } from "@/db";
import { storeIntegrations } from "@/db/schema";
import { integracionDe, tokenDe } from "@/domain/integraciones";
import { procesarOrdenesPendientes } from "@/domain/ordenes-externas";
import { empujarPendientes } from "@/domain/sync-stock";
import { ClienteTiendaNube, configTiendaNube, type ConfigTiendaNube } from "@/lib/tiendanube/api";

/**
 * Corre la sincronización de una tienda: primero las órdenes que avisó la
 * plataforma (que mueven stock acá), después el empuje del stock absoluto
 * (que incluye lo que esas órdenes acaban de mover).
 *
 * Se dispara desde tres lugares, y los tres terminan acá:
 * - `sincronizarDespues` al terminar cada acción que mueve stock;
 * - el webhook de Tienda Nube, después de anotar la orden;
 * - el cron diario (`/api/integraciones/sync`), que levanta los reintentos
 *   de una tienda que no volvió a vender. Diario porque el plan de Vercel no
 *   permite más seguido; cualquier venta del día lo adelanta.
 *
 * Dos corridas a la vez de la misma tienda no rompen nada: el empuje es
 * absoluto y las órdenes son idempotentes. A lo sumo se manda dos veces el
 * mismo número.
 */
export async function sincronizarTienda(
  db: any, storeId: number,
  opts: {
    cfg?: ConfigTiendaNube | null; fetch?: typeof fetch; ahora?: Date;
    /**
     * Cuánto puede seguir empujando en tandas de 50 (al vincular cientos de
     * variantes de una). Lo que no entra queda para la próxima pasada.
     */
    presupuestoMs?: number;
  } = {},
) {
  const integracion = await integracionDe(db, storeId, "tiendanube");
  if (!integracion?.activa) return null;
  const cfg = opts.cfg === undefined ? configTiendaNube() : opts.cfg;
  if (!cfg) return null;
  const token = tokenDe(integracion);
  if (!token) return null;

  const cliente = new ClienteTiendaNube(cfg, integracion.externalStoreId, token, { fetch: opts.fetch });
  const ordenes = await procesarOrdenesPendientes(db, {
    storeId, provider: "tiendanube", leerOrden: (id) => cliente.leerOrden(id), ahora: opts.ahora,
  });
  const limite = Date.now() + (opts.presupuestoMs ?? 25_000);
  const empuje = { empujadas: 0, fallidas: 0, descartadas: 0 };
  for (;;) {
    const r = await empujarPendientes(db, { storeId, adaptador: cliente, ahora: opts.ahora });
    empuje.empujadas += r.empujadas;
    empuje.fallidas += r.fallidas;
    empuje.descartadas += r.descartadas;
    // Una tanda sin avances (vacía, o todo falló y quedó para reintento)
    // no se repite: volvería a leer lo mismo.
    if (r.empujadas + r.descartadas === 0 || Date.now() >= limite) break;
  }
  return { ordenes, empuje };
}

/**
 * Programa la sincronización para después de responder. Va al final de cada
 * acción que mueve stock: el pendiente ya quedó anotado en la transacción, y
 * esto lo empuja sin que el mostrador espere a Tienda Nube.
 *
 * Fuera de un request (scripts, tests) `after` tira: ahí no hay nada que
 * programar, el pendiente queda para la próxima pasada.
 */
export function sincronizarDespues(storeId: number) {
  try {
    after(async () => {
      try {
        await sincronizarTienda(dbApp, storeId);
      } catch (err) {
        console.error(`[sync] tienda ${storeId}:`, err instanceof Error ? err.message : err);
      }
    });
  } catch {
    /* sin request: nada que programar */
  }
}

/** Todas las tiendas con una integración activa, una por una. Para el cron. */
export async function sincronizarTodas(db: any) {
  const activas = await db.select({ storeId: storeIntegrations.storeId }).from(storeIntegrations)
    .where(and(eq(storeIntegrations.provider, "tiendanube"), eq(storeIntegrations.activa, true)));
  let fallidas = 0;
  for (const { storeId } of activas as { storeId: number }[]) {
    try {
      await sincronizarTienda(db, storeId, { presupuestoMs: 60_000 });
    } catch (err) {
      fallidas++;
      console.error(`[sync] tienda ${storeId}:`, err instanceof Error ? err.message : err);
    }
  }
  return { tiendas: activas.length, fallidas };
}
