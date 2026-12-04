import { describe, it, expect, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedTestUser, seedTestStore } from "./helpers/db";
import { ordenesExternasPendientes, products, productVariants, stockSyncPendiente, storeIntegrations } from "@/db/schema";
import { confirmarVinculos, conectarIntegracion, integracionDe, tokenVigente } from "@/domain/integraciones";
import { anotarOrdenExterna } from "@/domain/ordenes-externas";
import {
  ClienteMercadoLibre, canjearCodigo, esFull, ordenDeNotificacion, ordenDesdeApi, publicacionesDeItem,
  renovarToken, urlAutorizacion, type ConfigMercadoLibre,
} from "@/lib/mercadolibre/api";
import { sincronizarPlataforma, sincronizarTodas } from "@/lib/integraciones/sincronizar";

/**
 * 🔴 MercadoLibre.
 *
 * Lo que no se puede romper:
 * - El refresh token es de un uso: dos renovaciones a la vez no pueden gastar
 *   el mismo (la cuenta quedaría desconectada).
 * - Actualizar el stock de una variación no puede borrar las otras.
 * - Una notificación sin firma no mueve stock por sí sola: manda la orden
 *   que se lee con el token del vendedor.
 * - Lo de Full no se publica ni se descuenta.
 */

const CFG: ConfigMercadoLibre = {
  appId: "123", clientSecret: "secreto", redirectUri: "https://tienda.example/api/integraciones/mercadolibre/callback",
};

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: number;
let vId: number;

beforeEach(async () => {
  // Sin ARCA_MASTER_KEY a propósito: las integraciones usan su propia clave.
  vi.stubEnv("ARCA_MASTER_KEY", "");
  vi.stubEnv("INTEGRACIONES_MASTER_KEY", Buffer.alloc(32, 5).toString("base64"));
  db = await createTestDb();
  store = await seedTestStore(db);
  await seedTestUser(db, "u1", "owner", store);
  const [p] = await db.insert(products).values({ storeId: store, name: "Remera", basePrice: 1000 }).returning();
  const [v] = await db.insert(productVariants)
    .values({ storeId: store, productId: p.id, name: "M", sku: "REM-M", stock: 10 }).returning();
  vId = v.id;
});

const stockDe = async () =>
  (await db.select({ s: productVariants.stock }).from(productVariants).where(eq(productVariants.id, vId)))[0].s;

async function conectar(opts: { vence?: Date } = {}) {
  await conectarIntegracion(db, {
    storeId: store, provider: "mercadolibre", externalStoreId: "999",
    accessToken: "AT-1", refreshToken: "RT-1", tokenExpiresAt: opts.vence ?? new Date(Date.now() + 6 * 3600_000),
  });
  await confirmarVinculos(db, {
    storeId: store, provider: "mercadolibre",
    vinculos: [{ variantId: vId, externalProductId: "MLA1", externalVariantId: "501" }],
  });
}

type Pedido = { metodo: string; ruta: string; cuerpo: any; auth: string | null };

/** MercadoLibre de mentira, a nivel HTTP. */
function mercadoLibreFalso(opts: {
  items?: Record<string, any>;
  ordenes?: Record<string, any>;
  envios?: Record<string, any>;
  busqueda?: Record<string, string[]>;
  recientes?: string[];
  ignorarStock?: boolean;
  refrescos?: { n: number };
} = {}) {
  const pedidos: Pedido[] = [];
  const items = structuredClone(opts.items ?? {});
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const metodo = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const crudo = init?.body ? String(init.body) : "";
    const cuerpo = crudo.startsWith("{") ? JSON.parse(crudo) : crudo ? Object.fromEntries(new URLSearchParams(crudo)) : undefined;
    pedidos.push({ metodo, ruta: url.pathname + url.search, cuerpo, auth: headers.Authorization ?? null });
    let m;
    if (url.pathname === "/oauth/token") {
      if (opts.refrescos) opts.refrescos.n++;
      const n = opts.refrescos?.n ?? 1;
      return Response.json({ access_token: `AT-${n + 1}`, refresh_token: `RT-${n + 1}`, expires_in: 21600, user_id: 999 });
    }
    if ((m = url.pathname.match(/^\/items\/(\w+)$/))) {
      const it = items[m[1]];
      if (!it) return Response.json({ message: "not found" }, { status: 404 });
      if (metodo === "GET") return Response.json(it);
      if (!opts.ignorarStock) {
        if (cuerpo.available_quantity != null) it.available_quantity = cuerpo.available_quantity;
        if (cuerpo.variations) {
          // Como MercadoLibre: la variación que no viene, se borra.
          it.variations = cuerpo.variations.map((v: any) => {
            const previa = it.variations.find((x: any) => x.id === v.id);
            return { ...previa, ...v };
          });
        }
      }
      return Response.json(it);
    }
    if ((m = url.pathname.match(/^\/users\/999\/items\/search$/))) {
      const status = url.searchParams.get("status")!;
      const scroll = url.searchParams.get("scroll_id");
      const todos = opts.busqueda?.[status] ?? [];
      return Response.json(scroll ? { results: [], scroll_id: null } : { results: todos, scroll_id: todos.length ? "s1" : null });
    }
    if (url.pathname === "/items") {
      const ids = url.searchParams.get("ids")!.split(",");
      return Response.json(ids.map((id) => (items[id] ? { code: 200, body: items[id] } : { code: 404 })));
    }
    if ((m = url.pathname.match(/^\/orders\/(\d+)$/))) {
      const o = opts.ordenes?.[m[1]];
      return o ? Response.json(o) : Response.json({ message: "not found" }, { status: 404 });
    }
    if ((m = url.pathname.match(/^\/shipments\/(\d+)$/))) {
      return Response.json(opts.envios?.[m[1]] ?? { logistic: { type: "cross_docking" } });
    }
    if (url.pathname === "/orders/search") {
      return Response.json({ results: (opts.recientes ?? []).map((id) => ({ id: Number(id) })) });
    }
    return Response.json({ message: "?" }, { status: 404 });
  }) as typeof fetch;
  return { fetch: f, pedidos, items };
}

