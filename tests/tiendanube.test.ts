import { describe, it, expect, beforeEach, vi } from "vitest";
import fc from "fast-check";
import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { createTestDb, seedTestUser, seedTestStore } from "./helpers/db";
import {
  notifications, ordenesExternasPendientes, products, productVariants, stockSyncPendiente,
  storeIntegrations, variantExternalLinks,
} from "@/db/schema";
import {
  confirmarVinculos, conectarIntegracion, desconectarIntegracion, desconectarPorCuentaExterna,
  guardarColchon, integracionDe, proponerVinculos, tokenDe, type PublicacionListada,
} from "@/domain/integraciones";
import {
  anotarOrdenExterna, procesarOrdenesPendientes, reconciliarOrdenExterna, type OrdenExterna,
} from "@/domain/ordenes-externas";
import { aplicarVentaExterna, revertirVentaExterna } from "@/domain/sync-stock";
import {
  ClienteTiendaNube, canjearCodigo, firmaValida, ordenDesdeApi, siguientePagina, urlAutorizacion,
  type ConfigTiendaNube,
} from "@/lib/tiendanube/api";
import { sincronizarPlataforma, sincronizarTodas, urlPublica } from "@/lib/integraciones/sincronizar";

/**
 * 🔴 Tienda Nube.
 *
 * Lo que no se puede romper:
 * - Un webhook sin la firma de la app no mueve stock.
 * - Una orden se descuenta una vez, cualquiera sea el orden y la cantidad de
 *   avisos; cancelada devuelve, reabierta vuelve a descontar.
 * - El token no se guarda en claro y no sirve en otra tienda.
 * - Vincular no adivina: un SKU que no cruza limpio no se vincula.
 */

const CFG: ConfigTiendaNube = { appId: "1234", clientSecret: "secreto-de-la-app", contacto: "dev@example.com" };

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: number;
let vId: number;

beforeEach(async () => {
  // Sin ARCA_MASTER_KEY a propósito: las integraciones usan su propia clave.
  vi.stubEnv("ARCA_MASTER_KEY", "");
  vi.stubEnv("INTEGRACIONES_MASTER_KEY", Buffer.alloc(32, 7).toString("base64"));
  db = await createTestDb();
  store = await seedTestStore(db);
  await seedTestUser(db, "u1", "owner", store);
  const [p] = await db.insert(products).values({ storeId: store, name: "Mazo", basePrice: 1000 }).returning();
  const [v] = await db.insert(productVariants)
    .values({ storeId: store, productId: p.id, name: "", sku: "MAZO-1", stock: 10 }).returning();
  vId = v.id;
});

const stockDe = async (id = vId) =>
  (await db.select({ s: productVariants.stock }).from(productVariants).where(eq(productVariants.id, id)))[0].s;

async function conectarYVincular() {
  await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "777", accessToken: "tok-777" });
  await confirmarVinculos(db, {
    storeId: store, provider: "tiendanube",
    vinculos: [{ variantId: vId, externalProductId: "P1", externalVariantId: "V1" }],
  });
}

/**
 * Tienda Nube de mentira, a nivel HTTP: lo que importa probar del cliente es
 * qué manda y cómo lee lo que vuelve.
 */
