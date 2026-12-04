import { describe, it, expect, beforeEach } from "vitest";
import fc from "fast-check";
import { and, eq } from "drizzle-orm";
import { createTestDb, seedTestUser, seedTestStore } from "./helpers/db";
import {
  notifications, products, productVariants, stockMovements, stockSyncPendiente, storeIntegrations,
} from "@/db/schema";
import { openCashSession } from "@/domain/cash";
import { createSale, voidSale } from "@/domain/sales";
import { replaySale } from "@/domain/sales-replay";
import { executeImport, validateImportRows } from "@/domain/import";
import { applyStockMovement } from "@/domain/stock";
import {
  aplicarVentaExterna, empujarPendientes, esperaReintento, revertirVentaExterna, vincularVariante,
  type AdaptadorStock, type PublicacionExterna,
} from "@/domain/sync-stock";

/**
 * 🔴 Sincronización de stock con otras plataformas.
 *
 * Lo que no se puede romper:
 * - Ningún camino que mueve stock acá se olvida de avisarle a la plataforma
 *   (si no, la plataforma vende lo que no hay).
 * - Una venta de la plataforma se descuenta UNA vez, aunque la notificación
 *   llegue repetida.
 * - Después de empujar, la plataforma tiene exactamente el stock de acá
 *   (menos el colchón, nunca negativo).
 */

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: number;
let vId: number;
let sessionId: number;

beforeEach(async () => {
  db = await createTestDb();
  store = await seedTestStore(db);
  await seedTestUser(db, "u1", "owner", store);
  const [p] = await db.insert(products).values({ storeId: store, name: "Mazo", basePrice: 1000 }).returning();
  const [v] = await db.insert(productVariants)
    .values({ storeId: store, productId: p.id, name: "", sku: "MAZO-1", stock: 10 }).returning();
  vId = v.id;
  sessionId = (await openCashSession(db, { storeId: store, userId: "u1", openingCash: 0 })).id;
});

async function conectar(opts: { activa?: boolean; colchon?: number } = {}) {
  await db.insert(storeIntegrations).values({
    storeId: store, provider: "tiendanube", externalStoreId: `tn-${store}`,
    activa: opts.activa ?? true, colchon: opts.colchon ?? 0,
  });
}

const pendientes = () => db.select().from(stockSyncPendiente).where(eq(stockSyncPendiente.storeId, store));

/** Una plataforma de mentira: guarda el último stock que se le puso a cada publicación. */
function plataformaFalsa(opts: { fallar?: boolean; alPoner?: () => Promise<void> } = {}) {
  const stock = new Map<string, number>();
  const llamadas: { clave: string; cantidad: number }[] = [];
  const adaptador: AdaptadorStock = {
    provider: "tiendanube",
    async ponerStock(p: PublicacionExterna, cantidad: number) {
      await opts.alPoner?.();
      if (opts.fallar) throw new Error("tienda nube caída");
      const clave = `${p.externalProductId}/${p.externalVariantId ?? ""}`;
      llamadas.push({ clave, cantidad });
      stock.set(clave, cantidad);
    },
  };
  return { adaptador, stock, llamadas };
}