const itemConVariaciones = () => ({
  id: "MLA1", title: "Remera", shipping: { logistic_type: "cross_docking" },
  variations: [
    { id: 500, available_quantity: 3, attribute_combinations: [{ value_name: "S" }], attributes: [{ id: "SELLER_SKU", value_name: "REM-S" }] },
    { id: 501, available_quantity: 4, attribute_combinations: [{ value_name: "M" }], attributes: [{ id: "SELLER_SKU", value_name: "REM-M" }] },
  ],
});

const ordenML = (status = "paid", extra: Record<string, unknown> = {}) => ({
  id: 2000, status, seller: { id: 999 }, shipping: { id: 77 }, date_created: new Date().toISOString(),
  order_items: [{ item: { id: "MLA1", variation_id: 501, seller_sku: "REM-M", title: "Remera M" }, quantity: 2 }],
  ...extra,
});

// ---------------------------------------------------------------------------

describe("OAuth", () => {
  it("la autorización lleva redirect exacta, state y PKCE S256", () => {
    const u = new URL(urlAutorizacion(CFG, "st", "chal"));
    expect(u.origin + u.pathname).toBe("https://auth.mercadolibre.com.ar/authorization");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      response_type: "code", client_id: "123", redirect_uri: CFG.redirectUri, state: "st",
      code_challenge: "chal", code_challenge_method: "S256",
    });
  });

  it("canjea el código en form-urlencoded con el verificador", async () => {
    const ml = mercadoLibreFalso();
    const t = await canjearCodigo(CFG, "COD", "VER", ml.fetch);
    expect(t).toMatchObject({ accessToken: "AT-2", refreshToken: "RT-2", userId: "999", expiresIn: 21600 });
    expect(ml.pedidos[0].cuerpo).toMatchObject({
      grant_type: "authorization_code", code: "COD", code_verifier: "VER", redirect_uri: CFG.redirectUri,
      client_id: "123", client_secret: "secreto",
    });
  });

  it("un refresh rechazado se informa con el código de MercadoLibre", async () => {
    const f = (async () => Response.json({ error: "invalid_grant", status: 400 }, { status: 400 })) as unknown as typeof fetch;
    await expect(renovarToken(CFG, "RT-viejo", f)).rejects.toMatchObject({ codigo: "invalid_grant" });
  });
});

