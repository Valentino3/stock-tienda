/**
 * Los pagos de una venta.
 *
 * Una venta puede cobrarse con varios medios a la vez —$5000 en efectivo y
 * $3000 con tarjeta, o dejando una parte fiada— y esas partes viven en
 * `sale_payments`, que es la ÚNICA fuente de verdad de la plata por medio.
 * `sales.payment_method` sigue existiendo como medio predominante, para
 * mostrar y para que todo lo que ya lo leía siga funcionando; no se usa para
 * sumar plata.
 *
 * Este módulo es puro y no importa drizzle a propósito: el punto de venta es
 * un client component y necesita las mismas reglas que el servidor sin
 * arrastrarse la base al bundle.
 */

export type PaymentMethod = "efectivo" | "transferencia" | "tarjeta" | "cuenta" | "efectivo_usd";

/**
 * `amount` es SIEMPRE en pesos: es lo que suma el arqueo y todo lo demás.
 * `usdAmount` solo para `efectivo_usd`: los billetes de dólar que se
 * recibieron. En ese medio `amount` lo calcula el servidor a la cotización de
 * la venta (ver `resolverPagosEnDolares`); lo que mande el navegador se ignora.
 */
export type Pago = { method: PaymentMethod; amount: number; usdAmount?: number | null };

export const PAYMENT_METHODS: readonly { value: PaymentMethod; label: string }[] = [
  { value: "efectivo", label: "Efectivo" },
  { value: "transferencia", label: "Transferencia" },
  { value: "tarjeta", label: "Tarjeta" },
  { value: "cuenta", label: "Cuenta" },
  { value: "efectivo_usd", label: "Dólares" },
];

export const METODO_LABEL: Record<PaymentMethod, string> = {
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  tarjeta: "Tarjeta",
  cuenta: "Cuenta",
  efectivo_usd: "Efectivo US$",
};

export const esMetodoValido = (x: unknown): x is PaymentMethod =>
  typeof x === "string" && x in METODO_LABEL;

/**
 * Desempate del medio predominante cuando dos pagos empatan en monto.
 *
 * Fijo y no "el primero que vino": el predominante se guarda en una columna y
 * tiene que ser el mismo si la misma venta se arma dos veces.
 */
const PRIORIDAD: readonly PaymentMethod[] = ["efectivo", "efectivo_usd", "tarjeta", "transferencia", "cuenta"];

const round2 = (n: number) => Math.round(n * 100) / 100;

const positivo = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/**
 * La forma de un pago que manda el navegador. En pesos se valida el monto; en
 * dólares, los billetes (el monto en pesos lo pone el servidor).
 */
export function pagoValido(p: unknown): p is Pago {
  if (!p || typeof p !== "object") return false;
  const { method, amount, usdAmount } = p as Pago;
  if (!esMetodoValido(method)) return false;
  return method === "efectivo_usd" ? positivo(usdAmount) : positivo(amount);
}

/**
 * Consolida los pagos: suma los que repiten medio y descarta los que quedan en
 * cero.
 *
 * Dos líneas de tarjeta son indistinguibles entre sí (el enum no guarda cupón
 * ni últimos cuatro dígitos), así que sumarlas no pierde información y deja un
 * pago por medio — que es lo que hace que `porMedio` signifique algo y que el
 * índice único de la tabla pueda ser el backstop.
 */
export function normalizarPagos(pagos: Pago[]): Pago[] {
  const porMedio = new Map<PaymentMethod, { amount: number; usd: number }>();
  for (const p of pagos) {
    const acc = porMedio.get(p.method) ?? { amount: 0, usd: 0 };
    porMedio.set(p.method, {
      amount: round2(acc.amount + (p.amount ?? 0)),
      usd: round2(acc.usd + (p.usdAmount ?? 0)),
    });
  }
  return [...porMedio.entries()]
    // En dólares el monto en pesos puede llegar en 0 (lo calcula el servidor):
    // lo que dice si el pago existe son los billetes.
    .filter(([method, v]) => (method === "efectivo_usd" ? v.usd !== 0 : v.amount !== 0))
    .map(([method, v]) => (method === "efectivo_usd"
      ? { method, amount: v.amount, usdAmount: v.usd }
      : { method, amount: v.amount }))
    .sort((a, b) => PRIORIDAD.indexOf(a.method) - PRIORIDAD.indexOf(b.method));
}

