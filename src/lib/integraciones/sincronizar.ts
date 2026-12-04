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
  /**
   * Las órdenes tocadas desde `desde`, para el barrido diario: recupera las
   * que nunca avisaron (una notificación perdida, avisos sin suscribir, días
   * con la cuenta desconectada).
   */
  ordenesRecientes?: (desde: Date) => Promise<string[]>;
  /**
   * Solo Tienda Nube: vuelve a suscribir los avisos de órdenes. Si una
   * suscripción falló al conectar o alguien la borró, la integración sigue
   * "activa" pero las ventas de allá dejan de descontarse acá sin que nadie
   * se entere. La pasada diaria la repone (no duplica: ver `registrarWebhooks`).
   */
  asegurarAvisos?: (urlBase: string) => Promise<void>;
};

/**
 * La URL pública de producción, para suscribir avisos. Sale de la variable y
 * no del request: el cron entra por la URL del deploy, que cambia en cada
 * deploy y puede estar protegida, y ahí los avisos nunca llegarían.
 */
export function urlPublica(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.BETTER_AUTH_URL?.trim().replace(/\/+$/, "");
  if (!url || !url.startsWith("https://") || /localhost|127\.0\.0\.1/.test(url)) return null;
  return url;
}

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
      asegurarAvisos: (base) => c.registrarWebhooks(`${base}/api/integraciones/tiendanube/webhook`),
      ordenesRecientes: (desde) => c.ordenesRecientes(desde),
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
 * La pasada diaria de todas las tiendas conectadas. Además de reintentar lo
 * pendiente, anota las órdenes tocadas en los últimos dos días: una venta cuyo
 * aviso se perdió es una venta que acá nunca se descontó. Volver a procesar
 * una orden ya aplicada no cambia nada.
 *
 * Cada paso falla por separado: que Tienda Nube rechace la suscripción de
 * avisos no puede frenar los reintentos de stock de esa misma tienda.
 */
export async function sincronizarTodas(db: any, opts: Opts & { urlBase?: string | null } = {}) {
  const activas = await db.select({ storeId: storeIntegrations.storeId, provider: storeIntegrations.provider })
    .from(storeIntegrations).where(eq(storeIntegrations.activa, true));
  let fallidas = 0;
  const ahora = opts.ahora ?? new Date();
  for (const { storeId, provider } of activas as { storeId: number; provider: Proveedor }[]) {
    const paso = async (nombre: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
        return true;
      } catch (err) {
        const mensaje = err instanceof Error ? err.message : String(err);
        console.error(`[sync] tienda ${storeId} ${provider} (${nombre}):`, mensaje);
        await db.update(storeIntegrations)
          .set({ ultimoError: `${nombre}: ${mensaje}`.slice(0, 500) })
          .where(and(eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.provider, provider)))
          .catch(() => {});
        return false;
      }
    };
    let c: Conexion | null = null;
    if (!(await paso("conexión", async () => { c = await conexion(db, storeId, provider, opts); }))) {
      fallidas++;
      continue;
    }
    const cx = c as Conexion | null;
    const base = opts.urlBase === undefined ? urlPublica() : opts.urlBase;
    const asegurar = cx?.asegurarAvisos;
    const recientes = cx?.ordenesRecientes;
    // La suscripción va última: un empuje que sale bien limpia `ultimoError`,
    // y si fallara la suscripción, el dueño tiene que verlo en Integraciones.
    const ok = [
      recientes ? await paso("órdenes recientes", async () => {
        const hace2Dias = new Date(ahora.getTime() - 2 * 24 * 3600_000);
        for (const id of await recientes(hace2Dias)) {
          await anotarOrdenExterna(db, { provider, externalStoreId: cx!.integracion.externalStoreId, externalOrderId: id, ahora });
        }
      }) : true,
      await paso("sincronizar", () => sincronizarPlataforma(db, storeId, provider, { ...opts, presupuestoMs: 60_000 })),
      asegurar && base ? await paso("suscribir avisos", () => asegurar(base)) : true,
    ];
    if (ok.includes(false)) fallidas++;
  }
  return { integraciones: activas.length, fallidas };
}
