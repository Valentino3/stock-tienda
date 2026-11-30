import { describe, it, expect, beforeAll } from "vitest";
import fc from "fast-check";
import { eq } from "drizzle-orm";
import { createTestDb, seedTestUser, seedTestStore } from "./helpers/db";
import { products, productVariants, salePayments, sales } from "@/db/schema";
import { openCashSession, closeCashSession, getOpenSession } from "@/domain/cash";
import { getCashSessionClose } from "@/domain/cash-close";
import { createSale, voidSale } from "@/domain/sales";
import { savePricingConfig } from "@/domain/pricing-config";

/**
 * 🔴 La caja en dos monedas, contra un modelo independiente.
 *
 * Con billetes de dólar la caja tiene dos cajones: pesos y dólares. Se
 * arquean por separado y en su moneda:
 *
 *     pesos   = inicial + la parte en `efectivo` de las ventas vivas
 *     dólares = inicial US$ + los billetes de `efectivo_usd` de las ventas vivas
 *
 * Lo que se rompe si alguien suma mal: los pesos de un pago en dólares
 * metidos en el esperado de pesos (faltante fantasma en pesos, sobrante
 * fantasma en dólares), o una venta anulada que sigue esperando billetes.
 * Cada corrida verifica además que los pagos de toda venta sumen su total en
 * pesos, y que la hoja impresa y el cierre den los mismos dólares.
 */

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: number, variantId: number;
// Precio raro a propósito: con cotizaciones al azar, los redondeos al
// centavo de dólar aparecen en casi todas las corridas.
const PRECIO = 15_237.45;

beforeAll(async () => {
  db = await createTestDb();
  store = await seedTestStore(db);
  await seedTestUser(db, "u1", "owner", store);
  const [p] = await db.insert(products).values({ storeId: store, name: "Mazo", basePrice: PRECIO }).returning();
  const [v] = await db.insert(productVariants)
    .values({ storeId: store, productId: p.id, name: "", stock: 1_000_000 }).returning();
  variantId = v.id;
});

type Op =
  | { t: "pesos"; cantidad: number; anular: boolean }
  | { t: "dolares"; cantidad: number; anular: boolean }
  | { t: "mixta"; cantidad: number; fraccion: number; anular: boolean };

const cantidad = fc.integer({ min: 1, max: 4 });
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ t: fc.constant("pesos" as const), cantidad, anular: fc.boolean() }),
  fc.record({ t: fc.constant("dolares" as const), cantidad, anular: fc.boolean() }),
  fc.record({
    t: fc.constant("mixta" as const), cantidad,
    fraccion: fc.double({ min: 0.05, max: 0.9, noNaN: true }), anular: fc.boolean(),
  }),
);

const turno = fc.record({
  cotizacion: fc.integer({ min: 500_00, max: 2_500_00 }).map((c) => c / 100),
  inicial: fc.integer({ min: 0, max: 500_000 }).map((c) => c / 100),
  inicialUsd: fc.integer({ min: 0, max: 50_000 }).map((c) => c / 100),
  ops: fc.array(op, { minLength: 0, maxLength: 6 }),
});

const round2 = (n: number) => Math.round(n * 100) / 100;