/** Pesos que valen unos billetes de dólar a una cotización, al centavo. */
export function pesosDeDolares(usd: number, cotizacion: number): number {
  return round2(usd * cotizacion);
}

/**
 * Cuánto puede diferir el equivalente en pesos de un pago en dólares de lo
 * que falta cubrir, solo por redondear al centavo de dólar: medio centavo de
 * dólar en pesos, más un centavo de peso por el redondeo propio.
 */
export function toleranciaConversion(cotizacion: number): number {
  return round2(cotizacion / 200 + 0.01);
}

/**
 * Pone el monto en pesos de los pagos en billetes de dólar.
 *
 * - Un solo medio `efectivo_usd` por el total: los billetes son el total
 *   convertido (`aUsd`) y los pesos, el total exacto.
 * - Pago dividido: los billetes los dice el cajero, y su parte en pesos es lo
 *   que falta después de los otros medios, siempre que difiera de
 *   `billetes × cotización` solo por el redondeo al centavo de dólar. Sin
 *   ese ajuste, una venta cobrada exacta en dólares no cerraría nunca: el
 *   total en dólares ya viene redondeado.
 *
 * Post-condición: `Σ amount === total` o tira PAYMENT_TOTAL_MISMATCH.
 */
export function resolverPagosEnDolares(pagos: Pago[], total: number, cotizacion: number | null): Pago[] {
  const enDolares = pagos.filter((p) => p.method === "efectivo_usd");
  if (enDolares.length === 0) return pagos;
  if (cotizacion == null || !positivo(cotizacion)) throw new Error("PAGO_USD_SIN_COTIZACION");
  if (enDolares.length > 1) throw new Error("PAYMENT_INPUT_INVALID");

  if (pagos.length === 1) {
    const usd = enDolares[0].usdAmount;
    const usdTotal = Math.round((total / cotizacion) * 100) / 100;
    // Un solo medio: sin billetes informados, son el total. Informados, tienen
    // que ser el total: más es vuelto (que no se registra acá), menos es deuda.
    if (usd != null && Math.abs(pesosDeDolares(usd, cotizacion) - total) > toleranciaConversion(cotizacion)) {
      throw Object.assign(new Error("PAYMENT_TOTAL_MISMATCH"), { total });
    }
    return [{ method: "efectivo_usd", amount: total, usdAmount: usd ?? usdTotal }];
  }

  const usd = enDolares[0].usdAmount;
  if (!positivo(usd)) throw new Error("INVALID_PAYMENT_AMOUNT");
  const otros = round2(pagos.filter((p) => p.method !== "efectivo_usd").reduce((a, p) => a + p.amount, 0));
  const falta = round2(total - otros);
  if (falta <= 0 || Math.abs(pesosDeDolares(usd, cotizacion) - falta) > toleranciaConversion(cotizacion)) {
    throw Object.assign(new Error("PAYMENT_TOTAL_MISMATCH"), { total });
  }
  return pagos.map((p) => (p.method === "efectivo_usd" ? { method: p.method, amount: falta, usdAmount: usd } : p));
}

export function sumaPagos(pagos: Pago[]): number {
  return round2(pagos.reduce((acc, p) => acc + p.amount, 0));
}

/** El medio de mayor monto. Es lo que se guarda en `sales.payment_method`. */
export function medioPrincipal(pagos: Pago[]): PaymentMethod {
  if (pagos.length === 0) throw new Error("PAYMENTS_EMPTY");
  return [...pagos].sort(
    (a, b) => b.amount - a.amount || PRIORIDAD.indexOf(a.method) - PRIORIDAD.indexOf(b.method),
  )[0].method;
}

/** Cuánto de la venta quedó fiado. 0 si no hay parte a cuenta. */
export function montoACuenta(pagos: Pago[]): number {
  return round2(pagos.filter((p) => p.method === "cuenta").reduce((a, p) => a + p.amount, 0));
}

/** "Efectivo + Tarjeta", para las pantallas que hoy muestran un solo medio. */
export function etiquetaPagos(pagos: Pago[]): string {
  return pagos.map((p) => METODO_LABEL[p.method]).join(" + ");
}
