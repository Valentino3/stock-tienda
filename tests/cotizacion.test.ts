import { describe, it, expect, beforeEach, vi } from "vitest";
import fc from "fast-check";
import { createTestDb, seedTestUser, seedTestStore } from "./helpers/db";
import { cotizaciones, products, productVariants } from "@/db/schema";
import { savePricingConfig, getPricingConfig } from "@/domain/pricing-config";
import { crearLoteRecalculo } from "@/domain/pricing-recalc";
import {
  cotizacionVigente, cotizacionDeFuente, cotizacionEfectiva, componerVigente,
  variacionDesdeRecalculo, hayQueAvisarRecalculo, TTL_COTIZACION_MS, urlDolarApi,
} from "@/domain/cotizacion";

/**
 * Cotización automática: blue (u oficial) + recargo en pesos.
 *
 * Lo que protege esta suite, en orden de gravedad:
 *   1. La API caída nunca tira error: devuelve el último dato, marcado viejo.
 *   2. La fuente manual no sale a la red: es lo que tienen hoy todas las
 *      tiendas y no puede empezar a depender de dolarapi.com.
 *   3. Dentro de los 30 minutos no se vuelve a bajar.
 *   4. efectiva = base + recargo, al centavo.
 */

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: number;

beforeEach(async () => {
  db = await createTestDb();
  store = await seedTestStore(db);
  await seedTestUser(db, "u1", "owner", store);
});

const T0 = new Date("2026-11-29T15:00:00Z");
const mas = (ms: number) => new Date(T0.getTime() + ms);

/** Un fetch falso que responde lo que dolarapi.com respondería. */
function apiQueResponde(venta: number, compra = venta - 20) {
  return vi.fn(async (url: string | URL | Request) => {
    const casa = String(url).split("/").pop();
    return new Response(JSON.stringify({ moneda: "USD", casa, nombre: casa, compra, venta }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  });
}

const apiCaida = () => vi.fn(async () => { throw new TypeError("fetch failed"); });

async function configurar(extra: Record<string, unknown> = {}) {
  await savePricingConfig(db, {
    storeId: store, userId: "u1", usdRate: 1300,
    roundingMode: "nearest", roundingStep: 100, ...extra,
  } as any);
}

describe("efectiva = base + recargo", () => {
  /** Importes con dos decimales, generados desde centavos para no inventar 1e-17. */
  const pesos = (max: number) => fc.integer({ min: 0, max }).map((c) => c / 100);

  it("suma al centavo exacto, sin residuo de coma flotante", () => {
    fc.assert(fc.property(pesos(1_000_000_00).filter((b) => b > 0), pesos(100_000_00), (base, recargo) => {
      const e = cotizacionEfectiva(base, recargo);
      expect(Math.round(e * 100)).toBe(Math.round(base * 100) + Math.round(recargo * 100));
      // Y el número ya viene limpio: tiene a lo sumo dos decimales.
      expect(e).toBe(Math.round(e * 100) / 100);
    }));
  });

  it("con recargo 0 la efectiva es la base", () => {
    fc.assert(fc.property(pesos(1_000_000_00), (base) => {
      expect(cotizacionEfectiva(base, 0)).toBe(base);
    }));
  });

  it("el caso del dueño: blue 1425 + 15 = 1440", async () => {
    await configurar({ usdFuente: "blue", usdRecargo: 15 });
    const c = await cotizacionVigente(db, store, { fetch: apiQueResponde(1425), ahora: T0 });
    expect(c).toMatchObject({ fuente: "blue", base: 1425, recargo: 15, efectiva: 1440, desactualizada: false });
  });

  it("el recargo también se suma a la manual", async () => {
    await configurar({ usdRecargo: 15 });
    const c = await cotizacionVigente(db, store);
    expect(c).toMatchObject({ fuente: "manual", base: 1300, efectiva: 1315 });
  });
});

describe("fuente manual", () => {
  it("no hace fetch", async () => {
    await configurar();
    const f = apiQueResponde(1425);
    const c = await cotizacionVigente(db, store, { fetch: f, ahora: T0 });
    expect(f).not.toHaveBeenCalled();
    expect(c).toMatchObject({ fuente: "manual", base: 1300, recargo: 0, efectiva: 1300, desactualizada: false });
  });

  it("una tienda que nunca configuró nada queda en manual y sin cotización", async () => {
    const f = apiQueResponde(1425);
    const c = await cotizacionVigente(db, store, { fetch: f });
    expect(f).not.toHaveBeenCalled();
    expect(c).toMatchObject({ fuente: "manual", base: null, efectiva: null });
  });

  it("la config previa a la migración sigue siendo manual con recargo 0", async () => {
    await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: 1480 });
    const cfg = await getPricingConfig(db, store);
    expect(cfg).toMatchObject({ usdFuente: "manual", usdRecargo: 0 });
  });
});

