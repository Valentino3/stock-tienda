import { createHmac } from "node:crypto";
import { safeEquals } from "@/lib/crypto/secret-box";
import { APP_NAME } from "@/lib/config";
import type { AdaptadorStock, LineaExterna, PublicacionExterna } from "@/domain/sync-stock";
import type { OrdenExterna } from "@/domain/ordenes-externas";
import type { PublicacionListada } from "@/domain/integraciones";

/**
 * Todo lo que habla con Tienda Nube. El dominio no sabe de HTTP: recibe un
 * `AdaptadorStock` y una función que lee órdenes.
 *
 * Docs: https://tiendanube.github.io/api-documentation/ (API 2025-03).
 */

const API = "https://api.tiendanube.com/2025-03";
const AUTORIZAR = "https://www.tiendanube.com/apps";
const TOKEN = "https://www.tiendanube.com/apps/authorize/token";

/** Los avisos que se piden. Ver `procesarOrdenesPendientes` para por qué alcanza con leer la orden. */
export const EVENTOS_WEBHOOK = [
  "order/created", "order/paid", "order/updated", "order/cancelled", "app/uninstalled",
] as const;

export type ConfigTiendaNube = { appId: string; clientSecret: string; contacto: string };

/**
 * Credenciales de la app de Tienda Nube (portal de partners). Null si faltan:
 * la pantalla de Integraciones lo explica en vez de romper.
 *
 * `TIENDANUBE_CONTACTO` va en el User-Agent, que Tienda Nube exige con un mail
 * o una URL; sin él contesta 400 a todo.
 */
export function configTiendaNube(env: NodeJS.ProcessEnv = process.env): ConfigTiendaNube | null {
  const appId = env.TIENDANUBE_APP_ID?.trim();
  const clientSecret = env.TIENDANUBE_CLIENT_SECRET?.trim();
  const contacto = env.TIENDANUBE_CONTACTO?.trim();
  if (!appId || !clientSecret || !contacto) return null;
  return { appId, clientSecret, contacto };
}

export class ErrorTiendaNube extends Error {
  constructor(readonly status: number, mensaje: string) {
    super(mensaje);
    this.name = "ErrorTiendaNube";
  }
}

type Fetch = typeof fetch;

// ---------------------------------------------------------------------------
// OAuth

export function urlAutorizacion(cfg: ConfigTiendaNube, state: string) {
  return `${AUTORIZAR}/${encodeURIComponent(cfg.appId)}/authorize?state=${encodeURIComponent(state)}`;
}

/** Canjea el código de la redirección por el token (que no vence). */
export async function canjearCodigo(
  cfg: ConfigTiendaNube, code: string, f: Fetch = fetch,
): Promise<{ accessToken: string; externalStoreId: string }> {
  const res = await f(TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": userAgent(cfg) },
    body: JSON.stringify({
      client_id: cfg.appId, client_secret: cfg.clientSecret, grant_type: "authorization_code", code,
    }),
  });
  const data = await res.json().catch(() => null) as any;
  if (!res.ok || !data?.access_token || data?.user_id == null) {
    // El cuerpo de error de Tienda Nube no lleva secretos, pero tampoco hace
    // falta en el mensaje: el status alcanza para saber qué pasó.
    throw new ErrorTiendaNube(res.status, `No se pudo conectar con Tienda Nube (${res.status}).`);
  }
  return { accessToken: String(data.access_token), externalStoreId: String(data.user_id) };
}

// ---------------------------------------------------------------------------
// Webhooks

/**
 * HMAC-SHA256 del cuerpo CRUDO con el secret de la app, en hex. Hay que
 * verificar sobre el texto tal como llegó: re-serializar el JSON cambia
 * espacios y orden, y la firma deja de coincidir.
 */
