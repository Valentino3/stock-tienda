import { createHash, randomBytes } from "node:crypto";
import type { AdaptadorStock, LineaExterna, PublicacionExterna } from "@/domain/sync-stock";
import type { OrdenExterna } from "@/domain/ordenes-externas";
import type { PublicacionListada, TokensNuevos } from "@/domain/integraciones";

/**
 * Todo lo que habla con MercadoLibre. Docs:
 * https://developers.mercadolibre.com.ar/es_ar/api-docs-es
 *
 * Tres diferencias con Tienda Nube que explican casi todo lo de acá:
 * - El token vence a las 6 horas y se renueva con un refresh de UN uso
 *   (ver `tokenVigente` en src/domain/integraciones.ts).
 * - Las notificaciones no vienen firmadas: de una notificación solo se cree
 *   el id de la orden, y la orden se vuelve a leer con el token del vendedor.
 * - Actualizar el stock de UNA variación es un PUT del ítem con TODAS sus
 *   variaciones: la que no se manda, MercadoLibre la borra.
 */

const API = "https://api.mercadolibre.com";
const AUTH = "https://auth.mercadolibre.com.ar/authorization";

export type ConfigMercadoLibre = { appId: string; clientSecret: string; redirectUri: string };

/**
 * Credenciales de la app de MercadoLibre (DevCenter). La redirect URI tiene
 * que ser EXACTAMENTE la cargada en la app, sin nada variable: por eso va en
 * una variable y no se arma con el dominio del request.
 */
export function configMercadoLibre(env: NodeJS.ProcessEnv = process.env): ConfigMercadoLibre | null {
  const appId = env.MERCADOLIBRE_APP_ID?.trim();
  const clientSecret = env.MERCADOLIBRE_CLIENT_SECRET?.trim();
  const redirectUri = env.MERCADOLIBRE_REDIRECT_URI?.trim();
  if (!appId || !clientSecret || !redirectUri) return null;
  return { appId, clientSecret, redirectUri };
}

export class ErrorMercadoLibre extends Error {
  constructor(readonly status: number, mensaje: string, readonly codigo?: string) {
    super(mensaje);
    this.name = "ErrorMercadoLibre";
  }
}

type Fetch = typeof fetch;

// ---------------------------------------------------------------------------
// OAuth (con PKCE: obligatorio si la app lo tiene activado, inocuo si no)

export function nuevoPkce() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function urlAutorizacion(cfg: ConfigMercadoLibre, state: string, codeChallenge: string) {
  const q = new URLSearchParams({
    response_type: "code", client_id: cfg.appId, redirect_uri: cfg.redirectUri, state,
    code_challenge: codeChallenge, code_challenge_method: "S256",
  });
  return `${AUTH}?${q}`;
}