function tiendaNubeFalsa(opts: {
  ordenes?: Record<string, any>;
  productos?: any[][];
  webhooks?: { id: number; event: string; url: string }[];
  rateLimitPrimero?: number;
  caida?: boolean;
  /** Ids que devuelve el listado de órdenes recientes. */
  recientes?: string[];
  /** La API de webhooks contesta error. */
  webhooksCaidos?: boolean;
} = {}) {
  const pedidos: { metodo: string; url: string; cuerpo: any; headers: Record<string, string> }[] = [];
  const stock = new Map<string, number>();
  const webhooks = [...(opts.webhooks ?? [])];
  let limitar = opts.rateLimitPrimero ?? 0;
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const metodo = init?.method ?? "GET";
    const cuerpo = init?.body ? JSON.parse(String(init.body)) : undefined;
    pedidos.push({ metodo, url, cuerpo, headers: (init?.headers ?? {}) as Record<string, string> });
    if (opts.caida) return new Response("down", { status: 503 });
    if (limitar > 0) { limitar--; return new Response("", { status: 429, headers: { "x-rate-limit-reset": "5" } }); }
    const ruta = new URL(url).pathname.replace(/^\/2025-03\/\d+/, "");
    let m;
    if (ruta === "/orders" && metodo === "GET") return Response.json((opts.recientes ?? []).map((id) => ({ id: Number(id) })));
    if (ruta.startsWith("/webhooks") && opts.webhooksCaidos) return new Response("{}", { status: 500 });
    if ((m = ruta.match(/^\/orders\/(\w+)$/))) {
      const o = opts.ordenes?.[m[1]];
      return o ? Response.json(o) : new Response(JSON.stringify({ description: "Not Found" }), { status: 404 });
    }
    if ((m = ruta.match(/^\/products\/(\w+)\/variants\/stock$/)) && metodo === "POST") {
      stock.set(`${m[1]}/${cuerpo.id ?? ""}`, cuerpo.value);
      return Response.json([]);
    }
    if (ruta === "/products") {
      const pagina = Number(new URL(url).searchParams.get("page") ?? "1");
      const paginas = opts.productos ?? [[]];
      const headers: Record<string, string> = {};
      if (pagina < paginas.length) {
        headers.link = `<https://api.tiendanube.com/2025-03/777/products?page=${pagina + 1}&per_page=200>; rel="next"`;
      }
      return Response.json(paginas[pagina - 1] ?? [], { headers });
    }
    if (ruta === "/webhooks" && metodo === "GET") return Response.json(webhooks);
    if (ruta === "/webhooks" && metodo === "POST") {
      webhooks.push({ id: webhooks.length + 100, ...cuerpo });
      return Response.json({}, { status: 201 });
    }
    if ((m = ruta.match(/^\/webhooks\/(\d+)$/)) && metodo === "PUT") {
      const w = webhooks.find((x) => x.id === Number(m![1]))!;
      w.url = cuerpo.url;
      return Response.json(w);
    }
    return new Response("?", { status: 404 });
  }) as typeof fetch;
  return { fetch: f, pedidos, stock, webhooks };
}

const orden = (estado: "open" | "cancelled", productos: any[] = [{ product_id: "P1", variant_id: "V1", quantity: "2", sku: "MAZO-1", name: "Mazo" }]) =>
  ({ id: 1, status: estado, products: productos });

// ---------------------------------------------------------------------------

describe("firma del webhook", () => {
  const cuerpo = JSON.stringify({ store_id: 777, event: "order/created", id: 55 });
  const firma = createHmac("sha256", CFG.clientSecret).update(cuerpo).digest("hex");

  it("acepta la firma hecha con el secret de la app sobre el cuerpo crudo", () => {
    expect(firmaValida(cuerpo, firma, CFG.clientSecret)).toBe(true);
    expect(firmaValida(cuerpo, firma.toUpperCase(), CFG.clientSecret)).toBe(true);
  });

  it("rechaza sin firma, con otro secret o con el cuerpo tocado", () => {
    expect(firmaValida(cuerpo, null, CFG.clientSecret)).toBe(false);
    expect(firmaValida(cuerpo, firma, "otro")).toBe(false);
    expect(firmaValida(cuerpo.replace("55", "56"), firma, CFG.clientSecret)).toBe(false);
    // El mismo JSON re-serializado con espacios ya no es lo que se firmó.
    expect(firmaValida(JSON.stringify(JSON.parse(cuerpo), null, 1), firma, CFG.clientSecret)).toBe(false);
  });
});