export function firmaValida(cuerpo: string, firma: string | null, clientSecret: string): boolean {
  if (!firma) return false;
  const esperada = createHmac("sha256", clientSecret).update(cuerpo, "utf8").digest("hex");
  return safeEquals(esperada, firma.trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Cliente

const userAgent = (cfg: ConfigTiendaNube) => `${APP_NAME} (${cfg.contacto})`;
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ClienteTiendaNube implements AdaptadorStock {
  readonly provider = "tiendanube" as const;
  private readonly fetch: Fetch;
  private readonly dormir: (ms: number) => Promise<unknown>;

  constructor(
    private readonly cfg: ConfigTiendaNube,
    private readonly externalStoreId: string,
    private readonly token: string,
    opts: { fetch?: Fetch; dormir?: (ms: number) => Promise<unknown> } = {},
  ) {
    this.fetch = opts.fetch ?? fetch;
    this.dormir = opts.dormir ?? esperar;
  }

  /**
   * Una llamada a la API. Con 429 espera lo que dice `x-rate-limit-reset` y
   * reintenta (el balde es de 40 y se vacía a 2 por segundo), hasta 3 veces.
   */
  private async pedir(metodo: string, ruta: string, cuerpo?: unknown): Promise<{ data: any; res: Response }> {
    const url = ruta.startsWith("https://") ? ruta : `${API}/${this.externalStoreId}${ruta}`;
    for (let intento = 0; ; intento++) {
      const res = await this.fetch(url, {
        method: metodo,
        headers: {
          Authentication: `bearer ${this.token}`,
          Authorization: `Bearer ${this.token}`,
          "User-Agent": userAgent(this.cfg),
          ...(cuerpo !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
      });
      if (res.status === 429 && intento < 3) {
        const reset = Number(res.headers.get("x-rate-limit-reset"));
        await this.dormir(Number.isFinite(reset) && reset > 0 ? Math.min(reset, 20_000) : 1000 * (intento + 1));
        continue;
      }
      const texto = await res.text();
      const data = texto ? safeJson(texto) : null;
      if (!res.ok) {
        const detalle = typeof data?.description === "string" ? data.description
          : typeof data?.message === "string" ? data.message : "";
        throw new ErrorTiendaNube(res.status, `Tienda Nube ${res.status}${detalle ? `: ${detalle}` : ""}`);
      }
      return { data, res };
    }
  }

  /** Deja la variante con exactamente `cantidad`. Ver `AdaptadorStock`. */
  async ponerStock(p: PublicacionExterna, cantidad: number): Promise<void> {
    await this.pedir("POST", `/products/${encodeURIComponent(p.externalProductId)}/variants/stock`, {
      action: "replace",
      value: cantidad,
      // Los ids de Tienda Nube son numéricos y la API los espera como número.
      ...(p.externalVariantId
        ? { id: /^\d+$/.test(p.externalVariantId) ? Number(p.externalVariantId) : p.externalVariantId }
        : {}),
    });
  }

  /** Todas las variantes publicadas, para vincular por SKU. */
  async listarPublicaciones(): Promise<PublicacionListada[]> {
    const out: PublicacionListada[] = [];
    let url: string | null = "/products?per_page=200&fields=id,name,variants";
    // Tope de páginas: 200 × 50 = 10.000 variantes. Un catálogo más grande
    // que eso no se vincula desde una pantalla.
    for (let pagina = 0; url && pagina < 50; pagina++) {
      const { data, res }: { data: any; res: Response } = await this.pedir("GET", url);
      for (const prod of Array.isArray(data) ? data : []) {
        const titulo = textoLocalizado(prod.name);
        for (const v of Array.isArray(prod.variants) ? prod.variants : []) {
          const valores = Array.isArray(v.values) ? v.values.map(textoLocalizado).filter(Boolean) : [];
          out.push({
            externalProductId: String(prod.id),
            externalVariantId: v.id != null ? String(v.id) : null,
            sku: typeof v.sku === "string" && v.sku.trim() ? v.sku.trim() : null,
            titulo: valores.length ? `${titulo} (${valores.join(" / ")})` : titulo,
            stock: v.stock == null || v.stock === "" ? null : Number(v.stock),
          });
        }
      }
      url = siguientePagina(res.headers.get("link"));
    }
    return out;
  }

  /** Ids de las órdenes actualizadas desde `desde`, para el barrido diario. */
  async ordenesRecientes(desde: Date): Promise<string[]> {
    const out: string[] = [];
    let url: string | null = `/orders?${new URLSearchParams({
      updated_at_min: desde.toISOString(), per_page: "200", fields: "id",
    })}`;
    // Tope: 20 páginas de 200. Un local no tiene 4.000 órdenes en dos días.
    for (let pagina = 0; url && pagina < 20; pagina++) {
      const { data, res }: { data: any; res: Response } = await this.pedir("GET", url);
      out.push(...(Array.isArray(data) ? data : []).map((o: any) => String(o.id)));
      url = siguientePagina(res.headers.get("link"));
    }
    return out;
  }

  /** La orden traducida, o null si no existe. */
  async leerOrden(externalOrderId: string): Promise<OrdenExterna | null> {
    try {
      const { data } = await this.pedir("GET", `/orders/${encodeURIComponent(externalOrderId)}`);
      return ordenDesdeApi(data);
    } catch (err) {
      if (err instanceof ErrorTiendaNube && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Deja suscriptos los avisos que hacen falta, apuntando a `url`. Idempotente:
   * corre en cada conexión y no duplica; si el dominio cambió, actualiza.
   */
  async registrarWebhooks(url: string): Promise<void> {
    const { data } = await this.pedir("GET", "/webhooks");
    const existentes = (Array.isArray(data) ? data : []) as { id: number; event: string; url: string }[];
    for (const evento of EVENTOS_WEBHOOK) {
      const mismos = existentes.filter((w) => w.event === evento);
      if (mismos.some((w) => w.url === url)) continue;
      // Uno de este evento apuntando a otra URL de esta app (otro dominio):
      // se corrige en vez de sumar otro.
      if (mismos.length > 0) await this.pedir("PUT", `/webhooks/${mismos[0].id}`, { event: evento, url });
      else await this.pedir("POST", "/webhooks", { event: evento, url });
    }
  }
}

/** Traduce una orden de la API. Exportada para testearla sin red. */
export function ordenDesdeApi(data: any): OrdenExterna {
  const lineas: LineaExterna[] = (Array.isArray(data?.products) ? data.products : [])
    .map((p: any) => ({
      externalProductId: String(p.product_id),
      externalVariantId: p.variant_id != null ? String(p.variant_id) : null,
      sku: typeof p.sku === "string" ? p.sku : null,
      cantidad: Number(p.quantity),
      titulo: typeof p.name === "string" ? p.name : undefined,
    }))
    .filter((l: LineaExterna) => l.externalProductId !== "undefined" && Number.isInteger(l.cantidad));
  const creada = typeof data?.created_at === "string" ? new Date(data.created_at) : null;
  return {
    cancelada: data?.status === "cancelled", lineas,
    creadaEn: creada && !Number.isNaN(creada.getTime()) ? creada : null,
  };
}

function textoLocalizado(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const s = o.es ?? o.pt ?? Object.values(o)[0];
    return typeof s === "string" ? s : "";
  }
  return "";
}

/**
 * La URL `next` del header Link, como recomienda la doc (no armarla a mano).
 * Solo si es de la API de Tienda Nube: a esa URL se le manda el token.
 */
export function siguientePagina(link: string | null): string | null {
  if (!link) return null;
  for (const parte of link.split(",")) {
    const m = parte.match(/<([^>]+)>\s*;\s*rel="?next"?/);
    if (!m) continue;
    try {
      const u = new URL(m[1]);
      if (u.protocol === "https:" && HOSTS_API.has(u.host)) return u.toString();
    } catch { /* URL rota: no hay siguiente */ }
  }
  return null;
}

const HOSTS_API = new Set(["api.tiendanube.com", "api.nuvemshop.com.br"]);

function safeJson(texto: string) {
  try { return JSON.parse(texto); } catch { return null; }
}