describe("fuente automática", () => {
  it("baja de dolarapi.com el valor venta y lo guarda", async () => {
    await configurar({ usdFuente: "blue" });
    const f = apiQueResponde(1425, 1405);
    const c = await cotizacionVigente(db, store, { fetch: f, ahora: T0 });

    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0][0])).toBe(urlDolarApi("blue"));
    expect(c.base).toBe(1425);
    expect(c.obtenidaEn).toEqual(T0);
    const [fila] = await db.select().from(cotizaciones);
    expect(fila).toMatchObject({ fuente: "blue", compra: 1405, venta: 1425 });
  });

  it("la oficial va a su propia URL y su propia fila", async () => {
    await configurar({ usdFuente: "oficial" });
    const f = apiQueResponde(1050);
    const c = await cotizacionVigente(db, store, { fetch: f, ahora: T0 });
    expect(String(f.mock.calls[0][0])).toBe(urlDolarApi("oficial"));
    expect(c).toMatchObject({ fuente: "oficial", base: 1050 });
  });

  it("dentro de los 30 minutos no vuelve a bajar", async () => {
    await configurar({ usdFuente: "blue" });
    const f = apiQueResponde(1425);
    await cotizacionVigente(db, store, { fetch: f, ahora: T0 });

    const g = apiQueResponde(9999);
    const c = await cotizacionVigente(db, store, { fetch: g, ahora: mas(TTL_COTIZACION_MS - 1000) });
    expect(g).not.toHaveBeenCalled();
    expect(c).toMatchObject({ base: 1425, desactualizada: false });
  });

  it("pasados los 30 minutos vuelve a bajar y pisa la fila", async () => {
    await configurar({ usdFuente: "blue" });
    await cotizacionVigente(db, store, { fetch: apiQueResponde(1425), ahora: T0 });

    const g = apiQueResponde(1460);
    const c = await cotizacionVigente(db, store, { fetch: g, ahora: mas(TTL_COTIZACION_MS) });
    expect(g).toHaveBeenCalledTimes(1);
    expect(c.base).toBe(1460);
    expect(await db.select().from(cotizaciones)).toHaveLength(1);
  });

  it("con la API caída devuelve el último dato marcado desactualizado", async () => {
    await configurar({ usdFuente: "blue", usdRecargo: 15 });
    await cotizacionVigente(db, store, { fetch: apiQueResponde(1425), ahora: T0 });

    const c = await cotizacionVigente(db, store, { fetch: apiCaida(), ahora: mas(2 * TTL_COTIZACION_MS) });
    expect(c).toMatchObject({ base: 1425, efectiva: 1440, obtenidaEn: T0, desactualizada: true });
  });

  it("con la API caída y nunca bajada, no tira: devuelve sin cotización", async () => {
    await configurar({ usdFuente: "blue" });
    const c = await cotizacionVigente(db, store, { fetch: apiCaida(), ahora: T0 });
    expect(c).toMatchObject({ fuente: "blue", base: null, efectiva: null, desactualizada: true });
  });

  it("una respuesta rota (500, venta en cero, casa equivocada) cuenta como caída", async () => {
    await configurar({ usdFuente: "blue" });
    await cotizacionVigente(db, store, { fetch: apiQueResponde(1425), ahora: T0 });
    const tarde = mas(2 * TTL_COTIZACION_MS);

    const respuestas: (() => Response)[] = [
      () => new Response("boom", { status: 500 }),
      () => new Response(JSON.stringify({ casa: "blue", venta: 0 })),
      () => new Response(JSON.stringify({ casa: "oficial", venta: 1050 })),
      () => new Response("<html>no es json</html>"),
    ];
    for (const r of respuestas) {
      const c = await cotizacionVigente(db, store, { fetch: vi.fn(async () => r()), ahora: tarde });
      expect(c).toMatchObject({ base: 1425, desactualizada: true });
    }
  });

  it("refrescar: false no sale a la red aunque el dato esté viejo", async () => {
    await cotizacionDeFuente(db, "blue", { fetch: apiQueResponde(1425), ahora: T0 });
    const f = apiQueResponde(9999);
    const d = await cotizacionDeFuente(db, "blue", { fetch: f, ahora: mas(2 * TTL_COTIZACION_MS), refrescar: false });
    expect(f).not.toHaveBeenCalled();
    expect(d).toMatchObject({ venta: 1425, desactualizada: true });
  });

  it("el dato es global: lo que bajó una tienda lo usa la otra sin volver a bajar", async () => {
    const otra = await seedTestStore(db, "otra");
    await configurar({ usdFuente: "blue" });
    await savePricingConfig(db, { storeId: otra, userId: "u1", usdRate: null, usdFuente: "blue", usdRecargo: 30 });

    await cotizacionVigente(db, store, { fetch: apiQueResponde(1425), ahora: T0 });
    const f = apiQueResponde(9999);
    const c = await cotizacionVigente(db, otra, { fetch: f, ahora: mas(60_000) });
    expect(f).not.toHaveBeenCalled();
    expect(c).toMatchObject({ base: 1425, recargo: 30, efectiva: 1455 });
  });
});

