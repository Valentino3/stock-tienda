import { eq } from "drizzle-orm";
import { cotizaciones, type StorePricingConfig } from "@/db/schema";
import { getPricingConfig } from "@/domain/pricing-config";
import {
  esCotizacionValida, esFuenteAutomatica, esFuenteValida, cotizacionEfectiva,
  type FuenteAutomatica, type FuenteUsd,
} from "@/domain/pricing-usd";

// Lo puro vive en pricing-usd.ts (sin imports) para que el formulario lo use
// sin arrastrar drizzle al navegador. Se reexporta para quien piense en
// "cotización" y busque acá.
export {
  FUENTES_USD, UMBRAL_AVISO_RECALCULO, esFuenteValida, esFuenteAutomatica, esRecargoValido,
  cotizacionEfectiva, variacionDesdeRecalculo, hayQueAvisarRecalculo,
  type FuenteUsd, type FuenteAutomatica,
} from "@/domain/pricing-usd";

/**
 * Cotización del dólar de una tienda: una base más un recargo en pesos.
 *
 * La base sale de `store_pricing_config.usd_rate` (fuente 'manual') o de la
 * tabla global `cotizaciones` (fuente 'blue' | 'oficial'), que se refresca
 * contra dolarapi.com cuando alguien la pide y el dato tiene más de 30 minutos.
 * No hay cron.
 *
 * Regla que no se negocia: si la API falla, se devuelve el último dato guardado
 * marcado `desactualizada`. Nunca se tira un error por la API: esto lo va a
 * consultar la venta, y un servicio ajeno caído no puede dejar a un local sin
 * cobrar.
 *
 * No llamar dentro de una transacción: hace un fetch (que la mantendría
 * abierta hasta el timeout) y un upsert propio.
 */

export const TTL_COTIZACION_MS = 30 * 60 * 1000;
/** Corto a propósito: es lo que espera el dueño mirando la pantalla. */
export const TIMEOUT_DOLARAPI_MS = 3000;

export const urlDolarApi = (fuente: FuenteAutomatica) => `https://dolarapi.com/v1/dolares/${fuente}`;

export type DatoCotizacion = {
  compra: number | null;
  venta: number;
  obtenidaEn: Date;
  /** true si tiene más de 30 minutos (la API no respondió o no se intentó). */
  desactualizada: boolean;
};

export type CotizacionVigente = {
  fuente: FuenteUsd;
  /** null = no hay ningún dato: ni cargado a mano, ni bajado nunca. */
  base: number | null;
  recargo: number;
  efectiva: number | null;
  obtenidaEn: Date | null;
  desactualizada: boolean;
};

export type OpcionesCotizacion = {
  /** Inyectable para los tests. Por defecto, el `fetch` global. */
  fetch?: typeof fetch;
  ahora?: Date;
  /** false = no salir a la API: devolver lo guardado aunque esté viejo. */
  refrescar?: boolean;
};

const redondear2 = (n: number) => Math.round(n * 100) / 100;

/** Lo que devuelve dolarapi.com, o null si no se le puede creer. */
function leerRespuesta(fuente: FuenteAutomatica, json: unknown): { compra: number | null; venta: number } | null {
  if (!json || typeof json !== "object") return null;
  const r = json as Record<string, unknown>;
  if (r.casa != null && r.casa !== fuente) return null;
  if (!esCotizacionValida(r.venta)) return null;
  const compra = esCotizacionValida(r.compra) ? redondear2(r.compra) : null;
  return { compra, venta: redondear2(r.venta) };
}

async function bajar(fuente: FuenteAutomatica, f: typeof fetch) {
  const res = await f(urlDolarApi(fuente), {
    signal: AbortSignal.timeout(TIMEOUT_DOLARAPI_MS),
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`dolarapi ${res.status}`);
  const dato = leerRespuesta(fuente, await res.json());
  if (!dato) throw new Error("dolarapi: respuesta inválida");
  return dato;
}

/**
 * La cotización de una fuente automática: la guardada si tiene menos de 30
 * minutos; si no, la baja y la guarda. Si la API falla, la guardada marcada
 * desactualizada. null solo si nunca se pudo bajar.
 */
export async function cotizacionDeFuente(
  db: any,
  fuente: FuenteAutomatica,
  opts: OpcionesCotizacion = {},
): Promise<DatoCotizacion | null> {
  const ahora = opts.ahora ?? new Date();
  const [guardada] = await db.select().from(cotizaciones).where(eq(cotizaciones.fuente, fuente));
  const fresca = guardada && ahora.getTime() - guardada.obtenidaEn.getTime() < TTL_COTIZACION_MS;

  const comoQuedo = (desactualizada: boolean): DatoCotizacion | null =>
    guardada
      ? { compra: guardada.compra, venta: guardada.venta, obtenidaEn: guardada.obtenidaEn, desactualizada }
      : null;

  if (fresca) return comoQuedo(false);
  if (opts.refrescar === false) return comoQuedo(true);

  let dato: { compra: number | null; venta: number };
  try {
    dato = await bajar(fuente, opts.fetch ?? fetch);
  } catch (err) {
    console.warn(`[cotizacion] no se pudo bajar el dólar ${fuente}:`, err instanceof Error ? err.message : err);
    return comoQuedo(true);
  }

  const fila = { ...dato, obtenidaEn: ahora };
  try {
    await db.insert(cotizaciones)
      .values({ fuente, ...fila })
      .onConflictDoUpdate({ target: cotizaciones.fuente, set: fila });
  } catch (err) {
    // El dato bajado sirve igual: no guardarlo solo hace que el próximo
    // pedido vuelva a salir a la API.
    console.warn("[cotizacion] no se pudo guardar:", err instanceof Error ? err.message : err);
  }
  return { ...fila, desactualizada: false };
}

/**
 * Arma la vigente a partir de la config y, si la fuente es automática, del
 * dato de esa fuente. Pura: la usa la pantalla, que ya tiene los dos.
 */
export function componerVigente(cfg: StorePricingConfig | null, dato: DatoCotizacion | null): CotizacionVigente {
  const fuente: FuenteUsd = cfg && esFuenteValida(cfg.usdFuente) ? cfg.usdFuente : "manual";
  const recargo = cfg?.usdRecargo ?? 0;

  const base = esFuenteAutomatica(fuente) ? (dato?.venta ?? null) : (cfg?.usdRate ?? null);
  const obtenidaEn = esFuenteAutomatica(fuente) ? (dato?.obtenidaEn ?? null) : (cfg?.usdRateUpdatedAt ?? null);
  // Sin ningún dato también es "desactualizada": hay una fuente automática
  // elegida y no se pudo saber cuánto vale.
  const desactualizada = esFuenteAutomatica(fuente) ? (dato?.desactualizada ?? true) : false;

  return {
    fuente,
    base,
    recargo,
    efectiva: base != null ? cotizacionEfectiva(base, recargo) : null,
    obtenidaEn,
    desactualizada,
  };
}

export async function cotizacionVigente(
  db: any,
  storeId: number,
  opts: OpcionesCotizacion = {},
): Promise<CotizacionVigente> {
  const cfg = await getPricingConfig(db, storeId);
  const fuente = cfg && esFuenteValida(cfg.usdFuente) ? cfg.usdFuente : "manual";
  // La fuente manual no sale a la red nunca: es lo que tienen hoy todas las
  // tiendas, y no puede empezar a depender de un servicio ajeno.
  const dato = esFuenteAutomatica(fuente) ? await cotizacionDeFuente(db, fuente, opts) : null;
  return componerVigente(cfg, dato);
}