describe("cliente HTTP", () => {
  it("pone stock absoluto en la variante, con token y User-Agent", async () => {
    const tn = tiendaNubeFalsa();
    const c = new ClienteTiendaNube(CFG, "777", "tok", { fetch: tn.fetch });
    await c.ponerStock({ externalProductId: "P1", externalVariantId: "55" }, 4);
    const [p] = tn.pedidos;
    expect(p.metodo).toBe("POST");
    expect(p.url).toBe("https://api.tiendanube.com/2025-03/777/products/P1/variants/stock");
    expect(p.cuerpo).toEqual({ action: "replace", value: 4, id: 55 });
    expect(p.headers.Authorization).toBe("Bearer tok");
    expect(p.headers["User-Agent"]).toContain("dev@example.com");
  });

  it("con 429 espera y reintenta", async () => {
    const tn = tiendaNubeFalsa({ rateLimitPrimero: 2 });
    const dormir = vi.fn(async () => {});
    const c = new ClienteTiendaNube(CFG, "777", "tok", { fetch: tn.fetch, dormir });
    await c.ponerStock({ externalProductId: "P1", externalVariantId: "55" }, 4);
    expect(dormir).toHaveBeenCalledTimes(2);
    expect(dormir).toHaveBeenCalledWith(5);
    expect(tn.stock.get("P1/55")).toBe(4);
  });

  it("un error de la API se propaga con el status", async () => {
    const c = new ClienteTiendaNube(CFG, "777", "tok", { fetch: tiendaNubeFalsa({ caida: true }).fetch });
    await expect(c.ponerStock({ externalProductId: "P1", externalVariantId: null }, 1)).rejects.toThrow("Tienda Nube 503");
  });

  it("lista todas las páginas y arma el título con los valores de la variante", async () => {
    const tn = tiendaNubeFalsa({
      productos: [
        [{ id: 1, name: { es: "Remera" }, variants: [{ id: 11, sku: " R-S ", stock: 3, values: [{ es: "S" }] }] }],
        [{ id: 2, name: { es: "Taza" }, variants: [{ id: 21, sku: null, stock: null, values: [] }] }],
      ],
    });
    const c = new ClienteTiendaNube(CFG, "777", "tok", { fetch: tn.fetch });
    expect(await c.listarPublicaciones()).toEqual([
      { externalProductId: "1", externalVariantId: "11", sku: "R-S", titulo: "Remera (S)", stock: 3 },
      { externalProductId: "2", externalVariantId: "21", sku: null, titulo: "Taza", stock: null },
    ]);
  });

  it("no sigue un Link a otro host: ahí iría el token", () => {
    expect(siguientePagina('<https://api.tiendanube.com/2025-03/1/products?page=2>; rel="next"'))
      .toBe("https://api.tiendanube.com/2025-03/1/products?page=2");
    expect(siguientePagina('<https://evil.example/products?page=2>; rel="next"')).toBeNull();
    expect(siguientePagina('<https://api.tiendanube.com/x>; rel="last"')).toBeNull();
    expect(siguientePagina(null)).toBeNull();
  });

  it("una orden que no existe es null, no un error", async () => {
    const c = new ClienteTiendaNube(CFG, "777", "tok", { fetch: tiendaNubeFalsa().fetch });
    expect(await c.leerOrden("999")).toBeNull();
  });

  it("traduce la orden: cantidades en texto, cancelada por status", () => {
    expect(ordenDesdeApi(orden("cancelled"))).toEqual({
      cancelada: true,
      lineas: [{ externalProductId: "P1", externalVariantId: "V1", sku: "MAZO-1", cantidad: 2, titulo: "Mazo" }],
      creadaEn: null,
    });
    expect(ordenDesdeApi({ status: "closed", products: [], created_at: "2026-11-01T10:00:00-03:00" }))
      .toEqual({ cancelada: false, lineas: [], creadaEn: new Date("2026-11-01T13:00:00Z") });
  });

  it("suscribe los webhooks sin duplicar y corrige los que apuntan a otro dominio", async () => {
    const tn = tiendaNubeFalsa({
      webhooks: [
        { id: 1, event: "order/created", url: "https://nuevo.example/api/integraciones/tiendanube/webhook" },
        { id: 2, event: "order/paid", url: "https://viejo.example/api/integraciones/tiendanube/webhook" },
      ],
    });
    const c = new ClienteTiendaNube(CFG, "777", "tok", { fetch: tn.fetch });
    const url = "https://nuevo.example/api/integraciones/tiendanube/webhook";
    await c.registrarWebhooks(url);
    await c.registrarWebhooks(url);
    expect(tn.webhooks.map((w) => w.event).sort()).toEqual(
      ["app/uninstalled", "order/cancelled", "order/created", "order/paid", "order/updated"],
    );
    expect(tn.webhooks.every((w) => w.url === url)).toBe(true);
  });

  it("canjea el código por el token y el id de la tienda", async () => {
    const f = vi.fn(async () => Response.json({ access_token: "abc", token_type: "bearer", user_id: 777 }));
    expect(await canjearCodigo(CFG, "cod", f as unknown as typeof fetch)).toEqual({ accessToken: "abc", externalStoreId: "777" });
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ client_id: "1234", grant_type: "authorization_code", code: "cod" });
    expect(urlAutorizacion(CFG, "st")).toBe("https://www.tiendanube.com/apps/1234/authorize?state=st");
  });

  it("un canje rechazado no devuelve token", async () => {
    const f = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
    await expect(canjearCodigo(CFG, "cod", f as unknown as typeof fetch)).rejects.toThrow("No se pudo conectar");
  });
});