describe("config", () => {
  it("rechaza una fuente o un recargo inválidos", async () => {
    await expect(configurar({ usdFuente: "cripto" })).rejects.toThrow("INVALID_USD_SOURCE");
    await expect(configurar({ usdRecargo: -1 })).rejects.toThrow("INVALID_USD_SURCHARGE");
    await expect(configurar({ usdRecargo: Number.NaN })).rejects.toThrow("INVALID_USD_SURCHARGE");
  });

  it("guardar sin fuente ni recargo conserva los que había", async () => {
    await configurar({ usdFuente: "blue", usdRecargo: 15 });
    await configurar({ cashPct: 10 });
    expect(await getPricingConfig(db, store)).toMatchObject({ usdFuente: "blue", usdRecargo: 15 });
  });

  it("componerVigente con una fuente desconocida en la base cae a manual", () => {
    const c = componerVigente({ usdFuente: "otra", usdRate: 1300, usdRecargo: 0 } as any, null);
    expect(c).toMatchObject({ fuente: "manual", base: 1300 });
  });
});

describe("recálculo con la efectiva", () => {
  it("usa base + recargo, no usd_rate", async () => {
    await configurar({ usdFuente: "blue", usdRecargo: 15, roundingStep: 1 });
    const [p] = await db.insert(products).values({ storeId: store, name: "Sobre", basePrice: 1, basePriceUsd: 10 }).returning();
    await db.insert(productVariants).values({ storeId: store, productId: p.id, name: "" });

    const lote = await crearLoteRecalculo(db, { storeId: store, userId: "u1", fetch: apiQueResponde(1425) });
    expect(lote.usdRate).toBe(1440);
    expect(lote.preview[0].despues.price).toBe(14400);
  });

  it("con fuente automática sin ningún dato no recalcula", async () => {
    await configurar({ usdFuente: "blue" });
    await expect(crearLoteRecalculo(db, { storeId: store, userId: "u1", fetch: apiCaida() }))
      .rejects.toThrow("USD_RATE_NOT_SET");
  });
});

describe("aviso de recálculo", () => {
  it("avisa si la cotización se movió más de 5% para cualquier lado", () => {
    fc.assert(fc.property(
      fc.integer({ min: 100, max: 1_000_000 }), fc.integer({ min: 100, max: 1_000_000 }),
      (antes, ahora) => {
        // En enteros: |Δ| / antes > 1/20. El borde exacto se saltea porque ahí
        // decide la coma flotante, y un aviso de más o de menos en 5,0000% no
        // le cambia nada a nadie.
        fc.pre(20 * Math.abs(ahora - antes) !== antes);
        const v = variacionDesdeRecalculo(ahora, antes)!;
        expect(hayQueAvisarRecalculo(v)).toBe(20 * Math.abs(ahora - antes) > antes);
      },
    ));
  });

  it("sin recálculo previo o sin cotización no hay con qué comparar", () => {
    expect(variacionDesdeRecalculo(1440, null)).toBeNull();
    expect(variacionDesdeRecalculo(null, 1300)).toBeNull();
    expect(hayQueAvisarRecalculo(null)).toBe(false);
  });

  it("1300 → 1440 es +10,8%: avisa", () => {
    const v = variacionDesdeRecalculo(1440, 1300)!;
    expect(v).toBeCloseTo(0.1077, 3);
    expect(hayQueAvisarRecalculo(v)).toBe(true);
  });
});
