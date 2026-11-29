import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { aUsd, montosEnUsd, repartirCentavos } from "@/domain/moneda";

/**
 * 🔴 La conversión de los papeles a dólares.
 *
 * Lo que no se puede romper: que un papel en dólares cierre al centavo. Las
 * líneas suman el subtotal, el subtotal menos el descuento da el total, y los
 * medios suman el total. Se prueba como propiedad sobre ventas al azar, no con
 * ejemplos: el caso que rompe un reparto es siempre el que nadie enumeró.
 */

/** Importes con dos decimales, generados desde centavos para no inventar 1e-17. */
const pesos = (max: number) => fc.integer({ min: 0, max }).map((c) => c / 100);
const cotizacion = fc.integer({ min: 1, max: 5_000_00 }).map((c) => c / 100);
const cent = (n: number) => Math.round(n * 100);

/** Una venta coherente: Σ líneas = total + descuento, Σ pagos = total. */
const venta = fc
  .record({
    lineas: fc.array(pesos(5_000_000_00), { minLength: 1, maxLength: 30 }),
    fraccionDescuento: fc.double({ min: 0, max: 1, noNaN: true }),
    cortes: fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { maxLength: 3 }),
  })
  .map(({ lineas, fraccionDescuento, cortes }) => {
    const subtotal = lineas.reduce((a, b) => a + cent(b), 0);
    const descuento = Math.floor(subtotal * fraccionDescuento);
    const total = subtotal - descuento;
    // Medios: el total partido en cortes al azar.
    const puntos = [...new Set(cortes.map((c) => Math.floor(total * c)))].sort((a, b) => a - b);
    const pagos: number[] = [];
    let previo = 0;
    for (const p of [...puntos, total]) {
      if (p > previo) pagos.push(p - previo);
      previo = Math.max(previo, p);
    }
    return {
      lineas,
      bonificaciones: lineas.map(() => 0),
      descuento: descuento / 100,
      total: total / 100,
      pagos: (pagos.length ? pagos : [0]).map((c) => c / 100),
    };
  });

describe("repartirCentavos", () => {
  it("reparte exactamente el total, sin negativos", () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 0, max: 1e9 }), { minLength: 1, maxLength: 40 }),
      fc.integer({ min: 0, max: 1e9 }),
      (partes, total) => {
        const r = repartirCentavos(partes, total);
        expect(r).toHaveLength(partes.length);
        expect(r.reduce((a, b) => a + b, 0)).toBe(total);
        expect(r.every((c) => Number.isInteger(c) && c >= 0)).toBe(true);
      },
    ));
  });

  it("cada parte queda a menos de un centavo de su proporción", () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1, max: 1e7 }), { minLength: 1, maxLength: 40 }),
      fc.integer({ min: 0, max: 1e7 }),
      (partes, total) => {
        const suma = partes.reduce((a, b) => a + b, 0);
        repartirCentavos(partes, total).forEach((c, i) => {
          expect(Math.abs(c - (partes[i] * total) / suma)).toBeLessThan(1);
        });
      },
    ));
  });

  it("es determinista: reimprimir da los mismos números", () => {
    expect(repartirCentavos([100, 100, 100], 100)).toEqual(repartirCentavos([100, 100, 100], 100));
    expect(repartirCentavos([100, 100, 100], 100)).toEqual([34, 33, 33]);
  });

  it("todo en cero reparte en partes iguales", () => {
    expect(repartirCentavos([0, 0], 0)).toEqual([0, 0]);
  });

  it("rechaza entradas sin sentido", () => {
    expect(() => repartirCentavos([1], -1)).toThrow("REPARTO_INVALIDO");
    expect(() => repartirCentavos([1], 0.5)).toThrow("REPARTO_INVALIDO");
    expect(() => repartirCentavos([-1], 1)).toThrow("REPARTO_INVALIDO");
    expect(() => repartirCentavos([], 1)).toThrow("REPARTO_INVALIDO");
  });
});

describe("montosEnUsd", () => {
  it("el papel cierra al centavo: líneas = subtotal, subtotal − descuento = total, pagos = total", () => {
    fc.assert(fc.property(venta, cotizacion, (m, rate) => {
      const usd = montosEnUsd(m, rate);
      const sum = (xs: number[]) => xs.reduce((a, b) => a + cent(b), 0);
      expect(sum(usd.lineas)).toBe(cent(usd.total) + cent(usd.descuento));
      expect(sum(usd.pagos)).toBe(cent(usd.total));
      expect(usd.descuento).toBeGreaterThanOrEqual(0);
    }));
  });

  it("el total en dólares es el total en pesos convertido, redondeado al centavo", () => {
    fc.assert(fc.property(venta, cotizacion, (m, rate) => {
      expect(montosEnUsd(m, rate).total).toBe(aUsd(m.total, rate));
      expect(Math.abs(montosEnUsd(m, rate).total * rate - m.total)).toBeLessThanOrEqual(rate / 200 + 1e-6);
    }));
  });

  it("sin descuento en pesos no aparece descuento en dólares", () => {
    fc.assert(fc.property(venta.map((m) => ({ ...m, descuento: 0, pagos: [m.total] })), cotizacion, (m, rate) => {
      // Sin descuento: líneas = total en pesos.
      const conTotal = { ...m, total: m.lineas.reduce((a, b) => a + cent(b), 0) / 100 };
      conTotal.pagos = [conTotal.total];
      expect(montosEnUsd(conTotal, rate).descuento).toBe(0);
    }));
  });

  it("un ejemplo a mano", () => {
    // $ 15.200 + $ 3.000 con $ 200 de descuento, a $ 1.515.
    const usd = montosEnUsd(
      { lineas: [15200, 3000], bonificaciones: [0, 0], descuento: 200, total: 18000, pagos: [10000, 8000] },
      1515,
    );
    expect(usd.total).toBe(11.88);
    expect(usd.lineas).toEqual([10.03, 1.98]);
    expect(usd.descuento).toBe(0.13);
    expect(usd.pagos).toEqual([6.6, 5.28]);
  });

  it("rechaza una cotización inválida", () => {
    const m = { lineas: [1], bonificaciones: [0], descuento: 0, total: 1, pagos: [1] };
    expect(() => montosEnUsd(m, 0)).toThrow("COTIZACION_INVALIDA");
    expect(() => montosEnUsd(m, Number.NaN)).toThrow("COTIZACION_INVALIDA");
  });
});
