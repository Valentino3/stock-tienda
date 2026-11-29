import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  cashMovements, cashSessions, clientAccountMovements, clients, products, productVariants,
  sales, saleItems, salePayments, storeFiscalConfig, stores, user,
} from "@/db/schema";
import { efectivoDeCuentaEnCaja } from "./cash";

/**
 * El cierre de caja como documento: el arqueo más el remito de cada venta del
 * turno.
 *
 * Lectura pura y sin UI, para poder testear los números contra lo que guardó
 * `closeCashSession` sin levantar un navegador. La página imprimible y la ruta
 * del `.xlsx` son consumidores finos de esto.
 *
 * ⚠️ El documento DECLARA sus inconsistencias en vez de esconderlas. Son dos y
 * las dos son inevitables; lo que no es aceptable es que sean silenciosas:
 *
 *   1. Las ventas anuladas están en la lista pero fuera del total del paquete.
 *      `closeCashSession` suma solo `voided = false`, así que si el paquete no
 *      las trajera, su total no cuadraría contra el arqueo y alguien perdería
 *      una hora buscando la diferencia.
 *
 *   2. Una venta offline puede sincronizarse contra una caja YA CERRADA —
 *      `replaySale` lo permite a propósito, porque rechazarla perdería una
 *      venta ya cobrada. Un cierre reimpreso una semana después puede entonces
 *      contener ventas que el `expectedCash` guardado no contempla.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

export type LineaRemito = {
  variantId: number;
  /** Codigo del item en el remito. Si la variante no tiene, se usa su id. */
  sku: string | null;
  productName: string;
  variantName: string | null;
  quantity: number;
  unitPrice: number;
  discountAmount: number;
  priceList: "venta" | "efectivo" | "mayorista";
  neto: number;
};

export type Remito = {
  saleId: number;
  /**
   * Numero dentro de la serie de la tienda. `null` para las ventas anteriores
   * a la feature, que nunca tuvieron remito: el papel sale igual, referenciando
   * la venta, en vez de inventar un numero que nadie entrego.
   */
  numero: number | null;
  clientDoc: string | null;
  createdAt: Date;
  sellerName: string;
  /** El medio PREDOMINANTE. Para la plata por medio estan `pagos`. */
  paymentMethod: string;
  /**
   * Los medios con los que se cobro. Una sola entrada en el caso comun.
   * `usdAmount`: los billetes de dólar de un pago `efectivo_usd`.
   */
  pagos: { method: string; amount: number; usdAmount?: number | null }[];
  clientName: string | null;
  voided: boolean;
  voidedReason: string | null;
  discountAmount: number;
  total: number;
  /**
   * Moneda del papel y la cotización congelada al cobrar. Los importes de
   * arriba siguen en pesos (son los de la caja); la conversión la hace el
   * papel con `montosEnUsd`, que es lo que garantiza que cierre al centavo.
   */
  moneda: "ARS" | "USD";
  usdRate: number | null;
  /** Sincronizada después de que la caja se cerró. Ver el aviso de arriba. */
  posteriorAlCierre: boolean;
  lineas: LineaRemito[];
};

export type CierreDeCaja = {
  session: typeof cashSessions.$inferSelect;
  abiertaPor: string | null;
  cerradaPor: string | null;
  /** Totales por medio de pago, solo de las NO anuladas. */
  porMedio: { method: string; count: number; total: number }[];
  movimientos: { kind: string; amount: number; description: string; createdAt: Date }[];
  totalSalidas: number;
  /** Cobros de fiado y cargas de credito que entraron en efectivo a esta caja. */
  cobrosCuenta: { clientName: string; type: string; method: string | null; amount: number; createdAt: Date }[];
  efectivoCuenta: number;
  remitos: Remito[];
  /** Cuántas ventas del paquete están anuladas, y por cuánto. */
  anuladas: { count: number; total: number };
  /** Ventas que entraron después del cierre. Vacío es lo normal. */
  tardias: { count: number; total: number };
  /**
   * `openingCash + efectivo + cobros de cuenta − salidas`. Se recalcula acá para que la hoja se
   * auto-verifique contra el `expectedCash` que quedó guardado al cerrar: si
   * no coinciden, entraron ventas tardías.
   */
  efectivoEsperado: number;
  /**
   * La caja en dólares: `openingUsd + billetes cobrados`. Igual que el de
   * pesos, recalculado para auto-verificarse contra `expectedUsd`.
   */
  dolaresEsperados: number;
  /** Billetes de dólar cobrados en ventas vivas del turno. */
  dolaresCobrados: number;
};

