import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  normalizarPagos, pagoValido, pesosDeDolares, resolverPagosEnDolares, sumaPagos, toleranciaConversion,
} from "@/domain/pagos";

/**
 * Billetes de dólar como medio de pago. `amount` es siempre en pesos (sobre eso
 * suma el arqueo); los billetes van en `usdAmount` y su equivalente en pesos lo
 * pone `resolverPagosEnDolares` a la cotización de la venta.
 */

const cent = (n: number) => Math.round(n * 100);
const cotizacion = fc.integer({ min: 100, max: 3_000_00 }).map((c) => c / 100);
const total = fc.integer({ min: 1, max: 50_000_000 }).map((c) => c / 100);

describe("resolverPagosEnDolares", () => {
  it("sin dólares no toca nada", () => {
    const pagos = [{ method: "efectivo" as const, amount: 100 }];
    expect(resolverPagosEnDolares(pagos, 100, null)).toBe(pagos);
  });

  it("un solo medio en dólares: los pesos son el total exacto y los billetes, el total convertido", () => {
    fc.assert(fc.property(total, cotizacion, (t, r) => {
      const [p] = resolverPagosEnDolares([{ method: "efectivo_usd", amount: t }], t, r);
      expect(p.amount).toBe(t);
      expect(p.usdAmount).toBe(cent(t / r) / 100);
    }));
  });

  it("pago dividido: Σ pesos = total, y los pesos de los dólares quedan a menos de la tolerancia de billetes × cotización", () => {
    fc.assert(fc.property(
      total.filter((t) => t >= 10), cotizacion, fc.double({ min: 0.05, max: 0.9, noNaN: true }),
      (t, r, fraccion) => {
        // El cajero recibe unos billetes y cobra el resto en efectivo.
        const usd = Math.floor((t / r) * fraccion * 100) / 100;
        fc.pre(usd > 0);
        const efectivo = Math.round((t - pesosDeDolares(usd, r)) * 100) / 100;
        fc.pre(efectivo > 0);
        const pagos = resolverPagosEnDolares(
          [{ method: "efectivo_usd", amount: 0, usdAmount: usd }, { method: "efectivo", amount: efectivo }],
          t, r,
        );
        expect(cent(sumaPagos(pagos))).toBe(cent(t));
        const enDolares = pagos.find((p) => p.method === "efectivo_usd")!;
        expect(enDolares.usdAmount).toBe(usd);
        expect(Math.abs(enDolares.amount - pesosDeDolares(usd, r))).toBeLessThanOrEqual(toleranciaConversion(r));
      },
    ));
  });

  it("todo en billetes por el pago dividido cierra igual (el total en dólares viene redondeado)", () => {
    fc.assert(fc.property(total.filter((t) => t >= 10), cotizacion, (t, r) => {
      const usd = cent(t / r) / 100;
      fc.pre(usd > 0);
      // Billetes por todo menos un peso en efectivo: el redondeo no puede
      // hacer que el cajero tenga que "ajustar" a mano.
      const efectivo = 1;
      const usdParcial = cent((t - efectivo) / r) / 100;
      fc.pre(usdParcial > 0);
      const pagos = resolverPagosEnDolares(
        [{ method: "efectivo_usd", amount: 0, usdAmount: usdParcial }, { method: "efectivo", amount: efectivo }],
        t, r,
      );
      expect(cent(sumaPagos(pagos))).toBe(cent(t));
    }));
  });

  it("rechaza billetes que no cubren lo que falta (más allá del redondeo)", () => {
    expect(() => resolverPagosEnDolares(
      [{ method: "efectivo_usd", amount: 0, usdAmount: 5 }, { method: "efectivo", amount: 1000 }],
      10_000, 1500,
    )).toThrow("PAYMENT_TOTAL_MISMATCH");
  });

  it("un solo medio con billetes de más es vuelto, y no se registra acá", () => {
    expect(() => resolverPagosEnDolares([{ method: "efectivo_usd", amount: 0, usdAmount: 20 }], 15_000, 1500))
      .toThrow("PAYMENT_TOTAL_MISMATCH");
  });

  it("sin cotización no hay forma de pasar los billetes a pesos", () => {
    expect(() => resolverPagosEnDolares([{ method: "efectivo_usd", amount: 0, usdAmount: 10 }], 15_000, null))
      .toThrow("PAGO_USD_SIN_COTIZACION");
  });
});

describe("pagoValido y normalizarPagos con dólares", () => {
  it("en dólares se validan los billetes, no los pesos", () => {
    expect(pagoValido({ method: "efectivo_usd", amount: 0, usdAmount: 10 })).toBe(true);
    expect(pagoValido({ method: "efectivo_usd", amount: 100 })).toBe(false);
    expect(pagoValido({ method: "efectivo", amount: 0, usdAmount: 10 })).toBe(false);
    expect(pagoValido({ method: "bitcoin", amount: 10 })).toBe(false);
  });

  it("consolida billetes repetidos y no descarta un pago en dólares con pesos en cero", () => {
    expect(normalizarPagos([
      { method: "efectivo_usd", amount: 0, usdAmount: 10 },
      { method: "efectivo", amount: 500 },
      { method: "efectivo_usd", amount: 0, usdAmount: 5 },
    ])).toEqual([
      { method: "efectivo", amount: 500 },
      { method: "efectivo_usd", amount: 0, usdAmount: 15 },
    ]);
  });
});