describe("conexión", () => {
  it("guarda el token sellado y atado a la tienda", async () => {
    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "777", accessToken: "tok-777" });
    const i = (await integracionDe(db, store, "tiendanube"))!;
    expect(i.accessTokenSealed).not.toContain("tok-777");
    expect(tokenDe(i)).toBe("tok-777");
    // Copiado a otra tienda no abre.
    expect(() => tokenDe({ ...i, storeId: store + 1 })).toThrow();
  });

  it("una cuenta de Tienda Nube no se conecta a dos locales", async () => {
    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "777", accessToken: "a" });
    const otra = await seedTestStore(db, "otra");
    await expect(conectarIntegracion(db, { storeId: otra, provider: "tiendanube", externalStoreId: "777", accessToken: "b" }))
      .rejects.toThrow("CUENTA_DE_OTRA_TIENDA");
  });

  it("reconectar la misma cuenta conserva los vínculos y re-publica; otra cuenta los borra", async () => {
    await conectarYVincular();
    await db.delete(stockSyncPendiente);
    await desconectarIntegracion(db, store, "tiendanube");
    expect(tokenDe((await integracionDe(db, store, "tiendanube"))!)).toBeNull();

    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "777", accessToken: "t2" });
    expect(await db.select().from(variantExternalLinks)).toHaveLength(1);
    expect(await db.select().from(stockSyncPendiente)).toHaveLength(1);

    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "888", accessToken: "t3" });
    expect(await db.select().from(variantExternalLinks)).toHaveLength(0);
    expect(await db.select().from(stockSyncPendiente)).toHaveLength(0);
  });

  it("reconectar la misma cuenta conserva desde cuándo cuentan sus órdenes; otra cuenta arranca de cero", async () => {
    await conectarYVincular();
    const original = (await integracionDe(db, store, "tiendanube"))!.conectadaEn!;
    await desconectarIntegracion(db, store, "tiendanube");
    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "777", accessToken: "t2" });
    expect((await integracionDe(db, store, "tiendanube"))!.conectadaEn!.getTime()).toBe(original.getTime());
    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "888", accessToken: "t3" });
    expect((await integracionDe(db, store, "tiendanube"))!.conectadaEn!.getTime()).toBeGreaterThanOrEqual(original.getTime());
  });

  it("desconectar no pierde las órdenes por procesar: se procesan al reconectar la misma cuenta", async () => {
    await conectarYVincular();
    await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "70" });
    await desconectarIntegracion(db, store, "tiendanube");
    expect(await db.select().from(ordenesExternasPendientes)).toHaveLength(1);
    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "777", accessToken: "t2" });
    const tn = tiendaNubeFalsa({ ordenes: { "70": orden("open") } });
    await sincronizarPlataforma(db, store, "tiendanube", { cfg: { tiendanube: CFG }, fetch: tn.fetch });
    expect(await stockDe()).toBe(8);
  });

  it("una orden ya descontada que se cancela se devuelve aunque sea de antes de la fecha de conexión", async () => {
    await conectarYVincular();
    await reconciliarOrdenExterna(db, {
      storeId: store, provider: "tiendanube", externalOrderId: "71",
      orden: { cancelada: false, lineas: [{ externalProductId: "P1", externalVariantId: "V1", cantidad: 2 }] },
    });
    expect(await stockDe()).toBe(8);
    await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "71" });
    const tn = tiendaNubeFalsa({ ordenes: { "71": { ...orden("cancelled"), created_at: "2020-01-01T00:00:00Z" } } });
    await sincronizarPlataforma(db, store, "tiendanube", { cfg: { tiendanube: CFG }, fetch: tn.fetch });
    expect(await stockDe()).toBe(10);
  });

  it("un store/redact atrasado no corta una conexión que se rehízo", async () => {
    await conectarYVincular();
    expect(await desconectarPorCuentaExterna(db, "tiendanube", "777", { soloSiInactiva: true })).toBeNull();
    expect((await integracionDe(db, store, "tiendanube"))!.activa).toBe(true);
    await desconectarIntegracion(db, store, "tiendanube");
    expect(await desconectarPorCuentaExterna(db, "tiendanube", "777", { soloSiInactiva: true })).toEqual({ storeId: store });
  });

  it("desinstalar la app desconecta y deja de anotar órdenes", async () => {
    await conectarYVincular();
    expect(await desconectarPorCuentaExterna(db, "tiendanube", "777")).toEqual({ storeId: store });
    expect(await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "1" })).toBeNull();
    expect(await desconectarPorCuentaExterna(db, "tiendanube", "nadie")).toBeNull();
  });

  it("cambiar el colchón re-publica todo lo vinculado", async () => {
    await conectarYVincular();
    await db.delete(stockSyncPendiente);
    await guardarColchon(db, store, "tiendanube", 2);
    expect(await db.select().from(stockSyncPendiente)).toHaveLength(1);
    await expect(guardarColchon(db, store, "tiendanube", -1)).rejects.toThrow("COLCHON_INVALIDO");
    await expect(guardarColchon(db, store, "tiendanube", 1.5)).rejects.toThrow("COLCHON_INVALIDO");
  });
});