export async function getCashSessionClose(
  db: any, storeId: number, sessionId: number,
): Promise<CierreDeCaja | null> {
  // Scope por tienda innegociable: los ids son secuenciales y un `eq(id)`
  // pelado filtraría el turno de otro comercio.
  const [session] = await db.select().from(cashSessions)
    .where(and(eq(cashSessions.id, sessionId), eq(cashSessions.storeId, storeId)));
  if (!session) return null;

  const abridor = alias(user, "abridor");
  const cerrador = alias(user, "cerrador");
  const [nombres] = await db
    .select({ abiertaPor: abridor.name, cerradaPor: cerrador.name })
    .from(cashSessions)
    .leftJoin(abridor, eq(cashSessions.openedBy, abridor.id))
    .leftJoin(cerrador, eq(cashSessions.closedBy, cerrador.id))
    .where(eq(cashSessions.id, sessionId));

  const remitos = await armarRemitos(db, condicionDelTurno(storeId, sessionId), session.closedAt ?? null);

  const vivas = remitos.filter((r) => !r.voided);
  // Se reduce sobre los PAGOS y no sobre las ventas: una venta cobrada mitad
  // en efectivo y mitad con tarjeta aporta a los dos medios.
  //
  // `count` pasa a contar pagos. Con pago dividido la suma de los `count` ya no
  // es la cantidad de ventas del turno, y por eso la hoja los rotula "Pagos" y
  // dice aparte cuantas ventas hubo: dejarlo como "Ventas" daria una cifra que
  // no cuadra con nada, y el dueño la usa para controlar.
  const porMedio = [...vivas.flatMap((r) => r.pagos).reduce((m, p) => {
    const acc = m.get(p.method) ?? { method: p.method, count: 0, total: 0 };
    acc.count += 1;
    acc.total = round2(acc.total + p.amount);
    return m.set(p.method, acc);
  }, new Map<string, { method: string; count: number; total: number }>()).values()];

  const movs = await db
    .select({
      kind: cashMovements.kind,
      amount: cashMovements.amount,
      description: cashMovements.description,
      createdAt: cashMovements.createdAt,
    })
    .from(cashMovements)
    .where(eq(cashMovements.cashSessionId, sessionId))
    .orderBy(asc(cashMovements.createdAt));

  // Cobros de cuenta corriente en efectivo imputados a esta caja. Van con el
  // nombre del cliente porque la hoja tiene que poder explicar cada peso: sin
  // el detalle, el esperado incluye plata que ninguna venta del turno justifica.
  const cobrosCuenta = await db
    .select({
      clientName: clients.name,
      type: clientAccountMovements.type,
      method: clientAccountMovements.method,
      amount: clientAccountMovements.amount,
      createdAt: clientAccountMovements.createdAt,
    })
    .from(clientAccountMovements)
    .innerJoin(clients, eq(clientAccountMovements.clientId, clients.id))
    .where(efectivoDeCuentaEnCaja(sessionId))
    .orderBy(asc(clientAccountMovements.createdAt));

  const totalSalidas = round2((movs as any[]).reduce((a, m) => a + m.amount, 0));
  const efectivoCuenta = round2((cobrosCuenta as any[]).reduce((a, m) => a + m.amount, 0));
  const efectivo = porMedio.find((m) => m.method === "efectivo")?.total ?? 0;
  const dolaresCobrados = round2(
    vivas.flatMap((r) => r.pagos).reduce((a, p) => a + (p.method === "efectivo_usd" ? p.usdAmount ?? 0 : 0), 0),
  );

  const anuladasList = remitos.filter((r) => r.voided);
  const tardiasList = remitos.filter((r) => r.posteriorAlCierre && !r.voided);

  return {
    session,
    abiertaPor: nombres?.abiertaPor ?? null,
    cerradaPor: nombres?.cerradaPor ?? null,
    porMedio,
    movimientos: movs as any[],
    totalSalidas,
    cobrosCuenta: cobrosCuenta as any[],
    efectivoCuenta,
    remitos,
    anuladas: {
      count: anuladasList.length,
      total: round2(anuladasList.reduce((a, r) => a + r.total, 0)),
    },
    tardias: {
      count: tardiasList.length,
      total: round2(tardiasList.reduce((a, r) => a + r.total, 0)),
    },
    efectivoEsperado: round2(session.openingCash + efectivo + efectivoCuenta - totalSalidas),
    dolaresEsperados: round2(session.openingUsd + dolaresCobrados),
    dolaresCobrados,
  };
}

