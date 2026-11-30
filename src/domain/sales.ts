import { eq, inArray, and, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { products, productVariants, sales, saleItems, salePayments, cashSessions, clients, clientAccountMovements, orderItems, orders, stores, user, type Sale } from "@/db/schema";
import {
  type Pago, type PaymentMethod, esMetodoValido, normalizarPagos, sumaPagos,
  medioPrincipal, montoACuenta, pagoValido, resolverPagosEnDolares,
} from "@/domain/pagos";
import { applyStockMovement } from "@/domain/stock";
import { createSyncNotification } from "@/domain/notifications";
import { UID_ITEM_LIBRE, validarLibre, type DatosLibre } from "@/domain/item-libre";
// El mismo mínimo para anular una venta que un movimiento de cuenta.
import { MOTIVO_MIN } from "@/domain/clients";
import { cotizacionVigente } from "@/domain/cotizacion";
import { esMonedaValida, type Moneda } from "@/domain/moneda";

const round2 = (n: number) => Math.round(n * 100) / 100;

// Descuento: monto fijo ($) o porcentaje. Resuelto contra una base, siempre
// acotado a [0, base] para que nunca deje un total/línea negativo.
export type Discount = { kind: "amount" | "percent"; value: number };

const clamp = (n: number, min: number, max: number) => Math.min(Math.max(n, min), max);

function resolveDiscount(d: Discount | undefined, base: number): number {
  if (!d || !(d.value > 0)) return 0;
  const raw = d.kind === "percent" ? (base * d.value) / 100 : d.value;
  return round2(clamp(raw, 0, base));
}

/**
 * Aritmética de la venta: descuento por línea sobre el bruto, después descuento
 * general sobre el subtotal ya neto.
 *
 * Vive acá y no dentro de createSale porque el replay de ventas offline
 * (src/domain/sales-replay.ts) tiene que dar EXACTAMENTE el mismo total. Lo
 * único que cambia entre los dos caminos es de dónde sale el precio unitario:
 * online lo resuelve el servidor contra el catálogo, en el replay es el precio
 * que se capturó al cobrar. Por eso el precio entra como función.
 */
export function calcularTotales<T extends { quantity: number; discount?: Discount }>(
  items: T[],
  precioDe: (item: T) => number,
  descuentoGeneral?: Discount,
) {
  const lines = items.map((i) => {
    const unitPrice = precioDe(i);
    const gross = round2(unitPrice * i.quantity);
    const lineDiscount = resolveDiscount(i.discount, gross);
    return { ...i, unitPrice, lineDiscount, net: round2(gross - lineDiscount) };
  });
  const subtotal = round2(lines.reduce((acc, l) => acc + l.net, 0));
  const saleDiscount = resolveDiscount(descuentoGeneral, subtotal);
  return { lines, subtotal, saleDiscount, total: round2(subtotal - saleDiscount) };
}

/** Lista de precios elegida por línea. Ver `priceListEnum` en schema.ts. */
export type PriceList = "venta" | "efectivo" | "mayorista";

const LISTAS: readonly PriceList[] = ["venta", "efectivo", "mayorista"];
export const esListaValida = (x: unknown): x is PriceList =>
  typeof x === "string" && (LISTAS as readonly string[]).includes(x);

/**
 * Precio unitario de una variante según la lista elegida.
 *
 * ⚠️ Las comparaciones son `!= null` y NUNCA `||`. Un artículo en promo a $0 es
 * un precio válido: con `v.priceCash || v.price` se cobraría al precio de
 * lista, o sea MÁS de lo que el cajero le acaba de decir al cliente.
 *
 * Si la lista pedida no está cargada, tira. No cae al precio de venta: las
 * listas alternativas son siempre menores, así que un fallback silencioso
 * cobra de más. La UI solo ofrece las listas que la variante tiene; este error
 * es el backstop de la carrera "alguien borró priceCash con el carrito
 * abierto".
 *
 * `venta` no puede faltar nunca: `price` es nullable pero `products.basePrice`
 * es NOT NULL. Eso acota el error a las dos listas nuevas.
 */
export function resolverPrecio(
  v: { price: number | null; basePrice: number; priceCash?: number | null; priceWholesale?: number | null },
  lista: PriceList = "venta",
): number {
  if (lista === "efectivo") {
    if (v.priceCash == null) throw new Error("PRICE_LIST_NOT_SET");
    return v.priceCash;
  }
  if (lista === "mayorista") {
    if (v.priceWholesale == null) throw new Error("PRICE_LIST_NOT_SET");
    return v.priceWholesale;
  }
  return v.price ?? v.basePrice;
}

export type SaleInput = {
  storeId: number;
  // A quién se le acredita la venta. Se valida contra la tienda: puede venir
  // de un desplegable del navegador y es el eje de las comisiones.
  sellerId: string;
  /**
   * Quién operó la caja. Ausente = el vendedor se anotó la venta él mismo, que
   * es lo único que podía pasar antes de esta feature.
   *
   * Opcional y no requerido a propósito: requerido obligaría a escribir el
   * mismo valor que ya está en `sellerId` en decenas de llamadas (tests,
   * seeds, `pagarOrden`, el replay offline) sin cambiar nada. Así, todo lo que
   * existe queda idéntico a antes y el único camino que los separa es el
   * mostrador. Mismo criterio que `priceList` ausente = "venta".
   */
  registeredBy?: string;
  /**
   * Un solo medio por el TOTAL. Es la forma de siempre, y la unica que puede
   * usar un llamador que no conoce el total (pagarOrden, el replay offline).
   * Excluyente con `pagos`.
   */
  paymentMethod?: PaymentMethod;
  /**
   * Pago dividido: varios medios sobre la misma venta. Los montos tienen que
   * sumar EXACTAMENTE el total que calcula el servidor — un peso sin imputar
   * es un arqueo que no cierra.
   */
  pagos?: Pago[];
  // `priceList` ausente = "venta", que resuelve exactamente lo que la app
  // cobró siempre. Esa es la propiedad de no-regresión: una venta que no
  // menciona listas da el mismo resultado que antes de esta feature, y es lo
  // que hace que gastronomía (que entra por pagarOrden sin mandar lista) no
  // se vea afectada.
  items: {
    variantId: number; quantity: number; discount?: Discount; priceList?: PriceList;
    /**
     * Ítem libre: nombre y precio escritos a mano. Solo vale sobre la variante
     * del ítem libre de la tienda (ver src/domain/item-libre.ts), y esa
     * variante no se vende sin esto. Es el único caso donde el precio lo pone
     * quien vende y no el catálogo.
     */
    libre?: DatosLibre;
  }[];
  // Descuento general aplicado sobre el subtotal ya neto de descuentos por línea.
  saleDiscount?: Discount;
  // Cliente de cuenta corriente — obligatorio cuando paymentMethod = "cuenta".
  clientId?: number | null;
  // Clave de idempotencia del carrito (ver sales.uid en schema.ts). Opcional:
  // sin uid la venta entra siempre, que es el comportamiento histórico.
  uid?: string | null;
  // Orden del salón que originó la venta, si vino de una mesa.
  orderId?: number | null;
  /**
   * Moneda de los papeles de la venta. Ausente = "ARS", lo de siempre. Con
   * "USD" se congela la cotización vigente de la tienda en `sales.usd_rate`;
   * la plata sigue siendo en pesos (ver src/domain/moneda.ts).
   *
   * La cotización NO viene del navegador: se lee de la tienda adentro de la
   * transacción. Quien llama debería refrescarla antes (`cotizacionVigente`
   * hace un fetch y no puede correr adentro de la transacción).
   */
  moneda?: Moneda;
};

/**
 * Reserva el proximo numero de remito de la tienda.
 *
 * `UPDATE ... RETURNING` y no `SELECT max()+1`: la forma con UPDATE toma un
 * lock de fila sobre la tienda, asi que dos ventas simultaneas se serializan
 * ahi y no pueden llevarse el mismo numero. Un select-then-insert si podria,
 * y el resultado serian dos remitos con el mismo numero circulando — que es el
 * peor resultado posible de esta feature.
 *
 * Se llama SIEMPRE despues del lock de la caja, para que el orden de locks sea
 * el mismo en los dos caminos de venta y no haya deadlock entre ellos.
 */
async function reservarNumeroDeRemito(tx: any, storeId: number): Promise<number> {
  const [row] = await tx.update(stores)
    .set({ remitoUltimoNumero: sql`${stores.remitoUltimoNumero} + 1` })
    .where(eq(stores.id, storeId))
    .returning({ n: stores.remitoUltimoNumero });
  return row.n as number;
}

const PG_UNIQUE_VIOLATION = "23505";

/**
 * `duplicada` marca que este uid ya tenía una venta y se devolvió esa misma
 * fila sin registrar nada nuevo. La forma sigue siendo un `Sale`, así que todo
 * lo que ya leía `.id`/`.total` funciona igual.
 */
export type SaleResult = Sale & { duplicada?: boolean };

async function buscarPorUid(db: any, storeId: number, uid: string): Promise<Sale | undefined> {
  const [existing] = await db.select().from(sales)
    .where(and(eq(sales.storeId, storeId), eq(sales.uid, uid))).limit(1);
  return existing;
}

/**
 * Opciones que solo puede pasar el servidor.
 *
 * Van aparte del `input` a propósito: las server actions arman el input
 * con un spread de lo que manda el navegador, y un flag como este adentro del
 * input sería un campo que cualquiera puede prender.
 */
export type OpcionesDeVenta = {
  /**
   * Deja que el stock quede negativo y avisa al dueño. Para el cobro de una
   * mesa: la botella ya se sirvió y se tomó, y rechazar el cobro no devuelve
   * nada al depósito, solo deja al cliente esperando en la puerta sin poder
   * pagar. El mostrador nunca lo usa: ahí la guarda impide sobrevender.
   */
  permitirStockNegativo?: boolean;
};

export async function createSale(
  db: any,
  input: SaleInput,
  opciones: OpcionesDeVenta = {},
): Promise<SaleResult> {
  // Quién operó. El eje operativo —los movimientos de stock y los asientos en
  // la cuenta del cliente— cuelga de acá, no del acreditado: ver el insert.
  const operador = input.registeredBy ?? input.sellerId;
  if (input.items.length === 0) throw new Error("EMPTY_SALE");
  // Se valida acá y no se deja llegar al CHECK: un valor basura abortaría la
  // transacción con un error de Postgres ilegible para el cajero.
  const moneda = input.moneda ?? "ARS";
  if (!esMonedaValida(moneda)) throw new Error("MONEDA_INVALIDA");
  if (input.items.some((i) => i.quantity <= 0 || !Number.isInteger(i.quantity))) throw new Error("INVALID_QUANTITY");

  // Una forma o la otra, nunca las dos ni ninguna.
  if ((input.paymentMethod == null) === (input.pagos == null)) throw new Error("PAYMENT_INPUT_INVALID");
  if (input.pagos) {
    if (input.pagos.length === 0) throw new Error("PAYMENT_INPUT_INVALID");
    // La lista se valida aca y no se deja llegar al enum, por el mismo motivo
    // que `priceList`: un medio basura daria un 22P02 adentro de la
    // transaccion, abortando la venta con un mensaje ilegible.
    if (input.pagos.some((p) => !esMetodoValido(p.method))) throw new Error("INVALID_PAYMENT_METHOD");
    if (input.pagos.some((p) => !pagoValido(p))) throw new Error("INVALID_PAYMENT_AMOUNT");
  }
  // Billetes de dólar sin venta en dólares: no habría cotización congelada
  // con la cual pasarlos a pesos ni papel que muestre lo que se pagó.
  const pideDolares = input.paymentMethod === "efectivo_usd" ||
    (input.pagos ?? []).some((p) => p.method === "efectivo_usd");
  if (pideDolares && moneda !== "USD") throw new Error("PAGO_USD_REQUIERE_DOLARES");
  // Los pagos repetidos por medio se suman en vez de rechazarse: dos lineas de
  // tarjeta son indistinguibles entre si y el cajero puede cargarlas asi.
  const pagosPedidos = normalizarPagos(
    input.pagos ?? [{ method: input.paymentMethod as PaymentMethod, amount: 0 }],
  );
  if (montoACuenta(pagosPedidos) > 0 && !input.clientId) throw new Error("CLIENT_REQUIRED");
  // Con un solo medio el monto se completa con el total recien adentro, pero
  // la exigencia de cliente no puede esperar.
  if (input.paymentMethod === "cuenta" && !input.clientId) throw new Error("CLIENT_REQUIRED");

  const uid = input.uid?.trim() || null;

  try {
    return await db.transaction(async (tx: any) => {
      // Reintento tras un corte de red: la venta ya entró y lo único que se
      // perdió fue la respuesta. Se sale ANTES del FOR UPDATE a propósito —
      // exigir caja abierta acá rechazaría un reintento hecho después del
      // cierre, cuando la venta original ya está registrada y cobrada.
      if (uid) {
        const ya = await buscarPorUid(tx, input.storeId, uid);
        if (ya) return { ...ya, duplicada: true };
      }

      const [session] = await tx.select().from(cashSessions)
        .where(and(eq(cashSessions.storeId, input.storeId), isNull(cashSessions.closedAt))).limit(1).for("update");
      if (!session) throw new Error("NO_OPEN_SESSION");
      const variantRows = await tx
        .select({
          id: productVariants.id,
          price: productVariants.price,
          priceCash: productVariants.priceCash,
          priceWholesale: productVariants.priceWholesale,
          basePrice: products.basePrice,
          tracksStock: products.tracksStock,
          isPromo: products.isPromo,
          productName: products.name,
          variantName: productVariants.name,
          productUid: products.uid,
        })
        .from(productVariants)
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(and(
          eq(productVariants.storeId, input.storeId),
          inArray(productVariants.id, input.items.map((i) => i.variantId)),
        ));

      const porId = new Map(variantRows.map((v: any) => [v.id, v]));
      // `!== false` y no `=== true`: una fila anterior a la columna, o un
      // driver que devuelva undefined, tiene que comportarse como el default
      // (sí descuenta). Un producto deja de mover stock solo si alguien lo
      // pidió explícitamente.
      const mueveStock = new Map(variantRows.map((v: any) => [v.id, v.tracksStock !== false]));
      if (porId.size !== new Set(input.items.map((i) => i.variantId)).size) throw new Error("VARIANT_NOT_FOUND");

      // La lista se valida acá y no se deja llegar al enum: una lista basura
      // daría un 22P02 de Postgres adentro de la transacción, abortando la
      // venta entera con un mensaje ilegible.
      if (input.items.some((i) => i.priceList !== undefined && !esListaValida(i.priceList))) {
        throw new Error("INVALID_PRICE_LIST");
      }

      // Ítem libre: los datos van si y solo si la variante es la del ítem
      // libre. Sin esa regla, un `libre` colado en cualquier línea le pondría
      // precio a mano a un producto del catálogo.
      const items = input.items.map((i) => {
        const esLibre = (porId.get(i.variantId) as any)?.productUid === UID_ITEM_LIBRE;
        if (esLibre !== (i.libre != null)) throw new Error("ITEM_LIBRE_INVALIDO");
        if (!esLibre) return { ...i, libre: undefined };
        if (i.priceList !== undefined && i.priceList !== "venta") throw new Error("ITEM_LIBRE_INVALIDO");
        return { ...i, libre: validarLibre(i.libre) };
      });

      const { lines, saleDiscount, total } = calcularTotales(
        items,
        (i) => (i.libre ? i.libre.precio : resolverPrecio(porId.get(i.variantId) as any, i.priceList ?? "venta")),
        input.saleDiscount,
      );

      // Venta con parte a cuenta: el cliente debe ser de esta tienda.
      if (input.paymentMethod === "cuenta" || montoACuenta(pagosPedidos) > 0) {
        const [client] = await tx.select({ id: clients.id }).from(clients)
          .where(and(eq(clients.id, input.clientId as number), eq(clients.storeId, input.storeId)));
        if (!client) throw new Error("CLIENT_NOT_FOUND");
      }

      // El vendedor acreditado tiene que ser un usuario activo de ESTA tienda.
      // No alcanza con que el llamador lo haya sacado de un <select>: la server
      // action recibe el id del navegador, y `sales.seller_id` es el eje sobre
      // el que se pagan comisiones. Sin esta guarda, un POST a mano acredita
      // una venta al empleado de otro comercio.
      //
      // Solo se valida `sellerId`. `registeredBy` sale siempre de la sesión,
      // que `requireStore()` ya resolvió contra esta tienda.
      //
      // Va DESPUÉS del corto-circuito por uid: un reintento tras un corte de
      // red tiene que devolver la venta original incluso si el vendedor fue
      // desactivado en el medio. Esa venta ya está cobrada; rechazar el
      // reintento haría cobrar dos veces.
      const [vendedor] = await tx.select({ id: user.id, banned: user.banned }).from(user)
        .where(and(eq(user.id, input.sellerId), eq(user.storeId, input.storeId)));
      // Dos errores y no uno: "no es de esta tienda" es un bug o un ataque,
      // "está desactivado" es que el compañero se fue del local. El cajero
      // necesita saber cuál de las dos es.
      if (!vendedor) throw new Error("SELLER_NOT_IN_STORE");
      if (vendedor.banned) throw new Error("SELLER_INACTIVE");

      // Sin salir a la red: adentro de una transacción un fetch la mantendría
      // abierta hasta el timeout. Lee lo último guardado, que quien llama
      // acaba de refrescar. Va antes de los pagos: los billetes de dólar se
      // pasan a pesos con esta cotización.
      let usdRate: number | null = null;
      if (moneda === "USD") {
        const { efectiva } = await cotizacionVigente(tx, input.storeId, { refrescar: false });
        if (efectiva == null) throw new Error("SIN_COTIZACION");
        usdRate = efectiva;
      }

      // Recien aca existe el total, que es lo unico contra lo que tiene sentido
      // validar los pagos. Sale de `calcularTotales`, o sea del SERVIDOR: el
      // cajero no puede inventar un total que le cierre con lo que reparte.
      const pagos = resolverPagosEnDolares(
        input.pagos
          ? pagosPedidos
          : [{ method: input.paymentMethod as PaymentMethod, amount: total }],
        total,
        usdRate,
      );
      if (input.pagos && sumaPagos(pagos) !== total) {
        // Se adjunta el total para que el mensaje pueda decir el numero real:
        // si un precio cambio con el carrito abierto, reintentar a ciegas con
        // el total viejo falla siempre.
        throw Object.assign(new Error("PAYMENT_TOTAL_MISMATCH"), { total });
      }
      const fiado = montoACuenta(pagos);

      const [sale] = await tx.insert(sales).values({
        storeId: input.storeId,
        uid,
        sellerId: input.sellerId,
        registeredBy: operador,
        cashSessionId: session.id,
        total,
        discountAmount: saleDiscount,
        // El predominante. No se usa para sumar plata —para eso esta
        // `sale_payments`— pero es lo que muestran el remito, el historial y
        // los exports, y lo que hace que el camino offline no cambie.
        paymentMethod: medioPrincipal(pagos),
        clientId: fiado > 0 ? input.clientId : null,
        orderId: input.orderId ?? null,
        moneda,
        usdRate,
        remitoNumero: await reservarNumeroDeRemito(tx, input.storeId),
      }).returning();

      // Los medios con los que se cobro. Van en la MISMA transaccion que la
      // venta: es lo que hace imposible una venta sin pagos, que es el estado
      // que haria desaparecer plata del arqueo.
      await tx.insert(salePayments).values(
        pagos.map((p) => ({
          saleId: sale.id, method: p.method, amount: p.amount,
          usdAmount: p.method === "efectivo_usd" ? p.usdAmount : null,
        })),
      );

      // Cargo en la cuenta corriente del cliente (queda como deuda). Por el
      // monto FIADO, no por el total: si pago $8000 de $10000 en efectivo, debe
      // $2000. Cargarle el total le cobraria dos veces lo que ya pago.
      if (fiado > 0) {
        await tx.insert(clientAccountMovements).values({
          storeId: input.storeId,
          clientId: input.clientId as number,
          type: "cargo",
          amount: fiado,
          saleId: sale.id,
          // El que ASENTÓ el cargo, no el acreditado: un cargo a cuenta
          // corriente es afirmar que un cliente debe plata, y por eso responde
          // quien lo tipeó.
          createdBy: operador,
        });
      }

      for (const line of lines) {
        await tx.insert(saleItems).values({
          saleId: sale.id,
          variantId: line.variantId,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          discountAmount: line.lineDiscount,
          priceList: line.priceList ?? "venta",
          // Snapshot: la comisión de un período cerrado no puede cambiar
          // porque la promo terminó y alguien limpió el flag del producto.
          isPromo: line.libre ? false : Boolean((porId.get(line.variantId) as any)?.isPromo),
          descripcion: line.libre?.nombre ?? null,
        });
        // Un producto que no lleva stock no genera movimiento. Sin esta
        // guarda, un plato con existencias en 0 rebota con INSUFFICIENT_STOCK
        // y el restaurante no puede vender nada.
        if (mueveStock.get(line.variantId)) {
          const restante = await applyStockMovement(tx, {
            variantId: line.variantId,
            storeId: input.storeId,
            type: "venta",
            quantity: -line.quantity,
            // Quien movió la mercadería, no el acreditado. Es la misma columna
            // que escriben los ajustes y las reposiciones, y la única pregunta
            // que se le hace es cuando falta stock: la respuesta útil es quién
            // estaba en el mostrador. Atribuirlo a un compañero ausente
            // convertiría el libro de stock en una coartada.
            userId: operador,
            saleId: sale.id,
            permitirNegativo: opciones.permitirStockNegativo === true,
          });
          if (restante < 0) {
            const v = porId.get(line.variantId) as { productName: string; variantName: string };
            const etiqueta = v.variantName ? `${v.productName} — ${v.variantName}` : v.productName;
            await createSyncNotification(tx, {
              storeId: input.storeId, userId: operador, type: "stock_negativo",
              label: v.productName, variantName: v.variantName || null,
              variantId: line.variantId, stockAtCreate: restante,
              message: `Stock negativo (${restante} u.) en ${etiqueta} tras cobrar la venta #${sale.id} de una mesa: se sirvió más de lo que había cargado.`,
            });
          }
        }
      }
      return sale;
    });
  } catch (err: any) {
    // Carrera: dos submits con el mismo uid a la vez. El chequeo de arriba es
    // check-then-insert, así que el que pierde rebota contra
    // `sales_store_uid_idx` y aborta su transacción. Se relee por uid: si
    // aparece la venta del que ganó, el reintento devuelve esa. Si el 23505
    // vino de otro lado, `ya` queda undefined y el error sigue subiendo.
    // Mismo desenvoltorio de error que openCashSession (drizzle envuelve el
    // error del driver en `err.cause`).
    if (uid) {
      const code = err?.code ?? err?.cause?.code;
      if (code === PG_UNIQUE_VIOLATION) {
        const ya = await buscarPorUid(db, input.storeId, uid);
        if (ya) return { ...ya, duplicada: true };
      }
    }
    throw err;
  }
}


export async function voidSale(
  db: any,
  input: { saleId: number; storeId: number; userId: string; reason: string },
): Promise<void> {
  // Se valida acá y no solo en el diálogo: si la guarda viviera únicamente en
  // la UI, la server action sería un bypass. La anulación es el vector de
  // faltante del sistema, así que es justo la operación donde el motivo tiene
  // que ser innegociable.
  const reason = input.reason?.trim() ?? "";
  if (reason.length < MOTIVO_MIN) throw new Error("VOID_REASON_REQUIRED");

  await db.transaction(async (tx: any) => {
    // Scopeado por tienda: no se puede anular una venta de otra tienda por id.
    // El motivo entra en el MISMO update que el resto de la anulación: nunca
    // un segundo write que pueda quedar a medias.
    const [voided] = await tx.update(sales)
      .set({ voided: true, voidedAt: new Date(), voidedBy: input.userId, voidedReason: reason })
      .where(and(eq(sales.id, input.saleId), eq(sales.storeId, input.storeId), eq(sales.voided, false)))
      .returning();
    if (!voided) {
      const [existing] = await tx.select().from(sales)
        .where(and(eq(sales.id, input.saleId), eq(sales.storeId, input.storeId)));
      throw new Error(existing ? "ALREADY_VOIDED" : "SALE_NOT_FOUND");
    }

    // La guarda de stock tiene que ser SIMÉTRICA con createSale. Si al vender
    // un plato no se descontó nada, al anular no se puede devolver nada: se
    // estaría inventando stock de la nada, en silencio y para siempre. Es peor
    // que el error del lado de la venta, porque ese al menos falla ruidoso.
    const items = await tx
      .select({
        variantId: saleItems.variantId,
        quantity: saleItems.quantity,
        tracksStock: products.tracksStock,
      })
      .from(saleItems)
      .innerJoin(productVariants, eq(saleItems.variantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(saleItems.saleId, input.saleId));

    for (const item of items) {
      if (item.tracksStock === false) continue;
      await applyStockMovement(tx, {
        variantId: item.variantId,
        storeId: input.storeId,
        type: "anulacion",
        quantity: item.quantity,
        userId: input.userId,
        saleId: input.saleId,
      });
    }

    // Una venta a cuenta dejó un cargo en la cuenta corriente del cliente.
    // Anularla tiene que revertirlo: si no, el cliente sigue debiendo una venta
    // que no existe. Se registra como movimiento propio en vez de borrar el
    // cargo, para que el historial muestre qué pasó y cuándo.
    //
    // No hace falta guarda de doble reversión: el UPDATE de arriba filtra por
    // `voided = false`, así que esta transacción corre una sola vez por venta.
    if (voided.clientId != null) {
      // `voided = false` es defensivo: el cargo de una venta no se puede anular
      // suelto (ver voidAccountMovement), pero si alguna vez lo estuviera,
      // revertirlo otra vez restaría una deuda que ya no cuenta.
      const [cargo] = await tx.select().from(clientAccountMovements)
        .where(and(
          eq(clientAccountMovements.storeId, input.storeId),
          eq(clientAccountMovements.saleId, input.saleId),
          eq(clientAccountMovements.type, "cargo"),
          eq(clientAccountMovements.voided, false),
        ));
      // Puede no haber cargo si la venta es anterior a la cuenta corriente.
      if (cargo) {
        await tx.insert(clientAccountMovements).values({
          storeId: input.storeId,
          clientId: cargo.clientId,
          type: "anulacion",
          amount: cargo.amount,
          saleId: input.saleId,
          createdBy: input.userId,
          note: `Anulación de la venta #${input.saleId}`,
        });
      }
    }

    // Una tanda cobrada de una mesa. Sus ítems vuelven a quedar impagos y la
    // mesa se reabre, para cobrarlos bien: el caso típico es «se cobró con
    // tarjeta y era efectivo». Sin esto los ítems seguían marcados como
    // pagados por una venta anulada y la única salida era recargar todo en el
    // mostrador.
    if (voided.orderId != null) {
      await tx.update(orderItems)
        .set({ saleId: null })
        .where(and(eq(orderItems.saleId, input.saleId), eq(orderItems.storeId, input.storeId)));

      const [orden] = await tx.select().from(orders)
        .where(and(eq(orders.id, voided.orderId), eq(orders.storeId, input.storeId)))
        .for("update");
      if (orden && orden.status !== "cancelada") {
        // Si la mesa ya la ocupa otra orden, esta vuelve como pedido sin mesa:
        // reabrirla en la misma mesa chocaría contra el índice de una orden
        // viva por mesa, y la anulación no puede fallar por eso.
        let tableId = orden.tableId;
        if (tableId != null && orden.status === "pagada") {
          const [ocupada] = await tx.select({ id: orders.id }).from(orders)
            .where(and(
              eq(orders.tableId, tableId),
              inArray(orders.status, ["abierta", "a_cobrar"]),
              ne(orders.id, orden.id),
            ))
            .limit(1);
          if (ocupada) tableId = null;
        }
        const [otroPago] = await tx.select({ id: orderItems.id }).from(orderItems)
          .where(and(eq(orderItems.orderId, orden.id), isNotNull(orderItems.saleId)))
          .limit(1);
        await tx.update(orders)
          .set({ status: otroPago ? "a_cobrar" : "abierta", closedAt: null, tableId })
          .where(eq(orders.id, orden.id));
      }
    }
  });
}