describe("token vigente", () => {
  it("no renueva un token que todavía sirve", async () => {
    await conectar();
    const renovar = vi.fn();
    expect(await tokenVigente(db, store, "mercadolibre", renovar)).toBe("AT-1");
    expect(renovar).not.toHaveBeenCalled();
  });

  it("renueva el vencido, guarda los dos tokens nuevos sellados y el siguiente ya no renueva", async () => {
    await conectar({ vence: new Date(Date.now() + 60_000) });
    const renovar = vi.fn(async (rt: string) => ({ accessToken: `nuevo-de-${rt}`, refreshToken: "RT-2", expiresIn: 21600 }));
    expect(await tokenVigente(db, store, "mercadolibre", renovar)).toBe("nuevo-de-RT-1");
    expect(await tokenVigente(db, store, "mercadolibre", renovar)).toBe("nuevo-de-RT-1");
    expect(renovar).toHaveBeenCalledTimes(1);
    const i = (await integracionDe(db, store, "mercadolibre"))!;
    expect(i.refreshTokenSealed).not.toContain("RT-2");
    expect(i.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 5 * 3600_000);
  });

  it("dos renovaciones a la vez gastan el refresh una sola vez", async () => {
    await conectar({ vence: new Date(Date.now() - 1000) });
    const usados: string[] = [];
    const renovar = async (rt: string) => {
      usados.push(rt);
      await new Promise((r) => setTimeout(r, 20));
      return { accessToken: "AT-2", refreshToken: "RT-2", expiresIn: 21600 };
    };
    const [a, b] = await Promise.all([
      tokenVigente(db, store, "mercadolibre", renovar),
      tokenVigente(db, store, "mercadolibre", renovar),
    ]);
    expect([a, b]).toEqual(["AT-2", "AT-2"]);
    expect(usados).toEqual(["RT-1"]);
  });

  it("si la renovación falla, no se pisa nada", async () => {
    await conectar({ vence: new Date(Date.now() - 1000) });
    const antes = (await integracionDe(db, store, "mercadolibre"))!;
    await expect(tokenVigente(db, store, "mercadolibre", async () => { throw new Error("invalid_grant"); }))
      .rejects.toThrow("invalid_grant");
    const despues = (await integracionDe(db, store, "mercadolibre"))!;
    expect(despues.refreshTokenSealed).toBe(antes.refreshTokenSealed);
  });
});

describe("notificaciones", () => {
  const aviso = { resource: "/orders/2000", user_id: 999, topic: "orders_v2", application_id: 123, attempts: 1 };

  it("de una notificación de orden solo se toma qué orden y de qué vendedor", () => {
    expect(ordenDeNotificacion(aviso, "123")).toEqual({ userId: "999", orderId: "2000" });
  });

  it("descarta otro tópico, otra app o un recurso que no es una orden", () => {
    expect(ordenDeNotificacion({ ...aviso, topic: "items" }, "123")).toBeNull();
    expect(ordenDeNotificacion({ ...aviso, application_id: 5 }, "123")).toBeNull();
    expect(ordenDeNotificacion({ ...aviso, resource: "/orders/2000/../../users" }, "123")).toBeNull();
    expect(ordenDeNotificacion(null, "123")).toBeNull();
  });
});

describe("cliente", () => {
  const cliente = (f: typeof fetch) => new ClienteMercadoLibre("999", async () => "AT-1", { fetch: f, dormir: async () => {} });

  it("stock de una publicación sin variaciones: PUT de available_quantity", async () => {
    const ml = mercadoLibreFalso({ items: { MLA2: { id: "MLA2", available_quantity: 1 } } });
    await cliente(ml.fetch).ponerStock({ externalProductId: "MLA2", externalVariantId: null }, 5);
    expect(ml.pedidos.at(-1)).toMatchObject({ metodo: "PUT", ruta: "/items/MLA2", cuerpo: { available_quantity: 5 }, auth: "Bearer AT-1" });
    expect(ml.items.MLA2.available_quantity).toBe(5);
  });

  it("stock de una variación: manda todas las variaciones y no borra ninguna", async () => {
    const ml = mercadoLibreFalso({ items: { MLA1: itemConVariaciones() } });
    await cliente(ml.fetch).ponerStock({ externalProductId: "MLA1", externalVariantId: "501" }, 9);
    expect(ml.pedidos.at(-1)!.cuerpo).toEqual({ variations: [{ id: 500 }, { id: 501, available_quantity: 9 }] });
    expect(ml.items.MLA1.variations.map((v: any) => [v.id, v.available_quantity])).toEqual([[500, 3], [501, 9]]);
  });

  it("una variación que ya no existe es un error, no un PUT que borre", async () => {
    const ml = mercadoLibreFalso({ items: { MLA1: itemConVariaciones() } });
    await expect(cliente(ml.fetch).ponerStock({ externalProductId: "MLA1", externalVariantId: "777" }, 1))
      .rejects.toThrow("ya no existe");
    expect(ml.pedidos.some((p) => p.metodo === "PUT")).toBe(false);
  });

  it("si MercadoLibre contesta 200 pero no aplica el stock (multiorigen), es un error", async () => {
    const ml = mercadoLibreFalso({ items: { MLA2: { id: "MLA2", available_quantity: 1 } }, ignorarStock: true });
    await expect(cliente(ml.fetch).ponerStock({ externalProductId: "MLA2", externalVariantId: null }, 5))
      .rejects.toThrow("multiorigen");
  });

  it("lista activas y pausadas, saca el SKU del atributo y deja afuera lo de Full", async () => {
    const ml = mercadoLibreFalso({
      busqueda: { active: ["MLA1", "MLA3"], paused: ["MLA4"] },
      items: {
        MLA1: itemConVariaciones(),
        MLA3: { id: "MLA3", title: "Full", shipping: { logistic_type: "fulfillment" }, available_quantity: 8 },
        MLA4: { id: "MLA4", title: "Taza", available_quantity: 0, seller_custom_field: " TAZA-1 ", attributes: [] },
      },
    });
    const pubs = await cliente(ml.fetch).listarPublicaciones();
    expect(pubs).toEqual([
      { externalProductId: "MLA1", externalVariantId: "500", sku: "REM-S", titulo: "Remera (S)", stock: 3 },
      { externalProductId: "MLA1", externalVariantId: "501", sku: "REM-M", titulo: "Remera (M)", stock: 4 },
      { externalProductId: "MLA4", externalVariantId: null, sku: "TAZA-1", titulo: "Taza", stock: 0 },
    ]);
  });

  it("una orden de otro vendedor, o que no existe, es null", async () => {
    const ml = mercadoLibreFalso({ ordenes: { "2000": ordenML("paid", { seller: { id: 1 } }) } });
    expect(await cliente(ml.fetch).leerOrden("2000")).toBeNull();
    expect(await cliente(ml.fetch).leerOrden("3000")).toBeNull();
  });

  it("una orden despachada por Full no descuenta nada acá", async () => {
    const ml = mercadoLibreFalso({ ordenes: { "2000": ordenML() }, envios: { "77": { logistic: { type: "fulfillment" } } } });
    expect((await cliente(ml.fetch).leerOrden("2000"))!.lineas).toEqual([]);
    expect(esFull({ logistic_type: "fulfillment" })).toBe(true);
    expect(esFull({ logistic: { type: "self_service" } })).toBe(false);
  });

  it("traduce la orden: cancelada e inválida no son venta", () => {
    expect(ordenDesdeApi(ordenML("cancelled"), false).cancelada).toBe(true);
    expect(ordenDesdeApi(ordenML("invalid"), false).cancelada).toBe(true);
    const o = ordenDesdeApi(ordenML("paid"), false);
    expect(o).toMatchObject({
      cancelada: false,
      lineas: [{ externalProductId: "MLA1", externalVariantId: "501", sku: "REM-M", cantidad: 2, titulo: "Remera M" }],
    });
    expect(publicacionesDeItem({ id: "X", shipping: { logistic_type: "fulfillment" } })).toEqual([]);
  });
});