describe("vincular por SKU", () => {
  const pub = (over: Partial<PublicacionListada>): PublicacionListada => ({
    externalProductId: "P", externalVariantId: "V", sku: null, titulo: "x", stock: 0, ...over,
  });

  it("separa lo que cruza, lo que no tiene SKU, lo que no existe acá y lo repetido allá", async () => {
    const [p] = await db.insert(products).values({ storeId: store, name: "Dado", basePrice: 10 }).returning();
    await db.insert(productVariants).values({ storeId: store, productId: p.id, name: "Rojo", sku: "DADO-R", stock: 4 });
    const r = await proponerVinculos(db, {
      storeId: store, provider: "tiendanube",
      publicaciones: [
        pub({ externalProductId: "1", sku: " MAZO-1 ", titulo: "Mazo TN", stock: 7 }),
        pub({ externalProductId: "2", sku: null }),
        pub({ externalProductId: "3", sku: "NO-EXISTE" }),
        pub({ externalProductId: "4", sku: "DADO-R" }),
        pub({ externalProductId: "5", sku: "DADO-R" }),
      ],
    });
    expect(r.nuevas).toEqual([expect.objectContaining({ variantId: vId, nombre: "Mazo", stockAca: 10 })]);
    expect(r.sinSku.map((x) => x.externalProductId)).toEqual(["2"]);
    expect(r.sinCoincidencia.map((x) => x.externalProductId)).toEqual(["3"]);
    expect(r.skuRepetido.map((x) => x.externalProductId)).toEqual(["4", "5"]);
  });

  it("no escribe nada al proponer; al confirmar vincula y deja el pendiente; lo ya vinculado se saltea", async () => {
    await conectarIntegracion(db, { storeId: store, provider: "tiendanube", externalStoreId: "777", accessToken: "t" });
    await db.delete(stockSyncPendiente);
    const publicaciones = [pub({ externalProductId: "P1", externalVariantId: "V1", sku: "MAZO-1" })];
    const r = await proponerVinculos(db, { storeId: store, provider: "tiendanube", publicaciones });
    expect(await db.select().from(variantExternalLinks)).toHaveLength(0);

    const vinculos = r.nuevas.map((n) => ({ variantId: n.variantId, ...n.publicacion }));
    expect(await confirmarVinculos(db, { storeId: store, provider: "tiendanube", vinculos })).toEqual({ vinculadas: 1 });
    expect(await db.select().from(stockSyncPendiente)).toHaveLength(1);
    expect(await confirmarVinculos(db, { storeId: store, provider: "tiendanube", vinculos })).toEqual({ vinculadas: 0 });

    const otra = await proponerVinculos(db, { storeId: store, provider: "tiendanube", publicaciones });
    expect(otra).toMatchObject({ nuevas: [], yaVinculadas: 1 });
  });

  it("no vincula una variante de otra tienda", async () => {
    const otra = await seedTestStore(db, "otra");
    await expect(confirmarVinculos(db, {
      storeId: otra, provider: "tiendanube",
      vinculos: [{ variantId: vId, externalProductId: "P1", externalVariantId: "V1" }],
    })).rejects.toThrow("VARIANT_NOT_FOUND");
  });
});