/**
 * Las ventas de un turno, una por fila, para la lista de `/caja`.
 *
 * Mismos remitos que el cierre —misma consulta, mismos `pagos`— para que la
 * lista de la pantalla y la hoja impresa no puedan decir cosas distintas de la
 * misma venta.
 *
 * NO devuelve totales a propósito. Con `visibleParaUserId` la lista es solo lo
 * del empleado, y un total armado sobre eso contradiría el de la caja entera
 * que ya ve arriba. Los totales siguen saliendo de su propia consulta.
 */
export async function getVentasDelTurno(
  db: any, storeId: number, sessionId: number,
  opts: { visibleParaUserId?: string } = {},
): Promise<Remito[] | null> {
  const [session] = await db.select({ closedAt: cashSessions.closedAt }).from(cashSessions)
    .where(and(eq(cashSessions.id, sessionId), eq(cashSessions.storeId, storeId)));
  if (!session) return null;
  return armarRemitos(db, condicionDelTurno(storeId, sessionId, opts.visibleParaUserId), session.closedAt ?? null);
}

function condicionDelTurno(storeId: number, sessionId: number, visibleParaUserId?: string) {
  const condiciones = [eq(sales.storeId, storeId), eq(sales.cashSessionId, sessionId)];
  if (visibleParaUserId) condiciones.push(visiblePara(visibleParaUserId));
  return and(...condiciones);
}

// Empleado: lo que vendio O lo que anoto, misma regla que /ventas. Se filtra en
// la CONSULTA y no despues: filtrar en memoria cargaria las ventas de todos
// para descartarlas, y un error en ese filtro las mostraria.
function visiblePara(userId: string) {
  return or(eq(sales.sellerId, userId), eq(sales.registeredBy, userId))!;
}

/**
 * Arma los remitos de las ventas que matcheen la condicion.
 *
 * Dos queries, sea una venta o trescientas: la lista de ventas y despues sus
 * lineas con `inArray`. Nunca una consulta por venta — es el mismo patron que
 * getSalesHistory, y es lo que hace que el cierre de un turno grande siga
 * siendo barato.
 *
 * Compartido entre el cierre de caja (todas las ventas de una sesion) y el
 * remito suelto de una venta. Si se duplicara, las dos vistas del mismo papel
 * empezarian a diferir en el primer cambio.
 */
