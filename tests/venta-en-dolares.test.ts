import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb, seedTestUser, seedTestStore } from "./helpers/db";
import { cotizaciones, products, productVariants, salePayments, sales } from "@/db/schema";
import { openCashSession } from "@/domain/cash";
import { createSale } from "@/domain/sales";
import { savePricingConfig } from "@/domain/pricing-config";
import { monedaDeReplay, replaySale } from "@/domain/sales-replay";
import { getRemito } from "@/domain/cash-close";

/**
 * Venta "en dólares": la plata sigue en pesos y la venta congela la
 * cotización con la que se le habló al cliente. Ver src/domain/moneda.ts.
 */

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: number;
let vId: number;
let sessionId: number;

beforeEach(async () => {
  db = await createTestDb();
  store = await seedTestStore(db);
  await seedTestUser(db, "u1", "owner", store);
  const [p] = await db.insert(products).values({ storeId: store, name: "Mazo", basePrice: 15200 }).returning();
  const [v] = await db.insert(productVariants).values({ storeId: store, productId: p.id, name: "", stock: 10 }).returning();
  vId = v.id;
  sessionId = (await openCashSession(db, { storeId: store, userId: "u1", openingCash: 0 })).id;
});

const vender = (extra: Record<string, unknown> = {}) =>
  createSale(db, {
    storeId: store, sellerId: "u1", paymentMethod: "efectivo",
    items: [{ variantId: vId, quantity: 1 }], ...extra,
  });

describe("createSale en dólares", () => {
  it("sin moneda es una venta en pesos, igual que siempre", async () => {
    const s = await vender();
    expect(s.moneda).toBe("ARS");
    expect(s.usdRate).toBeNull();
  });

  it("congela la cotización efectiva manual (base + recargo)", async () => {
    await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: 1500, usdRecargo: 15 } as any);
    const s = await vender({ moneda: "USD" });
    expect(s.moneda).toBe("USD");
    expect(s.usdRate).toBe(1515);
    // La plata sigue en pesos: el total, el pago y el arqueo no cambian.
    expect(s.total).toBe(15200);
    const pagos = await db.select().from(salePayments).where(eq(salePayments.saleId, s.id));
    expect(pagos).toEqual([expect.objectContaining({ method: "efectivo", amount: 15200 })]);
  });

  it("con fuente automática usa lo guardado, sin salir a la red", async () => {
    await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: null, usdFuente: "blue", usdRecargo: 15 } as any);
    // Un dato viejo: adentro de la transacción no se refresca, se usa igual.
    await db.insert(cotizaciones).values({
      fuente: "blue", compra: 1480, venta: 1500, obtenidaEn: new Date(Date.now() - 6 * 3600_000),
    });
    const s = await vender({ moneda: "USD" });
    expect(s.usdRate).toBe(1515);
  });

  it("sin cotización no deja cobrar en dólares, y no registra nada", async () => {
    await expect(vender({ moneda: "USD" })).rejects.toThrow("SIN_COTIZACION");
    expect(await db.select().from(sales)).toHaveLength(0);
  });

  it("rechaza una moneda inválida antes de tocar la base", async () => {
    await expect(vender({ moneda: "EUR" })).rejects.toThrow("MONEDA_INVALIDA");
  });

  it("la cotización queda congelada aunque la tienda la cambie después", async () => {
    await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: 1500 } as any);
    const s = await vender({ moneda: "USD" });
    await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: 2000 } as any);
    const r = (await getRemito(db, store, s.id))!;
    expect(r.moneda).toBe("USD");
    expect(r.usdRate).toBe(1500);
    expect(r.total).toBe(15200);
  });

  it("la base rechaza una venta en dólares sin cotización (backstop del CHECK)", async () => {
    const s = await vender();
    await expect(
      db.update(sales).set({ moneda: "USD", usdRate: null }).where(eq(sales.id, s.id)),
    ).rejects.toThrow();
  });
});

describe("replay offline en dólares", () => {
  const ventaOffline = (extra: Record<string, unknown>) => ({
    uid: crypto.randomUUID(),
    capturadoEn: new Date().toISOString(),
    cashSessionId: sessionId,
    paymentMethod: "efectivo" as const,
    items: [{ variantId: vId, quantity: 1, unitPrice: 15200 }],
    ...extra,
  });

  it("respeta la cotización del dispositivo, no la de la tienda al sincronizar", async () => {
    await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: 2000 } as any);
    const r = await replaySale(db, {
      storeId: store, sellerId: "u1", venta: ventaOffline({ moneda: "USD", usdRate: 1515 }),
    });
    expect(r.estado).toBe("aplicada");
    const [s] = await db.select().from(sales);
    expect(s.moneda).toBe("USD");
    expect(s.usdRate).toBe(1515);
  });

  it("una venta de un build anterior (sin moneda) entra en pesos", async () => {
    const r = await replaySale(db, { storeId: store, sellerId: "u1", venta: ventaOffline({}) });
    expect(r.estado).toBe("aplicada");
    expect(r.avisos).toEqual([]);
    const [s] = await db.select().from(sales);
    expect(s.moneda).toBe("ARS");
  });

  it("en dólares sin cotización válida entra igual, en pesos y con aviso", async () => {
    const r = await replaySale(db, {
      storeId: store, sellerId: "u1", venta: ventaOffline({ moneda: "USD", usdRate: 0 }),
    });
    expect(r.estado).toBe("aplicada");
    expect(r.avisos.join(" ")).toMatch(/en pesos/);
    const [s] = await db.select().from(sales);
    expect(s.moneda).toBe("ARS");
    expect(s.usdRate).toBeNull();
  });
});

describe("monedaDeReplay", () => {
  it("cubre los casos sin rechazar nunca", () => {
    const avisos: string[] = [];
    expect(monedaDeReplay({}, avisos)).toEqual({ moneda: "ARS", usdRate: null });
    expect(monedaDeReplay({ moneda: "ARS", usdRate: 1500 }, avisos)).toEqual({ moneda: "ARS", usdRate: null });
    expect(monedaDeReplay({ moneda: "USD", usdRate: 1515.004 }, avisos)).toEqual({ moneda: "USD", usdRate: 1515 });
    expect(avisos).toEqual([]);
    expect(monedaDeReplay({ moneda: "EUR", usdRate: 1 }, avisos)).toEqual({ moneda: "ARS", usdRate: null });
    expect(monedaDeReplay({ moneda: "USD", usdRate: Number.NaN }, avisos)).toEqual({ moneda: "ARS", usdRate: null });
    expect(avisos).toHaveLength(2);
  });
});