describe("todo movimiento de stock deja el pendiente", () => {
  it("una tienda sin integración no escribe nada", async () => {
    await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
    expect(await pendientes()).toEqual([]);
  });

  it("una variante sin publicación vinculada no escribe nada", async () => {
    await conectar();
    await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
    expect(await pendientes()).toEqual([]);
  });

  it("una integración pausada no escribe nada", async () => {
    await conectar({ activa: false });
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
    expect(await pendientes()).toEqual([]);
  });

  describe("con la variante vinculada", () => {
    beforeEach(async () => {
      await conectar();
      await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
      await db.delete(stockSyncPendiente);
    });

    const unPendiente = async () => {
      const ps = await pendientes();
      expect(ps).toHaveLength(1);
      expect(ps[0].variantId).toBe(vId);
      return ps[0];
    };

    it("venta del mostrador", async () => {
      await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
      await unPendiente();
    });

    it("anulación de una venta", async () => {
      const s = await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
      await db.delete(stockSyncPendiente);
      await voidSale(db, { saleId: s.id, storeId: store, userId: "u1", reason: "prueba" });
      await unPendiente();
    });

    it("reposición o ajuste a mano", async () => {
      await applyStockMovement(db, { variantId: vId, storeId: store, type: "reposicion", quantity: 5, userId: "u1" });
      await unPendiente();
    });

    it("venta offline sincronizada", async () => {
      await replaySale(db, {
        storeId: store, sellerId: "u1",
        venta: {
          uid: crypto.randomUUID(), capturadoEn: new Date().toISOString(), cashSessionId: sessionId,
          paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1, unitPrice: 1000 }],
        },
      });
      await unPendiente();
    });

    it("importación de planilla que cambia el stock", async () => {
      const filas = await validateImportRows(db, store, [
        { rowNumber: 2, product: "Mazo", variant: "", sku: "MAZO-1", price: null, stock: 3 },
      ]);
      await executeImport(db, store, filas, "u1");
      await unPendiente();
      const [v] = await db.select().from(productVariants).where(eq(productVariants.id, vId));
      expect(v.stock).toBe(3);
    });

    it("diez ventas seguidas son un solo pendiente, con una versión nueva en cada una", async () => {
      const versiones: number[] = [];
      for (let i = 0; i < 3; i++) {
        await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
        versiones.push((await unPendiente()).version);
      }
      expect(versiones[1]).toBeGreaterThan(versiones[0]);
      expect(versiones[2]).toBeGreaterThan(versiones[1]);
    });

    it("una fila borrada y vuelta a crear no repite la versión de la anterior", async () => {
      await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
      const vieja = (await unPendiente()).version;
      await db.delete(stockSyncPendiente);
      await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
      expect((await unPendiente()).version).not.toBe(vieja);
    });

    it("una venta que falla no deja pendiente", async () => {
      await expect(createSale(db, {
        storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 999 }],
      })).rejects.toThrow("INSUFFICIENT_STOCK");
      expect(await pendientes()).toEqual([]);
    });

    it("una variante con dos publicaciones es un solo pendiente", async () => {
      await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P2", externalVariantId: null });
      await db.delete(stockSyncPendiente);
      await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
      await unPendiente();
    });
  });
});