describe("la caja en pesos y en dólares", () => {
  it("cada cajón coincide con el modelo, para cualquier secuencia de ventas", async () => {
    await fc.assert(
      fc.asyncProperty(turno, async ({ cotizacion, inicial, inicialUsd, ops }) => {
        const colgada = await getOpenSession(db, store);
        if (colgada) {
          await closeCashSession(db, {
            storeId: store, sessionId: colgada.id, userId: "u1", countedCash: 0, countedUsd: 0,
            notes: "limpieza de una corrida anterior",
          });
        }
        await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: cotizacion } as any);
        const caja = await openCashSession(db, {
          storeId: store, userId: "u1", openingCash: inicial, openingUsd: inicialUsd,
        });

        // El modelo, escrito acá sin mirar el dominio.
        let pesos = inicial, dolares = inicialUsd;
        let tuvoDolares = inicialUsd > 0;

        for (const o of ops) {
          const total = round2(PRECIO * o.cantidad);
          const items = [{ variantId, quantity: o.cantidad }];
          let venta;
          let aportePesos = 0, aporteDolares = 0;
          if (o.t === "pesos") {
            venta = await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items });
            aportePesos = total;
          } else if (o.t === "dolares") {
            venta = await createSale(db, {
              storeId: store, sellerId: "u1", paymentMethod: "efectivo_usd", moneda: "USD", items,
            });
            aporteDolares = Math.round((total / cotizacion) * 100) / 100;
          } else {
            const usd = Math.floor((total / cotizacion) * o.fraccion * 100) / 100;
            const efectivo = round2(total - round2(usd * cotizacion));
            if (!(usd > 0) || !(efectivo > 0)) continue;
            venta = await createSale(db, {
              storeId: store, sellerId: "u1", moneda: "USD", items,
              pagos: [{ method: "efectivo_usd", amount: 0, usdAmount: usd }, { method: "efectivo", amount: efectivo }],
            });
            aportePesos = efectivo;
            aporteDolares = usd;
          }
          if (aporteDolares > 0) tuvoDolares = true;

          // Los pagos de toda venta suman su total en pesos, con dólares o sin.
          const pagos = await db.select().from(salePayments).where(eq(salePayments.saleId, venta.id));
          expect(round2(pagos.reduce((a, p) => a + p.amount, 0))).toBe(venta.total);

          if (o.anular) {
            await voidSale(db, { saleId: venta.id, storeId: store, userId: "u1", reason: "prueba" });
          } else {
            pesos = round2(pesos + aportePesos);
            dolares = round2(dolares + aporteDolares);
          }
        }

        const hoja = (await getCashSessionClose(db, store, caja.id))!;
        expect(hoja.efectivoEsperado).toBe(pesos);
        expect(hoja.dolaresEsperados).toBe(dolares);

        const cerrada = await closeCashSession(db, {
          storeId: store, sessionId: caja.id, userId: "u1", countedCash: pesos,
          countedUsd: tuvoDolares ? dolares : undefined,
        });
        expect(cerrada.expectedCash).toBe(pesos);
        expect(cerrada.difference).toBe(0);
        if (tuvoDolares) {
          expect(cerrada.expectedUsd).toBe(dolares);
          expect(cerrada.differenceUsd).toBe(0);
        } else {
          // Una caja que nunca vio dólares cierra exactamente como siempre.
          expect(cerrada.expectedUsd).toBeNull();
          expect(cerrada.countedUsd).toBeNull();
        }
      }),
      { numRuns: 40 },
    );
  });
});

describe("el cierre con dólares", () => {
  async function cajaConUnaVentaEnDolares() {
    const colgada = await getOpenSession(db, store);
    if (colgada) {
      await closeCashSession(db, {
        storeId: store, sessionId: colgada.id, userId: "u1", countedCash: 0, countedUsd: 0, notes: "limpieza",
      });
    }
    await savePricingConfig(db, { storeId: store, userId: "u1", usdRate: 1500 } as any);
    const caja = await openCashSession(db, { storeId: store, userId: "u1", openingCash: 0 });
    const venta = await createSale(db, {
      storeId: store, sellerId: "u1", paymentMethod: "efectivo_usd", moneda: "USD",
      items: [{ variantId, quantity: 1 }],
    });
    return { caja, venta };
  }

  it("exige contar los dólares si la caja los tuvo", async () => {
    const { caja } = await cajaConUnaVentaEnDolares();
    await expect(closeCashSession(db, { storeId: store, sessionId: caja.id, userId: "u1", countedCash: 0 }))
      .rejects.toThrow("FALTA_CONTEO_USD");
  });

  it("una diferencia grande en dólares pide motivo", async () => {
    const { caja } = await cajaConUnaVentaEnDolares();
    await expect(closeCashSession(db, {
      storeId: store, sessionId: caja.id, userId: "u1", countedCash: 0, countedUsd: 0,
    })).rejects.toThrow("DIFERENCIA_SIN_MOTIVO");
  });

  it("los pesos de un pago en dólares no entran al efectivo esperado", async () => {
    const { caja, venta } = await cajaConUnaVentaEnDolares();
    const [p] = await db.select().from(salePayments).where(eq(salePayments.saleId, venta.id));
    const cerrada = await closeCashSession(db, {
      storeId: store, sessionId: caja.id, userId: "u1", countedCash: 0, countedUsd: p.usdAmount!,
    });
    expect(cerrada.expectedCash).toBe(0);
    expect(cerrada.expectedUsd).toBe(p.usdAmount);
    expect(cerrada.differenceUsd).toBe(0);
  });

  it("billetes de dólar en una venta en pesos se rechazan", async () => {
    await cajaConUnaVentaEnDolares();
    await expect(createSale(db, {
      storeId: store, sellerId: "u1", paymentMethod: "efectivo_usd", items: [{ variantId, quantity: 1 }],
    })).rejects.toThrow("PAGO_USD_REQUIERE_DOLARES");
  });

  it("la base rechaza billetes en un medio que no es en dólares", async () => {
    const { venta } = await cajaConUnaVentaEnDolares();
    await expect(
      db.update(salePayments).set({ method: "efectivo" }).where(eq(salePayments.saleId, venta.id)),
    ).rejects.toThrow();
    const [s] = await db.select().from(sales).where(eq(sales.id, venta.id));
    expect(s.paymentMethod).toBe("efectivo_usd");
  });
});