describe("órdenes", () => {
  const ref = { storeId: 0, provider: "tiendanube" as const, externalOrderId: "55" };
  const abierta: OrdenExterna = { cancelada: false, lineas: [{ externalProductId: "P1", externalVariantId: "V1", cantidad: 2 }] };
  const cancelada: OrdenExterna = { ...abierta, cancelada: true };

  it("anotar es una fila por orden, aunque lleguen tres avisos", async () => {
    await conectarYVincular();
    for (let i = 0; i < 3; i++) {
      expect(await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "55" }))
        .toEqual({ storeId: store });
    }
    const filas = await db.select().from(ordenesExternasPendientes);
    expect(filas).toHaveLength(1);
    expect(filas[0].version).toBe(3);
    expect(await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "desconocida", externalOrderId: "55" })).toBeNull();
  });

  it("abierta descuenta una vez; cancelada devuelve; reabierta vuelve a descontar", async () => {
    await conectarYVincular();
    const r = { ...ref, storeId: store };
    await reconciliarOrdenExterna(db, { ...r, orden: abierta });
    await reconciliarOrdenExterna(db, { ...r, orden: abierta });
    expect(await stockDe()).toBe(8);
    await reconciliarOrdenExterna(db, { ...r, orden: cancelada });
    await reconciliarOrdenExterna(db, { ...r, orden: cancelada });
    expect(await stockDe()).toBe(10);
    await reconciliarOrdenExterna(db, { ...r, orden: abierta });
    expect(await stockDe()).toBe(8);
    await reconciliarOrdenExterna(db, { ...r, orden: cancelada });
    expect(await stockDe()).toBe(10);
  });

  it("un aviso tardío de 'creada' (sin reabrir) no descuenta una orden cancelada", async () => {
    await conectarYVincular();
    const r = { ...ref, storeId: store };
    await aplicarVentaExterna(db, { ...r, lineas: abierta.lineas });
    await revertirVentaExterna(db, r);
    expect(await aplicarVentaExterna(db, { ...r, lineas: abierta.lineas })).toEqual({ estado: "duplicada" });
    expect(await stockDe()).toBe(10);
  });

  it("cancelada antes de procesarse nunca descuenta", async () => {
    await conectarYVincular();
    await reconciliarOrdenExterna(db, { ...ref, storeId: store, orden: cancelada });
    expect(await stockDe()).toBe(10);
  });

  it("procesar lee el estado actual, borra lo procesado y reintenta lo que falló con un solo aviso", async () => {
    await conectarYVincular();
    for (const id of ["1", "2", "3"]) {
      await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: id });
    }
    const leerOrden = vi.fn(async (id: string) => {
      if (id === "1") return abierta;
      if (id === "2") return null;
      throw new Error("Tienda Nube 503");
    });
    const ahora = new Date();
    const r = await procesarOrdenesPendientes(db, { storeId: store, provider: "tiendanube", leerOrden, ahora });
    // La "2" no existe todavía: recién avisada, puede que la API no la tenga
    // aún. Se reintenta en vez de descartarla, y sin aviso al dueño.
    expect(r).toEqual({ procesadas: 1, fallidas: 2, descartadas: 0 });
    expect(await stockDe()).toBe(8);
    const quedan = await db.select().from(ordenesExternasPendientes).orderBy(ordenesExternasPendientes.externalOrderId);
    expect(quedan.map((q) => [q.externalOrderId, q.intentos, q.procesandoHasta])).toEqual([["2", 1, null], ["3", 1, null]]);
    expect(quedan[1].proximoIntento!.getTime()).toBeGreaterThan(ahora.getTime());

    // Antes de tiempo no se reintenta; después sí, y no repite el aviso.
    expect(await procesarOrdenesPendientes(db, { storeId: store, provider: "tiendanube", leerOrden, ahora }))
      .toEqual({ procesadas: 0, fallidas: 0, descartadas: 0 });
    const despues = new Date(ahora.getTime() + 2 * 60_000);
    await procesarOrdenesPendientes(db, { storeId: store, provider: "tiendanube", leerOrden, ahora: despues });
    const avisos = await db.select().from(notifications).where(eq(notifications.type, "sync_externa"));
    expect(avisos).toHaveLength(1);

    // Pasado el rato, una orden que sigue sin existir se descarta.
    const muchoDespues = new Date(ahora.getTime() + 3 * 3600_000);
    const r2 = await procesarOrdenesPendientes(db, { storeId: store, provider: "tiendanube", leerOrden, ahora: muchoDespues });
    expect(r2.descartadas).toBe(1);
    expect((await db.select().from(ordenesExternasPendientes)).map((q) => q.externalOrderId)).toEqual(["3"]);
  });

  it("una orden que otro proceso está procesando no se toca", async () => {
    await conectarYVincular();
    await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "9" });
    const ahora = new Date();
    await db.update(ordenesExternasPendientes).set({ procesandoHasta: new Date(ahora.getTime() + 60_000) });
    const leerOrden = vi.fn(async () => abierta);
    expect(await procesarOrdenesPendientes(db, { storeId: store, provider: "tiendanube", leerOrden, ahora }))
      .toEqual({ procesadas: 0, fallidas: 0, descartadas: 0 });
    expect(leerOrden).not.toHaveBeenCalled();
    // Si el proceso que la tenía se cayó, la marca vence y se procesa.
    const tarde = new Date(ahora.getTime() + 5 * 60_000);
    expect((await procesarOrdenesPendientes(db, { storeId: store, provider: "tiendanube", leerOrden, ahora: tarde })).procesadas).toBe(1);
    expect(await stockDe()).toBe(8);
  });

  it("un aviso que llega mientras se procesa la orden no se pierde", async () => {
    await conectarYVincular();
    await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "9" });
    let estado: OrdenExterna = abierta;
    await procesarOrdenesPendientes(db, {
      storeId: store, provider: "tiendanube",
      leerOrden: async () => {
        const leida = estado;
        // La cancelan justo después de la primera lectura, y llega el aviso.
        if (estado === abierta) {
          await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "9" });
          estado = cancelada;
        }
        return leida;
      },
    });
    // Se releyó en la misma pasada: la cancelación ya devolvió el stock y no
    // queda nada pendiente.
    expect(await stockDe()).toBe(10);
    expect(await db.select().from(ordenesExternasPendientes)).toHaveLength(0);
  });

  it("una orden ya descontada que editaron allá se corrige a la diferencia", async () => {
    await conectarYVincular();
    const r = { storeId: store, provider: "tiendanube" as const, externalOrderId: "60" };
    const linea = (cantidad: number) => [{ externalProductId: "P1", externalVariantId: "V1", cantidad }];
    await reconciliarOrdenExterna(db, { ...r, orden: { cancelada: false, lineas: linea(3) } });
    expect(await stockDe()).toBe(7);
    await reconciliarOrdenExterna(db, { ...r, orden: { cancelada: false, lineas: linea(1) } });
    expect(await stockDe()).toBe(9);
    await reconciliarOrdenExterna(db, { ...r, orden: { cancelada: false, lineas: linea(2) } });
    expect(await stockDe()).toBe(8);
    // Sacaron la línea entera.
    await reconciliarOrdenExterna(db, { ...r, orden: { cancelada: false, lineas: [] } });
    expect(await stockDe()).toBe(10);
    // Y cancelar después no devuelve de más.
    await reconciliarOrdenExterna(db, { ...r, orden: { cancelada: true, lineas: [] } });
    expect(await stockDe()).toBe(10);
  });

  it("una línea que no se descontó la primera vez no se descuenta al editar (ya se avisó para ajustar a mano)", async () => {
    await conectarYVincular();
    const [p] = await db.insert(products).values({ storeId: store, name: "Dado", basePrice: 10 }).returning();
    const [dado] = await db.insert(productVariants).values({ storeId: store, productId: p.id, name: "", stock: 5 }).returning();
    const r = { storeId: store, provider: "tiendanube" as const, externalOrderId: "61" };
    const lineas = [
      { externalProductId: "P1", externalVariantId: "V1", cantidad: 1 },
      { externalProductId: "P9", externalVariantId: "V9", cantidad: 2 },
    ];
    await reconciliarOrdenExterna(db, { ...r, orden: { cancelada: false, lineas } });
    await confirmarVinculos(db, { storeId: store, provider: "tiendanube", vinculos: [{ variantId: dado.id, externalProductId: "P9", externalVariantId: "V9" }] });
    await reconciliarOrdenExterna(db, { ...r, orden: { cancelada: false, lineas } });
    expect(await stockDe()).toBe(9);
    expect(await stockDe(dado.id)).toBe(5);
  });

  it("propiedad: tras cualquier secuencia de estados, el stock refleja el último estado de cada orden", async () => {
    await conectarYVincular();
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ orden: fc.constantFrom("a", "b", "c"), cancelada: fc.boolean(), cantidad: fc.integer({ min: 1, max: 3 }) }), { maxLength: 15 }),
        async (pasos) => {
          await db.update(productVariants).set({ stock: 100 }).where(eq(productVariants.id, vId));
          // Cada orden de la corrida es nueva: el id lleva un sufijo único.
          const sufijo = Math.random().toString(36).slice(2);
          const cantidadDe = new Map<string, number>();
          const ultimo = new Map<string, boolean>();
          for (const p of pasos) {
            // La cantidad de una orden es la de su primera aparición: una
            // orden no cambia de cantidad entre lecturas.
            if (!cantidadDe.has(p.orden)) cantidadDe.set(p.orden, p.cantidad);
            await reconciliarOrdenExterna(db, {
              storeId: store, provider: "tiendanube", externalOrderId: `${p.orden}-${sufijo}`,
              orden: { cancelada: p.cancelada, lineas: [{ externalProductId: "P1", externalVariantId: "V1", cantidad: cantidadDe.get(p.orden)! }] },
            });
            ultimo.set(p.orden, p.cancelada);
          }
          let esperado = 100;
          for (const [o, canc] of ultimo) if (!canc) esperado -= cantidadDe.get(o)!;
          expect(await stockDe()).toBe(esperado);
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("sincronizar una tienda de punta a punta", () => {
  it("lee la orden, la descuenta y publica el stock nuevo menos el colchón", async () => {
    await conectarYVincular();
    await guardarColchon(db, store, "tiendanube", 1);
    await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "55" });
    const tn = tiendaNubeFalsa({ ordenes: { "55": orden("open") } });
    const r = await sincronizarPlataforma(db, store, "tiendanube", { cfg: { tiendanube: CFG }, fetch: tn.fetch });
    expect(r?.ordenes).toEqual({ procesadas: 1, fallidas: 0, descartadas: 0 });
    expect(await stockDe()).toBe(8);
    expect(tn.stock.get("P1/V1")).toBe(7);
    expect(await db.select().from(stockSyncPendiente)).toHaveLength(0);
    const [i] = await db.select().from(storeIntegrations).where(and(eq(storeIntegrations.storeId, store)));
    expect(i.ultimaSincronizacion).not.toBeNull();
  });

  it("sin la app configurada o desconectada no hace nada", async () => {
    await conectarYVincular();
    expect(await sincronizarPlataforma(db, store, "tiendanube", { cfg: { tiendanube: null } })).toBeNull();
    await desconectarIntegracion(db, store, "tiendanube");
    expect(await sincronizarPlataforma(db, store, "tiendanube", { cfg: { tiendanube: CFG }, fetch: tiendaNubeFalsa().fetch })).toBeNull();
  });

  it("una orden creada antes de conectar no descuenta, aunque avise que cambió", async () => {
    await conectarYVincular();
    await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "40" });
    await anotarOrdenExterna(db, { provider: "tiendanube", externalStoreId: "777", externalOrderId: "41" });
    const tn = tiendaNubeFalsa({
      ordenes: {
        "40": { ...orden("open"), created_at: "2020-01-01T00:00:00-03:00" },
        "41": { ...orden("open"), created_at: new Date(Date.now() + 60_000).toISOString() },
      },
    });
    const r = await sincronizarPlataforma(db, store, "tiendanube", { cfg: { tiendanube: CFG }, fetch: tn.fetch });
    expect(r?.ordenes).toEqual({ procesadas: 1, fallidas: 0, descartadas: 1 });
    expect(await stockDe()).toBe(8);
  });
});