describe("ventas de la plataforma", () => {
  beforeEach(async () => {
    await conectar();
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
  });

  const venta = (orden = "1001", cantidad = 2) => aplicarVentaExterna(db, {
    storeId: store, provider: "tiendanube", externalOrderId: orden,
    lineas: [{ externalProductId: "P1", externalVariantId: "V1", cantidad }],
  });
  const stockActual = async () =>
    (await db.select().from(productVariants).where(eq(productVariants.id, vId)))[0].stock;

  it("descuenta, deja el libro sin usuario y con la orden, y deja el pendiente", async () => {
    const r = await venta();
    expect(r.estado).toBe("aplicada");
    expect(await stockActual()).toBe(8);
    const [m] = await db.select().from(stockMovements).where(eq(stockMovements.type, "venta_externa"));
    expect(m).toMatchObject({ quantity: -2, userId: null, externalRef: "tiendanube:1001" });
    expect(await pendientes()).toHaveLength(1);
  });

  it("la misma orden dos veces descuenta una sola", async () => {
    await venta();
    expect((await venta()).estado).toBe("duplicada");
    expect(await stockActual()).toBe(8);
  });

  it("dos notificaciones a la vez descuentan una sola", async () => {
    const rs = await Promise.allSettled([venta(), venta()]);
    expect(await stockActual()).toBe(8);
    expect(rs.some((r) => r.status === "fulfilled" && r.value.estado === "aplicada")).toBe(true);
  });

  it("una publicación sin vincular se resuelve por SKU", async () => {
    await aplicarVentaExterna(db, {
      storeId: store, provider: "tiendanube", externalOrderId: "1002",
      lineas: [{ externalProductId: "OTRA", externalVariantId: null, sku: "MAZO-1", cantidad: 1 }],
    });
    expect(await stockActual()).toBe(9);
  });

  it("lo que no se puede resolver no frena la orden y deja un aviso", async () => {
    const r = await aplicarVentaExterna(db, {
      storeId: store, provider: "tiendanube", externalOrderId: "1003",
      lineas: [
        { externalProductId: "P1", externalVariantId: "V1", cantidad: 1 },
        { externalProductId: "X", externalVariantId: null, sku: "NO-EXISTE", cantidad: 1, titulo: "Carpeta" },
      ],
    });
    expect(r.estado === "aplicada" && r.sinVincular).toHaveLength(1);
    expect(await stockActual()).toBe(9);
    const avisos = await db.select().from(notifications).where(eq(notifications.type, "sync_externa"));
    expect(avisos).toHaveLength(1);
    expect(avisos[0].createdBy).toBeNull();
    expect(avisos[0].message).toContain("Carpeta");
  });

  it("vender más de lo que hay acá deja negativo y avisa", async () => {
    await venta("1004", 15);
    expect(await stockActual()).toBe(-5);
    expect(await db.select().from(notifications).where(eq(notifications.type, "stock_negativo"))).toHaveLength(1);
  });

  it("con el stock en negativo, reponer igual entra (lo encontró la propiedad de abajo)", async () => {
    await venta("1007", 12);
    expect(await stockActual()).toBe(-2);
    await applyStockMovement(db, { variantId: vId, storeId: store, type: "reposicion", quantity: 1, userId: "u1" });
    expect(await stockActual()).toBe(-1);
    // Restar sigue frenado por la guarda.
    await expect(applyStockMovement(db, { variantId: vId, storeId: store, type: "ajuste", quantity: -1, userId: "u1" }))
      .rejects.toThrow("INSUFFICIENT_STOCK");
  });

  it("la cancelación devuelve exactamente lo descontado, una sola vez", async () => {
    await venta("1005", 3);
    const r = await revertirVentaExterna(db, { storeId: store, provider: "tiendanube", externalOrderId: "1005" });
    expect(r).toEqual({ estado: "revertida", devueltas: 3 });
    expect(await stockActual()).toBe(10);
    expect(await revertirVentaExterna(db, { storeId: store, provider: "tiendanube", externalOrderId: "1005" }))
      .toEqual({ estado: "sin_cambios" });
    expect(await stockActual()).toBe(10);
    // La orden cancelada no se vuelve a aplicar si la notificación se repite.
    expect((await venta("1005", 3)).estado).toBe("duplicada");
    expect(await stockActual()).toBe(10);
  });

  it("cancelar una orden que nunca llegó no hace nada", async () => {
    expect(await revertirVentaExterna(db, { storeId: store, provider: "tiendanube", externalOrderId: "9999" }))
      .toEqual({ estado: "sin_cambios" });
  });

  it("rechaza cantidades inválidas y órdenes sin id", async () => {
    await expect(venta("1006", 0)).rejects.toThrow("INVALID_QUANTITY");
    await expect(venta("  ", 1)).rejects.toThrow("ORDEN_SIN_ID");
  });
});