async function armarRemitos(db: any, condicion: any, cerradaEn: Date | null): Promise<Remito[]> {
  const filas = await db
    .select({
      sale: sales,
      sellerName: user.name,
      clientName: clients.name,
      clientDoc: clients.docNro,
    })
    .from(sales)
    .innerJoin(user, eq(sales.sellerId, user.id))
    .leftJoin(clients, eq(sales.clientId, clients.id))
    .where(condicion)
    .orderBy(asc(sales.id));

  const saleIds = filas.map((f: any) => f.sale.id);
  const items = saleIds.length
    ? await db
        .select({
          saleId: saleItems.saleId,
          variantId: saleItems.variantId,
          sku: productVariants.sku,
          // Un ítem libre se nombra por lo que se escribió, no por su producto
          // interno. Ver src/domain/item-libre.ts.
          productName: sql<string>`coalesce(${saleItems.descripcion}, ${products.name})`,
          variantName: sql<string>`case when ${saleItems.descripcion} is null then ${productVariants.name} else '' end`,
          quantity: saleItems.quantity,
          unitPrice: saleItems.unitPrice,
          discountAmount: saleItems.discountAmount,
          priceList: saleItems.priceList,
        })
        .from(saleItems)
        .innerJoin(productVariants, eq(saleItems.variantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(inArray(saleItems.saleId, saleIds))
        .orderBy(asc(saleItems.id))
    : [];

  // Tercera consulta y no una por venta: mismo criterio que los items. Con
  // pago dividido, la plata por medio de la hoja de cierre sale de aca.
  const pagosFilas = saleIds.length
    ? await db
        .select({
          saleId: salePayments.saleId, method: salePayments.method, amount: salePayments.amount,
          usdAmount: salePayments.usdAmount,
        })
        .from(salePayments)
        .where(inArray(salePayments.saleId, saleIds))
        .orderBy(asc(salePayments.id))
    : [];
  const pagosPorVenta = new Map<number, { method: string; amount: number; usdAmount?: number | null }[]>();
  for (const p of pagosFilas as any[]) {
    const lista = pagosPorVenta.get(p.saleId) ?? [];
    lista.push(p.usdAmount != null
      ? { method: p.method, amount: p.amount, usdAmount: p.usdAmount }
      : { method: p.method, amount: p.amount });
    pagosPorVenta.set(p.saleId, lista);
  }

  const porVenta = new Map<number, LineaRemito[]>();
  for (const i of items as any[]) {
    const lista = porVenta.get(i.saleId) ?? [];
    lista.push({
      variantId: i.variantId,
      sku: i.sku ?? null,
      productName: i.productName,
      variantName: i.variantName || null,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      discountAmount: i.discountAmount,
      priceList: i.priceList,
      neto: round2(i.quantity * i.unitPrice - i.discountAmount),
    });
    porVenta.set(i.saleId, lista);
  }

  return filas.map((f: any) => ({
    saleId: f.sale.id,
    numero: f.sale.remitoNumero ?? null,
    clientDoc: f.clientDoc ?? null,
    createdAt: f.sale.createdAt,
    sellerName: f.sellerName,
    paymentMethod: f.sale.paymentMethod,
    // Fallback al predominante por el total: solo alcanzable si alguien
    // inserto una venta sin pagos a mano. La hoja muestra algo en vez de
    // perder la plata en silencio; `check:prod` es quien lo reporta.
    pagos: pagosPorVenta.get(f.sale.id) ?? [{ method: f.sale.paymentMethod, amount: f.sale.total }],
    clientName: f.clientName ?? null,
    voided: f.sale.voided,
    voidedReason: f.sale.voidedReason ?? null,
    discountAmount: f.sale.discountAmount,
    total: f.sale.total,
    moneda: f.sale.moneda === "USD" ? "USD" : "ARS",
    usdRate: f.sale.usdRate ?? null,
    posteriorAlCierre: cerradaEn != null && f.sale.createdAt > cerradaEn,
    lineas: porVenta.get(f.sale.id) ?? [],
  }));
}

/**
 * El remito de UNA venta, para imprimir desde el historial o apenas se cobra.
 *
 * `posteriorAlCierre` siempre queda en false: fuera del contexto de un cierre
 * de caja esa marca no significa nada. La caja a la que pertenece la venta se
 * ve en el documento del cierre, que es donde importa.
 */
export async function getRemito(
  db: any,
  storeId: number,
  saleId: number,
  // Filtrado en la consulta (ver `visiblePara`): el resultado es
  // indistinguible de una venta que no existe — un 404 no confirma que el id
  // sea de otro.
  opts: { visibleParaUserId?: string } = {},
): Promise<Remito | null> {
  // Scope por tienda: los ids son secuenciales y un `eq(id)` pelado imprimiria
  // la venta de otro comercio.
  const condiciones = [eq(sales.storeId, storeId), eq(sales.id, saleId)];
  if (opts.visibleParaUserId) condiciones.push(visiblePara(opts.visibleParaUserId));

  const [remito] = await armarRemitos(db, and(...condiciones), null);
  return remito ?? null;
}

/**
 * Los datos del comercio que van en el encabezado del remito.
 *
 * Salen de la config fiscal porque es donde ya viven el CUIT y el domicilio, y
 * el remito los muestra igual que una factura. Un comercio que nunca configuro
 * facturacion igual puede entregar remitos: en ese caso salen solo con el
 * nombre, y el punto de venta cae a 1.
 */
export type EmisorRemito = {
  nombre: string;
  cuit: string | null;
  domicilio: string | null;
  puntoVenta: number;
  logoUrl: string | null;
};

export async function getEmisorRemito(db: any, storeId: number): Promise<EmisorRemito> {
  const [store] = await db.select({ name: stores.name }).from(stores).where(eq(stores.id, storeId));
  const [cfg] = await db
    .select({
      cuit: storeFiscalConfig.cuit,
      razonSocial: storeFiscalConfig.razonSocial,
      nombreFantasia: storeFiscalConfig.nombreFantasia,
      domicilio: storeFiscalConfig.domicilio,
      puntoVenta: storeFiscalConfig.puntoVenta,
      logoUrl: storeFiscalConfig.logoUrl,
    })
    .from(storeFiscalConfig)
    .where(eq(storeFiscalConfig.storeId, storeId));

  return {
    // Nombre de fantasia primero: es como lo conoce el cliente que recibe el
    // papel. La razon social es para la factura, no para el remito.
    nombre: cfg?.nombreFantasia || cfg?.razonSocial || store?.name || "",
    cuit: cfg?.cuit ?? null,
    domicilio: cfg?.domicilio ?? null,
    puntoVenta: cfg?.puntoVenta ?? 1,
    logoUrl: cfg?.logoUrl ?? null,
  };
}
