import { after } from "next/server";
import { and, eq } from "drizzle-orm";
import { db as dbApp } from "@/db";
import { storeIntegrations, PROVEEDORES_STOCK } from "@/db/schema";
import {
  integracionDe, ordenesDesde, tokenDe, tokenVigente, type Integracion, type PublicacionListada,
} from "@/domain/integraciones";
import { anotarOrdenExterna, procesarOrdenesPendientes, type OrdenExterna } from "@/domain/ordenes-externas";
import { empujarPendientes, type AdaptadorStock, type Proveedor } from "@/domain/sync-stock";
import { ClienteTiendaNube, configTiendaNube, type ConfigTiendaNube } from "@/lib/tiendanube/api";
import { ClienteMercadoLibre, configMercadoLibre, renovarToken, type ConfigMercadoLibre } from "@/lib/mercadolibre/api";

/**
 * Lo que la sincronización necesita de una plataforma conectada, ya armado
 * con sus credenciales. Cada plataforma lo resuelve a su manera (Tienda Nube
 * con un token fijo, MercadoLibre renovándolo); el resto del código no sabe
 * cuál es.
 */
export type Conexion = {
  integracion: Integracion;
  adaptador: AdaptadorStock;
  leerOrden: (id: string) => Promise<OrdenExterna | null>;
  listarPublicaciones: () => Promise<PublicacionListada[]>;
  /** Solo MercadoLibre: sus notificaciones no se reintentan más de una hora. */
  ordenesRecientes?: (desde: Date) => Promise<string[]>;
};

export type Configs = { tiendanube?: ConfigTiendaNube | null; mercadolibre?: ConfigMercadoLibre | null };
type Opts = { cfg?: Configs; fetch?: typeof fetch; ahora?: Date };

/** Null si la plataforma no está configurada en el servidor o la cuenta no está conectada. */
export async function conexion(db: any, storeId: number, provider: Proveedor, opts: Opts = {}): Promise<Conexion | null> {
  const integracion = await integracionDe(db, storeId, provider);
  if (!integracion?.activa) return null;

  if (provider === "tiendanube") {
    const cfg = opts.cfg?.tiendanube === undefined ? configTiendaNube() : opts.cfg.tiendanube;
    const token = cfg ? tokenDe(integracion) : null;
    if (!cfg || !token) return null;
    const c = new ClienteTiendaNube(cfg, integracion.externalStoreId, token, { fetch: opts.fetch });
    return {
      integracion, adaptador: c,
      leerOrden: (id) => c.leerOrden(id),
      listarPublicaciones: () => c.listarPublicaciones(),
    };
  }

  const cfg = opts.cfg?.mercadolibre === undefined ? configMercadoLibre() : opts.cfg.mercadolibre;
  if (!cfg || !integracion.accessTokenSealed) return null;
  const token = async () => {
    const t = await tokenVigente(db, storeId, "mercadolibre", (r) => renovarToken(cfg, r, opts.fetch));
    if (!t) throw new Error("MercadoLibre está desconectado.");
    return t;
  };
  const c = new ClienteMercadoLibre(integracion.externalStoreId, token, { fetch: opts.fetch });
  return {
    integracion, adaptador: c,
    leerOrden: (id) => c.leerOrden(id),
    listarPublicaciones: () => c.listarPublicaciones(),
    ordenesRecientes: (desde) => c.ordenesRecientes(desde),
  };
}

/**
 * Corre la sincronización de una tienda con una plataforma: primero las
 * órdenes que avisó (que mueven stock acá), después el empuje del stock
 * absoluto (que incluye lo que esas órdenes acaban de mover).
 *
 * Se dispara desde tres lugares, y los tres terminan acá:
 * - `sincronizarDespues` al terminar cada acción que mueve stock;
 * - el webhook o la notificación de la plataforma, después de anotar la orden;
 * - el cron diario (`/api/integraciones/sync`), que levanta los reintentos
 *   de una tienda que no volvió a vender. Cualquier venta del día lo adelanta.
 *
 * Dos corridas a la vez de la misma tienda no rompen nada: el empuje es
 * absoluto y las órdenes son idempotentes. A lo sumo se manda dos veces el
 * mismo número.
 */