describe("empujarPendientes", () => {
  it("empuja el stock absoluto menos el colchón y borra el pendiente", async () => {
    await conectar({ colchon: 2 });
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    const tn = plataformaFalsa();
    const r = await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    expect(r).toEqual({ empujadas: 1, fallidas: 0, descartadas: 0 });
    expect(tn.stock.get("P1/V1")).toBe(8);
    expect(await pendientes()).toEqual([]);
  });

  it("nunca publica negativo, y publica 0 si la variante está desactivada", async () => {
    await conectar({ colchon: 3 });
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    await db.update(productVariants).set({ stock: 1 }).where(eq(productVariants.id, vId));
    const tn = plataformaFalsa();
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    expect(tn.stock.get("P1/V1")).toBe(0);

    await db.update(productVariants).set({ stock: 50, active: false }).where(eq(productVariants.id, vId));
    await applyStockMovement(db, { variantId: vId, storeId: store, type: "ajuste", quantity: 1, userId: "u1" });
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    expect(tn.stock.get("P1/V1")).toBe(0);
  });

  it("todas las publicaciones de la variante reciben el mismo stock", async () => {
    await conectar();
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P2", externalVariantId: null });
    const tn = plataformaFalsa();
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    expect(tn.stock.get("P1/V1")).toBe(10);
    expect(tn.stock.get("P2/")).toBe(10);
  });

  it("si la plataforma falla, el pendiente queda con su error y espera antes de reintentar", async () => {
    await conectar();
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    const ahora = new Date("2026-11-29T12:00:00Z");
    const r = await empujarPendientes(db, { storeId: store, adaptador: plataformaFalsa({ fallar: true }).adaptador, ahora });
    expect(r.fallidas).toBe(1);
    const [p] = await pendientes();
    expect(p.intentos).toBe(1);
    expect(p.ultimoError).toContain("caída");
    expect(p.proximoIntento!.getTime()).toBe(ahora.getTime() + esperaReintento(1));

    // Antes de la espera no se reintenta; después sí.
    const tn = plataformaFalsa();
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador, ahora: new Date(ahora.getTime() + 1000) });
    expect(tn.llamadas).toHaveLength(0);
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador, ahora: new Date(ahora.getTime() + esperaReintento(1)) });
    expect(tn.stock.get("P1/V1")).toBe(10);
    expect(await pendientes()).toEqual([]);
    const [integ] = await db.select().from(storeIntegrations).where(eq(storeIntegrations.storeId, store));
    expect(integ.ultimoError).toBeNull();
  });

  it("una venta que entra durante el empuje no se pierde", async () => {
    await conectar();
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    let vendida = false;
    const tn = plataformaFalsa({
      alPoner: async () => {
        if (vendida) return;
        vendida = true;
        // Mientras la plataforma responde, el mostrador vende.
        await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
      },
    });
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    // Se empujó el 10 de antes, pero el pendiente de la venta sobrevivió...
    expect(tn.stock.get("P1/V1")).toBe(10);
    expect(await pendientes()).toHaveLength(1);
    // ...y la próxima pasada corrige.
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    expect(tn.stock.get("P1/V1")).toBe(9);
    expect(await pendientes()).toEqual([]);
  });

  it("si otra pasada publicó un número más nuevo mientras esta esperaba, esta no deja el viejo", async () => {
    await conectar();
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    let cruce = false;
    const tn = plataformaFalsa({
      alPoner: async () => {
        if (cruce) return;
        cruce = true;
        // Mientras esta pasada espera a la plataforma, se vende una y otra
        // pasada ya empujó el 9 y borró su pendiente.
        await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: 1 }] });
        await db.delete(stockSyncPendiente);
      },
    });
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    // Esta pasada publicó el 10 de antes, encima del 9...
    expect(tn.stock.get("P1/V1")).toBe(10);
    // ...pero se dio cuenta y dejó el pendiente para corregirlo.
    expect(await pendientes()).toHaveLength(1);
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    expect(tn.stock.get("P1/V1")).toBe(9);
    expect(await pendientes()).toEqual([]);
  });

  it("no empuja si la integración está pausada", async () => {
    await conectar();
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });
    await db.update(storeIntegrations).set({ activa: false });
    const tn = plataformaFalsa();
    await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
    expect(tn.llamadas).toHaveLength(0);
  });
});