async function pedirToken(cfg: ConfigMercadoLibre, campos: Record<string, string>, f: Fetch) {
  const res = await f(`${API}/oauth/token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.appId, client_secret: cfg.clientSecret, ...campos }),
  });
  const data = await res.json().catch(() => null) as any;
  if (!res.ok || !data?.access_token) {
    const codigo = typeof data?.error === "string" ? data.error : undefined;
    throw new ErrorMercadoLibre(res.status, `MercadoLibre rechazó el token (${codigo ?? res.status}).`, codigo);
  }
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token ?? ""),
    expiresIn: Number(data.expires_in) || 21_600,
    userId: String(data.user_id),
  };
}

/** Canjea el código de la redirección. `userId` es la cuenta del vendedor. */
export function canjearCodigo(cfg: ConfigMercadoLibre, code: string, codeVerifier: string, f: Fetch = fetch) {
  return pedirToken(cfg, {
    grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri, code_verifier: codeVerifier,
  }, f);
}

/** Renueva el token. El refresh que se manda queda inválido: guardar SIEMPRE el nuevo. */
export async function renovarToken(cfg: ConfigMercadoLibre, refreshToken: string, f: Fetch = fetch): Promise<TokensNuevos> {
  const t = await pedirToken(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, f);
  if (!t.refreshToken) throw new ErrorMercadoLibre(500, "MercadoLibre no devolvió un refresh token nuevo.");
  return { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresIn: t.expiresIn };
}

// ---------------------------------------------------------------------------
// Notificaciones

/**
 * El id de la orden de una notificación `orders_v2`, o null si no es una
 * notificación de orden de ESTA app. No viene firmada: lo que se cree de ella
 * es solo qué orden mirar, y la orden se lee después con el token del vendedor.
 */
export function ordenDeNotificacion(
  aviso: unknown, appId: string,
): { userId: string; orderId: string } | null {
  if (!aviso || typeof aviso !== "object") return null;
  const a = aviso as Record<string, unknown>;
  if (a.topic !== "orders_v2" && a.topic !== "orders") return null;
  if (a.application_id != null && String(a.application_id) !== appId) return null;
  const m = typeof a.resource === "string" ? a.resource.match(/^\/orders\/(\d+)$/) : null;
  if (!m || a.user_id == null) return null;
  return { userId: String(a.user_id), orderId: m[1] };
}

// ---------------------------------------------------------------------------
// Cliente

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ClienteMercadoLibre implements AdaptadorStock {
  readonly provider = "mercadolibre" as const;
  private readonly fetch: Fetch;
  private readonly dormir: (ms: number) => Promise<unknown>;

  /**
   * `token` se pide en cada llamada y no una vez: una tanda larga puede
   * cruzar el vencimiento, y `tokenVigente` renueva solo si hace falta.
   */
  constructor(
    private readonly userId: string,
    private readonly token: () => Promise<string>,
    opts: { fetch?: Fetch; dormir?: (ms: number) => Promise<unknown> } = {},
  ) {
    this.fetch = opts.fetch ?? fetch;
    this.dormir = opts.dormir ?? esperar;
  }

  private async pedir(metodo: string, ruta: string, cuerpo?: unknown, headers: Record<string, string> = {}): Promise<any> {
    for (let intento = 0; ; intento++) {
      const res = await this.fetch(`${API}${ruta}`, {
        method: metodo,
        headers: {
          Authorization: `Bearer ${await this.token()}`,
          Accept: "application/json",
          ...(cuerpo !== undefined ? { "Content-Type": "application/json" } : {}),
          ...headers,
        },
        body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
      });
      // 429 por exceso de llamadas; 409 es el "optimistic locking" de ítems
      // que se cruzan con otra edición. Los dos se arreglan esperando.
      if ((res.status === 429 || res.status === 409) && intento < 3) {
        await this.dormir(1000 * 2 ** intento);
        continue;
      }
      const texto = await res.text();
      const data = texto ? safeJson(texto) : null;
      if (!res.ok) {
        const detalle = typeof data?.message === "string" ? data.message : typeof data?.error === "string" ? data.error : "";
        throw new ErrorMercadoLibre(res.status, `MercadoLibre ${res.status}${detalle ? `: ${detalle}` : ""}`, data?.error);
      }
      return data;
    }
  }

  /**
   * Deja la publicación con exactamente `cantidad`.
   *
   * Con variación: se lee el ítem justo antes y se manda la lista COMPLETA de
   * variaciones (solo la nuestra con cantidad), porque una variación que falta
   * en el PUT MercadoLibre la borra. La ventana entre leer y escribir es de
   * milisegundos; una variación creada justo ahí es el riesgo que acepta
   * cualquier integración con esta API.
   *
   * Después se mira lo que devolvió: en una cuenta multiorigen MercadoLibre
   * contesta 200 e ignora la cantidad. Eso es un error, no un éxito.
   */
  async ponerStock(p: PublicacionExterna, cantidad: number): Promise<void> {
    const item = encodeURIComponent(p.externalProductId);
    if (!p.externalVariantId) {
      const r = await this.pedir("PUT", `/items/${item}`, { available_quantity: cantidad });
      if (r && typeof r.available_quantity === "number" && r.available_quantity !== cantidad) {
        throw new ErrorMercadoLibre(200, "MercadoLibre no aplicó el stock (¿cuenta con stock multiorigen?).", "NO_APLICADO");
      }
      return;
    }
    const actual = await this.pedir("GET", `/items/${item}?attributes=variations`);
    const ids: string[] = (Array.isArray(actual?.variations) ? actual.variations : []).map((v: any) => String(v.id));
    if (!ids.includes(p.externalVariantId)) {
      throw new ErrorMercadoLibre(404, `La variación ${p.externalVariantId} ya no existe en ${p.externalProductId}.`, "VARIACION_INEXISTENTE");
    }
    const r = await this.pedir("PUT", `/items/${item}`, {
      variations: ids.map((id) => (id === p.externalVariantId
        ? { id: Number(id), available_quantity: cantidad }
        : { id: Number(id) })),
    });
    const quedo = (Array.isArray(r?.variations) ? r.variations : []).find((v: any) => String(v.id) === p.externalVariantId);
    if (quedo && typeof quedo.available_quantity === "number" && quedo.available_quantity !== cantidad) {
      throw new ErrorMercadoLibre(200, "MercadoLibre no aplicó el stock (¿cuenta con stock multiorigen?).", "NO_APLICADO");
    }
  }

  /**
   * Publicaciones activas y pausadas (sin stock MercadoLibre las pausa: son
   * justo las que más importa vincular). Las de Full quedan afuera: ese stock
   * está en un depósito de MercadoLibre y lo maneja MercadoLibre.
   */
  async listarPublicaciones(): Promise<PublicacionListada[]> {
    const ids: string[] = [];
    for (const status of ["active", "paused"]) {
      let scroll: string | null = null;
      // Tope: 100 páginas de 100. Más que eso no se vincula desde una pantalla.
      for (let pagina = 0; pagina < 100; pagina++) {
        const q = new URLSearchParams({ status, search_type: "scan", limit: "100" });
        if (scroll) q.set("scroll_id", scroll);
        const r = await this.pedir("GET", `/users/${encodeURIComponent(this.userId)}/items/search?${q}`);
        const lote: string[] = Array.isArray(r?.results) ? r.results.map(String) : [];
        ids.push(...lote);
        scroll = typeof r?.scroll_id === "string" ? r.scroll_id : null;
        if (lote.length === 0 || !scroll) break;
      }
    }
    const out: PublicacionListada[] = [];
    for (let i = 0; i < ids.length; i += 20) {
      const q = new URLSearchParams({
        ids: ids.slice(i, i + 20).join(","),
        attributes: "id,title,available_quantity,attributes,seller_custom_field,variations,shipping",
        include_attributes: "all",
      });
      const r = await this.pedir("GET", `/items?${q}`);
      for (const entrada of Array.isArray(r) ? r : []) {
        if (entrada?.code !== 200 || !entrada.body) continue;
        out.push(...publicacionesDeItem(entrada.body));
      }
    }
    return out;
  }

  /** La orden traducida, o null si no existe o no es de este vendedor. */
  async leerOrden(orderId: string): Promise<OrdenExterna | null> {
    let orden: any;
    try {
      orden = await this.pedir("GET", `/orders/${encodeURIComponent(orderId)}`);
    } catch (err) {
      if (err instanceof ErrorMercadoLibre && (err.status === 404 || err.status === 403)) return null;
      throw err;
    }
    if (String(orden?.seller?.id ?? "") !== this.userId) return null;
    let full = false;
    const envio = orden?.shipping?.id;
    if (envio != null) {
      try {
        const s = await this.pedir("GET", `/shipments/${encodeURIComponent(String(envio))}`, undefined, { "x-format-new": "true" });
        full = esFull(s);
      } catch (err) {
        // Sin envío legible no se sabe si es Full: mejor reintentar que
        // descontar acá algo que salió del depósito de MercadoLibre.
        if (!(err instanceof ErrorMercadoLibre && err.status === 404)) throw err;
      }
    }
    return ordenDesdeApi(orden, full);
  }

  /** Órdenes tocadas desde `desde`, para el barrido diario: lo que se perdió por notificación. */
  async ordenesRecientes(desde: Date): Promise<string[]> {
    const out: string[] = [];
    for (let offset = 0; offset < 1000; offset += 50) {
      const q = new URLSearchParams({
        seller: this.userId, "order.date_last_updated.from": desde.toISOString(),
        sort: "date_desc", limit: "50", offset: String(offset),
      });
      const r = await this.pedir("GET", `/orders/search?${q}`);
      const lote = Array.isArray(r?.results) ? r.results : [];
      out.push(...lote.map((o: any) => String(o.id)));
      if (lote.length < 50) break;
    }
    return out;
  }
}

/** Exportadas para testear sin red. */
export function esFull(envio: any): boolean {
  const tipo = envio?.logistic?.type ?? envio?.logistic_type;
  return tipo === "fulfillment";
}

export function ordenDesdeApi(orden: any, full: boolean): OrdenExterna {
  const creada = typeof orden?.date_created === "string" ? new Date(orden.date_created) : null;
  const lineas: LineaExterna[] = full ? [] : (Array.isArray(orden?.order_items) ? orden.order_items : [])
    .map((l: any) => ({
      externalProductId: String(l?.item?.id ?? ""),
      externalVariantId: l?.item?.variation_id != null ? String(l.item.variation_id) : null,
      sku: typeof l?.item?.seller_sku === "string" ? l.item.seller_sku : null,
      cantidad: Number(l?.quantity),
      titulo: typeof l?.item?.title === "string" ? l.item.title : undefined,
    }))
    .filter((l: LineaExterna) => l.externalProductId !== "" && Number.isInteger(l.cantidad));
  return {
    // "invalid" es una orden que MercadoLibre anuló por fraude o error: igual
    // que cancelada, no hubo venta.
    cancelada: orden?.status === "cancelled" || orden?.status === "invalid",
    lineas,
    creadaEn: creada && !Number.isNaN(creada.getTime()) ? creada : null,
  };
}

export function publicacionesDeItem(item: any): PublicacionListada[] {
  if (item?.shipping?.logistic_type === "fulfillment") return [];
  const titulo = typeof item?.title === "string" ? item.title : String(item?.id ?? "");
  const variaciones = Array.isArray(item?.variations) ? item.variations : [];
  if (variaciones.length === 0) {
    return [{
      externalProductId: String(item.id), externalVariantId: null,
      sku: skuDe(item), titulo, stock: numeroONull(item.available_quantity),
    }];
  }
  return variaciones.map((v: any) => {
    const combinacion = (Array.isArray(v.attribute_combinations) ? v.attribute_combinations : [])
      .map((a: any) => a?.value_name).filter(Boolean);
    return {
      externalProductId: String(item.id), externalVariantId: String(v.id),
      sku: skuDe(v),
      titulo: combinacion.length ? `${titulo} (${combinacion.join(" / ")})` : titulo,
      stock: numeroONull(v.available_quantity),
    };
  });
}

/** El SKU va en el atributo SELLER_SKU; `seller_custom_field` es el lugar viejo. */
function skuDe(x: any): string | null {
  const attr = (Array.isArray(x?.attributes) ? x.attributes : []).find((a: any) => a?.id === "SELLER_SKU");
  const v = attr?.value_name ?? x?.seller_custom_field;
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

const numeroONull = (v: unknown) => (typeof v === "number" ? v : null);

function safeJson(texto: string) {
  try { return JSON.parse(texto); } catch { return null; }
}