export async function sincronizarPlataforma(
  db: any, storeId: number, provider: Proveedor,
  opts: Opts & {
    /** Cuánto puede seguir empujando en tandas de 50. Lo que no entra queda para la próxima. */
    presupuestoMs?: number;
  } = {},
) {
  const c = await conexion(db, storeId, provider, opts);
  if (!c) return null;
  const ordenes = await procesarOrdenesPendientes(db, {
    storeId, provider, leerOrden: c.leerOrden, desde: ordenesDesde(c.integracion), ahora: opts.ahora,
  });
  const limite = Date.now() + (opts.presupuestoMs ?? 25_000);
  const empuje = { empujadas: 0, fallidas: 0, descartadas: 0 };
  for (;;) {
    const r = await empujarPendientes(db, { storeId, adaptador: c.adaptador, ahora: opts.ahora });
    empuje.empujadas += r.empujadas;
    empuje.fallidas += r.fallidas;
    empuje.descartadas += r.descartadas;
    // Una tanda sin avances (vacía, o todo falló y quedó para reintento)
    // no se repite: volvería a leer lo mismo.
    if (r.empujadas + r.descartadas === 0 || Date.now() >= limite) break;
  }
  return { ordenes, empuje };
}

/** Todas las plataformas conectadas de la tienda. Una que falla no frena a la otra. */
export async function sincronizarTienda(db: any, storeId: number, opts: Opts & { presupuestoMs?: number } = {}) {
  const resultados: Partial<Record<Proveedor, Awaited<ReturnType<typeof sincronizarPlataforma>>>> = {};
  for (const provider of PROVEEDORES_STOCK) {
    try {
      resultados[provider] = await sincronizarPlataforma(db, storeId, provider, opts);
    } catch (err) {
      console.error(`[sync] tienda ${storeId} ${provider}:`, err instanceof Error ? err.message : err);
      await db.update(storeIntegrations)
        .set({ ultimoError: (err instanceof Error ? err.message : String(err)).slice(0, 500) })
        .where(and(eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.provider, provider)));
    }
  }
  return resultados;
}

/**
 * Programa la sincronización para después de responder. Va al final de cada
 * acción que mueve stock: el pendiente ya quedó anotado en la transacción, y
 * esto lo empuja sin que el mostrador espere a la plataforma.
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

/**
 * La pasada diaria de todas las tiendas conectadas. Para MercadoLibre además
 * anota las órdenes tocadas en los últimos dos días: sus notificaciones se
 * reintentan solo una hora, y una que se perdió es una venta que acá nunca se
 * descontó. Volver a procesar una orden ya aplicada no cambia nada.
 */
export async function sincronizarTodas(db: any, opts: Opts = {}) {
  const activas = await db.select({ storeId: storeIntegrations.storeId, provider: storeIntegrations.provider })
    .from(storeIntegrations).where(eq(storeIntegrations.activa, true));
  let fallidas = 0;
  const ahora = opts.ahora ?? new Date();
  for (const { storeId, provider } of activas as { storeId: number; provider: Proveedor }[]) {
    try {
      const c = await conexion(db, storeId, provider, opts);
      if (c?.ordenesRecientes) {
        const hace2Dias = new Date(ahora.getTime() - 2 * 24 * 3600_000);
        for (const id of await c.ordenesRecientes(hace2Dias)) {
          await anotarOrdenExterna(db, { provider, externalStoreId: c.integracion.externalStoreId, externalOrderId: id });
        }
      }
      await sincronizarPlataforma(db, storeId, provider, { ...opts, presupuestoMs: 60_000 });
    } catch (err) {
      fallidas++;
      console.error(`[sync] tienda ${storeId} ${provider}:`, err instanceof Error ? err.message : err);
    }
  }
  return { integraciones: activas.length, fallidas };
}