describe("propiedad: después de empujar, la plataforma tiene el stock de acá", () => {
  type Op =
    | { t: "venta"; cantidad: number }
    | { t: "reposicion"; cantidad: number }
    | { t: "externa"; orden: number; cantidad: number }
    | { t: "cancelar"; orden: number }
    | { t: "empujar" };

  const op: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ t: fc.constant("venta" as const), cantidad: fc.integer({ min: 1, max: 3 }) }),
    fc.record({ t: fc.constant("reposicion" as const), cantidad: fc.integer({ min: 1, max: 5 }) }),
    // Pocas órdenes posibles: así se repiten notificaciones y cancelaciones.
    fc.record({ t: fc.constant("externa" as const), orden: fc.integer({ min: 1, max: 4 }), cantidad: fc.integer({ min: 1, max: 3 }) }),
    fc.record({ t: fc.constant("cancelar" as const), orden: fc.integer({ min: 1, max: 4 }) }),
    fc.record({ t: fc.constant("empujar" as const) }),
  );

  it("para cualquier secuencia de ventas de acá y de allá, notificaciones repetidas y cancelaciones", async () => {
    await conectar({ colchon: 1 });
    await vincularVariante(db, { storeId: store, provider: "tiendanube", variantId: vId, externalProductId: "P1", externalVariantId: "V1" });

    await fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 10 }), fc.integer({ min: 0, max: 20 }), async (ops, inicial) => {
      // Estado limpio por corrida, sobre la misma base.
      await db.update(productVariants).set({ stock: inicial }).where(eq(productVariants.id, vId));
      const corrida = crypto.randomUUID().slice(0, 8);
      const tn = plataformaFalsa();

      // El modelo: el stock de acá, escrito sin mirar el dominio.
      let modelo = inicial;
      const ordenes = new Map<number, { cantidad: number; estado: "aplicada" | "cancelada" }>();

      for (const o of ops) {
        if (o.t === "venta") {
          if (modelo < o.cantidad) continue; // el mostrador no sobrevende
          await createSale(db, { storeId: store, sellerId: "u1", paymentMethod: "efectivo", items: [{ variantId: vId, quantity: o.cantidad }] });
          modelo -= o.cantidad;
        } else if (o.t === "reposicion") {
          await applyStockMovement(db, { variantId: vId, storeId: store, type: "reposicion", quantity: o.cantidad, userId: "u1" });
          modelo += o.cantidad;
        } else if (o.t === "externa") {
          await aplicarVentaExterna(db, {
            storeId: store, provider: "tiendanube", externalOrderId: `${corrida}-${o.orden}`,
            lineas: [{ externalProductId: "P1", externalVariantId: "V1", cantidad: o.cantidad }],
          });
          if (!ordenes.has(o.orden)) {
            ordenes.set(o.orden, { cantidad: o.cantidad, estado: "aplicada" });
            modelo -= o.cantidad;
          }
        } else if (o.t === "cancelar") {
          await revertirVentaExterna(db, { storeId: store, provider: "tiendanube", externalOrderId: `${corrida}-${o.orden}` });
          const ord = ordenes.get(o.orden);
          if (ord?.estado === "aplicada") {
            ord.estado = "cancelada";
            modelo += ord.cantidad;
          }
        } else {
          await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
        }
      }

      const [v] = await db.select().from(productVariants).where(eq(productVariants.id, vId));
      expect(v.stock).toBe(modelo);

      // Una pasada final y la plataforma tiene exactamente lo de acá.
      // (Un toque en 0 para que siempre haya algo que empujar; con
      // permitirNegativo porque una venta de allá puede haberlo dejado bajo 0.)
      await applyStockMovement(db, {
        variantId: vId, storeId: store, type: "ajuste", quantity: 0, userId: "u1", permitirNegativo: true,
      });
      await empujarPendientes(db, { storeId: store, adaptador: tn.adaptador });
      expect(tn.stock.get("P1/V1")).toBe(Math.max(0, modelo - 1));
      expect(await db.select().from(stockSyncPendiente).where(and(
        eq(stockSyncPendiente.storeId, store), eq(stockSyncPendiente.variantId, vId),
      ))).toEqual([]);
    }), { numRuns: 60 });
  });
});
