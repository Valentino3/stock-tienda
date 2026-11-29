/**
 * Moneda en la que se le muestra una venta al cliente.
 *
 * La venta es SIEMPRE en pesos por dentro: `sales.total`, `sale_items` y
 * `sale_payments.amount` quedan en ARS, y sobre eso suman el arqueo, los
 * reportes, las comisiones y `check:prod`. Una venta "en dólares" es una venta
 * en pesos que además congela la cotización con la que se le habló al cliente
 * (`sales.usd_rate`), y sus papeles se imprimen convertidos con ella.
 *
 * Puro y sin imports: lo usan el mostrador (navegador), el ticket offline y
 * los papeles del servidor, y tienen que dar exactamente los mismos números.
 */

export const MONEDAS = ["ARS", "USD"] as const;
export type Moneda = (typeof MONEDAS)[number];

export const esMonedaValida = (m: unknown): m is Moneda =>
  typeof m === "string" && (MONEDAS as readonly string[]).includes(m);

export const esCotizacionDeVentaValida = (r: unknown): r is number =>
  typeof r === "number" && Number.isFinite(r) && r > 0;

const centavos = (n: number) => Math.round(n * 100);

/** Pesos a dólares, redondeado al centavo. */
export function aUsd(pesos: number, cotizacion: number): number {
  return centavos(pesos / cotizacion) / 100;
}

/**
 * Reparte `total` (en centavos) entre las partes en proporción a sus pesos,
 * por el método del mayor resto.
 *
 * Post-condición exacta: `Σ resultado === total`. Es lo que hace que en un
 * papel en dólares las líneas sumen el subtotal y los medios sumen el total,
 * sin un centavo de diferencia que alguien reporte como bug. Convertir cada
 * línea por separado y redondear no lo garantiza.
 *
 * Desempate determinista (fracción, después peso descendente, después índice):
 * reimprimir un remito tiene que dar siempre los mismos números.
 */
export function repartirCentavos(pesos: number[], total: number): number[] {
  if (!Number.isInteger(total) || total < 0) throw new Error("REPARTO_INVALIDO");
  if (pesos.some((p) => !Number.isFinite(p) || p < 0)) throw new Error("REPARTO_INVALIDO");
  const suma = pesos.reduce((a, b) => a + b, 0);
  if (pesos.length === 0) {
    if (total !== 0) throw new Error("REPARTO_INVALIDO");
    return [];
  }
  // Sin pesos para ponderar (todo bonificado): en partes iguales. El total
  // también es 0 en el caso real; esto solo evita dividir por cero.
  const pesosEfectivos = suma > 0 ? pesos : pesos.map(() => 1);
  const sumaEfectiva = suma > 0 ? suma : pesos.length;

  const crudos = pesosEfectivos.map((p) => (p * total) / sumaEfectiva);
  const asignados = crudos.map((c) => Math.floor(c));
  let resto = total - asignados.reduce((a, b) => a + b, 0);

  const orden = pesosEfectivos
    .map((peso, i) => ({ i, peso, frac: crudos[i] - asignados[i] }))
    .sort((a, b) => b.frac - a.frac || b.peso - a.peso || a.i - b.i);
  for (let k = 0; resto > 0; k = (k + 1) % orden.length, resto--) {
    asignados[orden[k].i] += 1;
  }
  return asignados;
}

export type MontosDeVenta = {
  /** Neto de cada línea (cantidad × unitario − bonificación), en pesos. */
  lineas: number[];
  /** Bonificación de cada línea, en pesos. Solo informativa en el papel. */
  bonificaciones: number[];
  descuento: number;
  total: number;
  /** Lo cobrado por cada medio, en pesos. */
  pagos: number[];
};

/**
 * Los montos de un papel de venta, en dólares a la cotización congelada.
 *
 * Todo cierra al centavo por construcción:
 * - `total` = pesos / cotización, redondeado. Es lo que el cliente paga.
 * - `subtotal` = (total + descuento) / cotización, redondeado; el descuento en
 *   dólares es la DIFERENCIA, así `subtotal − descuento = total` siempre.
 * - las líneas reparten el subtotal y los medios reparten el total, cada uno
 *   en proporción a sus pesos.
 * Las bonificaciones por línea se convierten sueltas: son una leyenda al pie
 * de la línea, no un sumando del papel.
 */
export function montosEnUsd(m: MontosDeVenta, cotizacion: number): MontosDeVenta {
  if (!esCotizacionDeVentaValida(cotizacion)) throw new Error("COTIZACION_INVALIDA");
  const total = centavos(m.total / cotizacion);
  const subtotal = Math.max(total, centavos((m.total + m.descuento) / cotizacion));
  return {
    lineas: repartirCentavos(m.lineas, subtotal).map((c) => c / 100),
    bonificaciones: m.bonificaciones.map((b) => aUsd(b, cotizacion)),
    descuento: (subtotal - total) / 100,
    total: total / 100,
    pagos: repartirCentavos(m.pagos, total).map((c) => c / 100),
  };
}