describe("pasada diaria", () => {
  it("vuelve a suscribir los avisos de órdenes que falten, en la URL pública", async () => {
    await conectarYVincular();
    const tn = tiendaNubeFalsa({ webhooks: [{ id: 1, event: "order/created", url: "https://tienda.example/api/integraciones/tiendanube/webhook" }] });
    await sincronizarTodas(db, { cfg: { tiendanube: CFG, mercadolibre: null }, fetch: tn.fetch, urlBase: "https://tienda.example" });
    expect(tn.webhooks).toHaveLength(5);
    expect(tn.webhooks.every((w) => w.url === "https://tienda.example/api/integraciones/tiendanube/webhook")).toBe(true);
  });

  it("recupera una venta cuyo aviso nunca llegó", async () => {
    await conectarYVincular();
    const tn = tiendaNubeFalsa({ recientes: ["80"], ordenes: { "80": orden("open") } });
    await sincronizarTodas(db, { cfg: { tiendanube: CFG, mercadolibre: null }, fetch: tn.fetch, urlBase: null });
    expect(await stockDe()).toBe(8);
    // Al día siguiente vuelve a aparecer en el barrido y no se descuenta de nuevo.
    await sincronizarTodas(db, { cfg: { tiendanube: CFG, mercadolibre: null }, fetch: tn.fetch, urlBase: null });
    expect(await stockDe()).toBe(8);
  });

  it("si Tienda Nube rechaza la suscripción de avisos, igual se procesan órdenes y stock", async () => {
    await conectarYVincular();
    const tn = tiendaNubeFalsa({ webhooksCaidos: true, recientes: ["81"], ordenes: { "81": orden("open") } });
    const r = await sincronizarTodas(db, { cfg: { tiendanube: CFG, mercadolibre: null }, fetch: tn.fetch, urlBase: "https://tienda.example" });
    expect(r.fallidas).toBe(1);
    expect(await stockDe()).toBe(8);
    expect(tn.stock.get("P1/V1")).toBe(8);
    const i = (await integracionDe(db, store, "tiendanube"))!;
    expect(i.ultimoError).toContain("suscribir avisos");
  });

  it("sin URL pública no suscribe nada (local, previews)", async () => {
    await conectarYVincular();
    const tn = tiendaNubeFalsa();
    await sincronizarTodas(db, { cfg: { tiendanube: CFG, mercadolibre: null }, fetch: tn.fetch, urlBase: null });
    expect(tn.webhooks).toHaveLength(0);
  });

  it("la URL pública sale de BETTER_AUTH_URL, solo si es https y no local", () => {
    expect(urlPublica({ BETTER_AUTH_URL: "https://stock-tienda.vercel.app/" } as unknown as NodeJS.ProcessEnv)).toBe("https://stock-tienda.vercel.app");
    expect(urlPublica({ BETTER_AUTH_URL: "http://localhost:3000" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(urlPublica({ BETTER_AUTH_URL: "https://localhost:3000" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(urlPublica({} as unknown as NodeJS.ProcessEnv)).toBeNull();
  });
});