describe("de punta a punta", () => {
  it("renueva el token vencido, descuenta la venta y publica el stock nuevo", async () => {
    await conectar({ vence: new Date(Date.now() - 1000) });
    await db.delete(stockSyncPendiente);
    await anotarOrdenExterna(db, { provider: "mercadolibre", externalStoreId: "999", externalOrderId: "2000" });
    const refrescos = { n: 0 };
    const ml = mercadoLibreFalso({ items: { MLA1: itemConVariaciones() }, ordenes: { "2000": ordenML() }, refrescos });
    const r = await sincronizarPlataforma(db, store, "mercadolibre", { cfg: { mercadolibre: CFG }, fetch: ml.fetch });
    expect(r?.ordenes).toEqual({ procesadas: 1, fallidas: 0, descartadas: 0 });
    expect(await stockDe()).toBe(8);
    expect(ml.items.MLA1.variations.find((v: any) => v.id === 501).available_quantity).toBe(8);
    expect(refrescos.n).toBe(1);
    // Todas las llamadas a la API, con el token nuevo.
    expect(ml.pedidos.filter((p) => p.ruta !== "/oauth/token").every((p) => p.auth === "Bearer AT-2")).toBe(true);
  });

  it("el barrido diario anota las órdenes recientes que no llegaron por notificación", async () => {
    await conectar();
    const ml = mercadoLibreFalso({ items: { MLA1: itemConVariaciones() }, ordenes: { "2000": ordenML() }, recientes: ["2000"] });
    await sincronizarTodas(db, { cfg: { mercadolibre: CFG, tiendanube: null }, fetch: ml.fetch });
    expect(await stockDe()).toBe(8);
    expect(await db.select().from(ordenesExternasPendientes)).toHaveLength(0);
    // Una segunda pasada con la misma orden no descuenta de nuevo.
    await sincronizarTodas(db, { cfg: { mercadolibre: CFG, tiendanube: null }, fetch: ml.fetch });
    expect(await stockDe()).toBe(8);
  });

  it("sin la app configurada no hace nada", async () => {
    await conectar();
    expect(await sincronizarPlataforma(db, store, "mercadolibre", { cfg: { mercadolibre: null } })).toBeNull();
    const [i] = await db.select().from(storeIntegrations);
    expect(i.ultimaSincronizacion).toBeNull();
  });
});
