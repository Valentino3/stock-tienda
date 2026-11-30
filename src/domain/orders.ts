import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  diningTables, orderItems, orders, products, productVariants, sales, user,
  type DiningTable, type Order, type Sale,
} from "@/db/schema";
import { createSale, type Discount } from "@/domain/sales";
import type { Pago, PaymentMethod } from "@/domain/pagos";
import type { Moneda } from "@/domain/moneda";
import { MOTIVO_MIN } from "@/domain/clients";
import { diaOperativo } from "@/lib/dates";
import { UID_ITEM_LIBRE, validarLibre, varianteItemLibre } from "@/domain/item-libre";

/**
 * Órdenes del salón: la mesa abierta que se cobra al final.
 *
 * La orden NO es una venta en borrador (ver la nota extensa junto a la tabla
 * `orders` en src/db/schema.ts). Al cobrar se llama al `createSale` de
 * siempre, sin tocarlo, y desde ese momento la venta es indistinguible de una
 * de mostrador: entra en el cierre de caja, en los reportes, en la cuenta
 * corriente y se puede facturar por ARCA. Ese es todo el argumento del diseño.
 *
 * Todo está scopeado por tienda, como el resto del dominio: no se puede tocar
 * una orden de otra tienda pasando su id.
 */

const PG_UNIQUE_VIOLATION = "23505";

const redondear = (n: number) => Math.round(n * 100) / 100;

const codigoDe = (err: unknown) =>
  (err as { code?: string; cause?: { code?: string } })?.code
  ?? (err as { cause?: { code?: string } })?.cause?.code;

/** Estados en los que la orden todavía admite cambios. */
const EDITABLES = ["abierta", "a_cobrar"] as const;

async function traerOrdenEditable(
  tx: any, storeId: number, orderId: number, opts: { bloquear?: boolean } = {},
): Promise<Order> {
  const consulta = tx.select().from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)));
  const [orden] = await (opts.bloquear ? consulta.for("update") : consulta);
  if (!orden) throw new Error("ORDEN_NO_ENCONTRADA");
  if (!EDITABLES.includes(orden.status)) throw new Error("ORDEN_CERRADA");
  return orden;
}

/**
 * Recalcula los totales desde los ítems, siempre del lado servidor y dentro de
 * la misma transacción que el cambio. Un total que manda el cliente es una
 * sugerencia, no un dato.
 */
async function recalcularTotales(tx: any, orderId: number): Promise<Order> {
  const [agg] = await tx
    .select({ subtotal: sql<number>`coalesce(sum(${orderItems.quantity} * ${orderItems.unitPrice}), 0)`.mapWith(Number) })
    .from(orderItems)
    // Lo anulado sigue en la orden como historia, pero no se cobra.
    .where(and(eq(orderItems.orderId, orderId), isNull(orderItems.voidedAt)));

  const subtotal = Math.round((agg?.subtotal ?? 0) * 100) / 100;
  const [orden] = await tx.update(orders)
    .set({ subtotal, total: subtotal })
    .where(eq(orders.id, orderId))
    .returning();
  return orden;
}

export async function abrirOrden(
  db: any,
  input: { storeId: number; userId: string; tableId?: number | null; guests?: number; uid?: string | null },
): Promise<Order> {
  const uid = input.uid?.trim() || null;

  try {
    return await db.transaction(async (tx: any) => {
      if (uid) {
        const [ya] = await tx.select().from(orders)
          .where(and(eq(orders.storeId, input.storeId), eq(orders.uid, uid))).limit(1);
        if (ya) return ya;
      }

      // La mesa tiene que ser de esta tienda y estar activa.
      if (input.tableId != null) {
        const [mesa] = await tx.select({ id: diningTables.id, active: diningTables.active })
          .from(diningTables)
          .where(and(eq(diningTables.id, input.tableId), eq(diningTables.storeId, input.storeId)));
        if (!mesa) throw new Error("MESA_NO_ENCONTRADA");
        if (!mesa.active) throw new Error("MESA_INACTIVA");
      }

      const [orden] = await tx.insert(orders).values({
        storeId: input.storeId,
        uid,
        tableId: input.tableId ?? null,
        openedBy: input.userId,
        // El mozo arranca siendo quien abre la mesa. Se cambia con transferirMozo.
        waiterId: input.userId,
        guests: input.guests ?? null,
      }).returning();
      return orden;
    });
  } catch (err) {
    // El pre-chequeo del uid es check-then-insert, y la mesa la protege el
    // índice único parcial. Los dos empates los resuelve la base.
    if (codigoDe(err) === PG_UNIQUE_VIOLATION) {
      if (uid) {
        const [ya] = await db.select().from(orders)
          .where(and(eq(orders.storeId, input.storeId), eq(orders.uid, uid))).limit(1);
        if (ya) return ya;
      }
      throw new Error("MESA_YA_OCUPADA");
    }
    throw err;
  }
}

export async function agregarItem(
  db: any,
  input: {
    storeId: number; orderId: number; variantId: number; quantity: number; notes?: string | null;
  },
): Promise<Order> {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw new Error("INVALID_QUANTITY");

  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);

    const [v] = await tx
      .select({
        id: productVariants.id,
        variantName: productVariants.name,
        productName: products.name,
        price: productVariants.price,
        basePrice: products.basePrice,
        soldOutOn: products.soldOutOn,
        productUid: products.uid,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(eq(productVariants.id, input.variantId), eq(productVariants.storeId, input.storeId)));
    if (!v) throw new Error("VARIANT_NOT_FOUND");
    // El ítem libre lleva nombre y precio propios: entra por agregarItemLibre.
    if (v.productUid === UID_ITEM_LIBRE) throw new Error("ITEM_LIBRE_INVALIDO");
    // La cocina avisó que se acabó: tomarlo igual es un plato que vuelve a la
    // mesa como «no hay», con el cliente esperando.
    if (v.soldOutOn === diaOperativo()) throw new Error("PRODUCTO_AGOTADO");

    await tx.insert(orderItems).values({
      orderId: input.orderId,
      storeId: input.storeId,
      variantId: input.variantId,
      quantity: input.quantity,
      // Precio y nombre del momento del pedido. El precio definitivo lo vuelve
      // a resolver createSale al cobrar; este es el que ve el mozo y el que
      // sale impreso en la cuenta.
      unitPrice: v.price ?? v.basePrice,
      nameSnapshot: v.variantName ? `${v.productName} — ${v.variantName}` : v.productName,
      notes: input.notes?.trim() || null,
    });

    return recalcularTotales(tx, input.orderId);
  });
}

/** Cantidad 0 borra la línea. Solo se pueden tocar ítems impagos. */
export async function cambiarCantidad(
  db: any,
  input: { storeId: number; orderId: number; itemId: number; quantity: number },
): Promise<Order> {
  if (!Number.isInteger(input.quantity) || input.quantity < 0) throw new Error("INVALID_QUANTITY");

  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);

    const [item] = await tx.select().from(orderItems)
      .where(and(
        eq(orderItems.id, input.itemId),
        eq(orderItems.orderId, input.orderId),
        eq(orderItems.storeId, input.storeId),
      ));
    if (!item) throw new Error("ITEM_NO_ENCONTRADO");
    // Un ítem ya cobrado es historia: cambiarlo desajustaría la venta que lo pagó.
    if (item.saleId != null) throw new Error("ITEM_YA_COBRADO");
    if (item.voidedAt != null) throw new Error("ITEM_ANULADO");
    // Lo que ya está en la cocina no se toca en el lugar: bajarlo es anularlo,
    // con motivo (ver anularItem), y subirlo es pedir otro, que va en una línea
    // nueva para que la cocina lo reciba como pedido nuevo.
    if (item.sentAt != null) throw new Error("ITEM_ENVIADO");

    if (input.quantity === 0) {
      await tx.delete(orderItems).where(eq(orderItems.id, input.itemId));
    } else {
      await tx.update(orderItems).set({ quantity: input.quantity }).where(eq(orderItems.id, input.itemId));
    }

    return recalcularTotales(tx, input.orderId);
  });
}

/**
 * Parte una línea en dos para poder cobrarlas por separado.
 *
 * Es lo que faltaba para que "división por producto" sea de verdad: hasta acá
 * una línea de dos milanesas era atómica, así que si cada comensal pagaba la
 * suya no había forma de expresarlo. Ahora se parte en dos líneas de una y
 * cada una va en la tanda que corresponda.
 *
 * La línea nueva hereda precio, nombre congelado y nota — es la misma comanda
 * partida, no un pedido nuevo. También hereda `sentAt`: si el original ya
 * estaba en la cocina, partirlo para cobrar no puede hacer que aparezca otra
 * vez para preparar.
 */
export async function dividirItem(
  db: any,
  input: { storeId: number; orderId: number; itemId: number; cantidad: number },
): Promise<Order> {
  if (!Number.isInteger(input.cantidad) || input.cantidad <= 0) throw new Error("INVALID_QUANTITY");

  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);

    const [item] = await tx.select().from(orderItems)
      .where(and(
        eq(orderItems.id, input.itemId),
        eq(orderItems.orderId, input.orderId),
        eq(orderItems.storeId, input.storeId),
      ));
    if (!item) throw new Error("ITEM_NO_ENCONTRADO");
    if (item.saleId != null) throw new Error("ITEM_YA_COBRADO");
    if (item.voidedAt != null) throw new Error("ITEM_ANULADO");
    // Partir "todo" o "más de lo que hay" no parte nada: sería dejar una línea
    // en cero, que es peor que no hacer nada.
    if (input.cantidad >= item.quantity) throw new Error("CANTIDAD_NO_DIVISIBLE");

    await tx.update(orderItems)
      .set({ quantity: item.quantity - input.cantidad })
      .where(eq(orderItems.id, item.id));

    await tx.insert(orderItems).values({
      orderId: item.orderId,
      storeId: item.storeId,
      variantId: item.variantId,
      quantity: input.cantidad,
      unitPrice: item.unitPrice,
      nameSnapshot: item.nameSnapshot,
      notes: item.notes,
      // Hereda el estado de cocina: partir para cobrar no vuelve a mandar a
      // preparar algo que ya salió.
      sentAt: item.sentAt,
      printedAt: item.printedAt,
      modifiedAt: item.modifiedAt,
      correccionVistaAt: item.correccionVistaAt,
      readyAt: item.readyAt,
    });

    // El total no cambia —es la misma plata en dos renglones— pero se recalcula
    // igual para no tener dos caminos que escriban totales.
    return recalcularTotales(tx, input.orderId);
  });
}

export type ResumenDeCuenta = {
  total: number;
  cobrado: number;
  pendiente: number;
  /** Cada tanda ya cobrada, con su método y su comprobante si lo tiene. */
  pagos: { saleId: number; total: number; paymentMethod: string; items: number }[];
};

/**
 * Cómo viene la cuenta: cuánto se cobró, en cuántas tandas y cuánto falta.
 *
 * Lo necesita el cajero cuando una mesa se paga de a partes: sin esto tiene
 * que sumar de memoria para saber si ya está.
 */
export async function resumenDeCuenta(
  db: any,
  storeId: number,
  orderId: number,
): Promise<ResumenDeCuenta | null> {
  const [orden] = await db.select().from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)));
  if (!orden) return null;

  const items = await db.select().from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), isNull(orderItems.voidedAt)));
  const importe = (i: { quantity: number; unitPrice: number }) => i.quantity * i.unitPrice;

  // Una tanda anulada no se cobró: sus ítems volvieron a quedar impagos.
  const ventas = await db.select().from(sales)
    .where(and(eq(sales.orderId, orderId), eq(sales.storeId, storeId), eq(sales.voided, false)))
    .orderBy(sales.id);

  return {
    total: redondear(items.reduce((a: number, i: any) => a + importe(i), 0)),
    // Lo cobrado sale de las VENTAS y no de los ítems: es lo que realmente
    // entró, ya con descuentos aplicados.
    cobrado: redondear(ventas.reduce((a: number, v: { total: number }) => a + v.total, 0)),
    pendiente: redondear(
      items.filter((i: any) => i.saleId == null).reduce((a: number, i: any) => a + importe(i), 0),
    ),
    pagos: ventas.map((v: { id: number; total: number; paymentMethod: string }) => ({
      saleId: v.id,
      total: v.total,
      paymentMethod: v.paymentMethod,
      items: items.filter((i: any) => i.saleId === v.id).length,
    })),
  };
}

/**
 * Nota de cocina de una línea: "sin sal", "a punto", "sin cebolla".
 *
 * Es lo que hace que la comanda sirva de verdad. Igual que la cantidad, solo
 * se puede tocar mientras el ítem esté impago.
 */
export async function cambiarNota(
  db: any,
  input: { storeId: number; orderId: number; itemId: number; notes: string | null },
): Promise<void> {
  await db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);

    const [item] = await tx.select().from(orderItems)
      .where(and(
        eq(orderItems.id, input.itemId),
        eq(orderItems.orderId, input.orderId),
        eq(orderItems.storeId, input.storeId),
      ));
    if (!item) throw new Error("ITEM_NO_ENCONTRADO");
    if (item.saleId != null) throw new Error("ITEM_YA_COBRADO");
    if (item.voidedAt != null) throw new Error("ITEM_ANULADO");

    await tx.update(orderItems)
      .set({
        notes: input.notes?.trim() || null,
        // Si ya estaba en la cocina, el cambio es una corrección que la cocina
        // tiene que recibir: el papel que tiene en la mano dice otra cosa.
        ...(item.sentAt != null ? { modifiedAt: new Date() } : {}),
      })
      .where(eq(orderItems.id, input.itemId));
  });
}

/**
 * Anula una línea que ya estaba en la cocina, entera o una parte.
 *
 * No se borra: queda en la orden con quién, por qué y si se llegó a preparar,
 * y deja de sumar en la cuenta. La cocina la recibe como «ANULADO» (ver
 * comandasPendientes). Anular una parte parte la línea, igual que dividirItem,
 * y anula la parte nueva: la que sigue viva conserva su id y su estado.
 *
 * Lo que todavía no salió no pasa por acá: se borra con cambiarCantidad.
 */
export async function anularItem(
  db: any,
  input: {
    storeId: number; orderId: number; itemId: number; userId: string;
    cantidad?: number; motivo: string; wasted?: boolean;
  },
): Promise<Order> {
  const motivo = input.motivo?.trim() ?? "";
  if (motivo.length < MOTIVO_MIN) throw new Error("MOTIVO_REQUERIDO");

  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);

    // FOR UPDATE: dos anulaciones parciales simultáneas de la misma línea
    // podrían anular entre las dos más unidades de las que había.
    const [item] = await tx.select().from(orderItems)
      .where(and(
        eq(orderItems.id, input.itemId),
        eq(orderItems.orderId, input.orderId),
        eq(orderItems.storeId, input.storeId),
      ))
      .for("update");
    if (!item) throw new Error("ITEM_NO_ENCONTRADO");
    if (item.saleId != null) throw new Error("ITEM_YA_COBRADO");
    if (item.voidedAt != null) throw new Error("ITEM_ANULADO");
    if (item.sentAt == null) throw new Error("ITEM_NO_ENVIADO");

    const cantidad = input.cantidad ?? item.quantity;
    if (!Number.isInteger(cantidad) || cantidad <= 0 || cantidad > item.quantity) {
      throw new Error("INVALID_QUANTITY");
    }

    const anulacion = {
      voidedAt: new Date(),
      voidedBy: input.userId,
      voidReason: motivo,
      wasted: input.wasted ?? false,
    };

    if (cantidad === item.quantity) {
      await tx.update(orderItems).set(anulacion).where(eq(orderItems.id, item.id));
    } else {
      await tx.update(orderItems)
        .set({ quantity: item.quantity - cantidad })
        .where(eq(orderItems.id, item.id));
      await tx.insert(orderItems).values({
        orderId: item.orderId,
        storeId: item.storeId,
        variantId: item.variantId,
        quantity: cantidad,
        unitPrice: item.unitPrice,
        nameSnapshot: item.nameSnapshot,
        notes: item.notes,
        sentAt: item.sentAt,
        printedAt: item.printedAt,
        readyAt: item.readyAt,
        ...anulacion,
      });
    }

    return recalcularTotales(tx, input.orderId);
  });
}

/** Cuántos se sentaron. Sirve para dividir la cuenta y para estadística. */
export async function cambiarComensales(
  db: any,
  input: { storeId: number; orderId: number; guests: number | null },
): Promise<Order> {
  if (input.guests != null && (!Number.isInteger(input.guests) || input.guests < 1)) {
    throw new Error("INVALID_QUANTITY");
  }
  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);
    const [orden] = await tx.update(orders)
      .set({ guests: input.guests })
      .where(eq(orders.id, input.orderId))
      .returning();
    return orden;
  });
}

/**
 * Cancela una mesa que no se cobró.
 *
 * Si ya había algo en la cocina, exige motivo y anula esas líneas con él: la
 * cocina se entera (las recibe como «ANULADO») y queda registrado qué se había
 * pedido. Una mesa vacía o sin nada enviado se cancela sin preguntas.
 */
export async function cancelarOrden(
  db: any,
  input: { storeId: number; orderId: number; userId: string; motivo?: string | null; wasted?: boolean },
): Promise<void> {
  await db.transaction(async (tx: any) => {
    const orden = await traerOrdenEditable(tx, input.storeId, input.orderId);

    // Si ya se cobró aunque sea una parte, no se cancela: hay una venta con su
    // comprobante colgando. Lo que corresponde es anular esa venta.
    const [pagados] = await tx
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(orderItems)
      .where(and(eq(orderItems.orderId, orden.id), sql`${orderItems.saleId} is not null`));
    if ((pagados?.n ?? 0) > 0) throw new Error("ORDEN_CON_PAGOS");

    const enviados = await tx.select({ id: orderItems.id }).from(orderItems)
      .where(and(
        eq(orderItems.orderId, orden.id),
        isNotNull(orderItems.sentAt),
        isNull(orderItems.voidedAt),
      ));

    const motivo = input.motivo?.trim() || null;
    if (enviados.length > 0 && (motivo == null || motivo.length < MOTIVO_MIN)) {
      throw new Error("MOTIVO_REQUERIDO");
    }

    const ahora = new Date();
    if (enviados.length > 0) {
      await tx.update(orderItems)
        .set({ voidedAt: ahora, voidedBy: input.userId, voidReason: motivo, wasted: input.wasted ?? false })
        .where(inArray(orderItems.id, enviados.map((i: { id: number }) => i.id)));
    }

    await tx.update(orders)
      .set({ status: "cancelada", closedAt: ahora, cancelledBy: input.userId, cancelReason: motivo })
      .where(eq(orders.id, orden.id));
  });
}

export type ResultadoPago = {
  sale: Sale;
  orden: Order;
  /** Quedan ítems impagos: fue un pago parcial y la orden sigue abierta. */
  parcial: boolean;
  /**
   * El catálogo cambió entre el pedido y el cobro. Se cobra lo que resolvió el
   * servidor —es la fuente de verdad del precio— pero el cajero tiene que
   * enterarse, porque el papel que vio el cliente decía otra cosa.
   */
  avisoDePrecio?: { totalEnLaCuenta: number; totalCobrado: number };
};

/**
 * Cobra la orden y la convierte en una venta común.
 *
 * `itemIds` permite cobrar solo una parte (dividir la cuenta): cada tanda es
 * una venta con su propio comprobante, y los ítems quedan estampados con el
 * `saleId` que los pagó. Sin `itemIds` se cobra todo lo que esté impago.
 *
 * Una sola transacción: si createSale falla —por ejemplo, no hay caja
 * abierta— la orden queda intacta y abierta.
 */
export async function pagarOrden(
  db: any,
  input: {
    storeId: number;
    orderId: number;
    userId: string;
    /** Un solo medio por el total. Excluyente con `pagos`, como en createSale. */
    paymentMethod?: PaymentMethod;
    /** Varios medios: «20 mil en efectivo y el resto con tarjeta». */
    pagos?: Pago[];
    clientId?: number | null;
    saleDiscount?: Discount;
    itemIds?: number[];
    uid?: string | null;
    /** Moneda de los papeles. Ver `SaleInput.moneda`. */
    moneda?: Moneda;
  },
): Promise<ResultadoPago> {
  const uid = input.uid?.trim() || null;

  return db.transaction(async (tx: any) => {
    // Reintento de un cobro que ya entró (se cortó la red y se perdió solo la
    // respuesta): se devuelve la venta original en vez de cobrar otra vez. Va
    // antes de exigir la orden editable porque, si era la última tanda, la
    // orden ya está pagada.
    if (uid) {
      const [ya] = await tx.select().from(sales)
        .where(and(eq(sales.storeId, input.storeId), eq(sales.uid, uid), eq(sales.orderId, input.orderId)));
      if (ya) {
        const [ordenActual] = await tx.select().from(orders).where(eq(orders.id, input.orderId));
        return { sale: ya, orden: ordenActual, parcial: ordenActual.status !== "pagada" };
      }
    }

    // FOR UPDATE: dos cobros de la misma mesa a la vez (el mozo desde el
    // teléfono, el cajero desde la caja) se serializan acá. Sin el bloqueo, los
    // dos leían los mismos ítems impagos y entraban dos ventas por lo mismo.
    const orden = await traerOrdenEditable(tx, input.storeId, input.orderId, { bloquear: true });

    const impagos = await tx.select().from(orderItems)
      .where(and(
        eq(orderItems.orderId, orden.id),
        isNull(orderItems.saleId),
        isNull(orderItems.voidedAt),
      ));
    if (impagos.length === 0) throw new Error("ORDEN_SIN_ITEMS");

    const aCobrar = input.itemIds?.length
      ? impagos.filter((i: { id: number }) => input.itemIds!.includes(i.id))
      : impagos;
    if (aCobrar.length === 0) throw new Error("ITEMS_NO_ENCONTRADOS");

    const totalEnLaCuenta = aCobrar.reduce(
      (acc: number, i: { quantity: number; unitPrice: number }) => acc + i.quantity * i.unitPrice,
      0,
    );

    // Las líneas de ítem libre comparten variante pero no nombre ni precio:
    // cada una va sola a la venta, con lo que se escribió en la mesa.
    const [varLibre] = await tx.select({ id: productVariants.id })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(eq(products.storeId, input.storeId), eq(products.uid, UID_ITEM_LIBRE)))
      .limit(1);
    const esLibre = (i: { variantId: number }) => varLibre != null && i.variantId === varLibre.id;

    // El resto se agrupa por variante: dos pedidos de la misma milanesa son una
    // línea de dos unidades en la venta, como en cualquier venta de mostrador.
    const porVariante = new Map<number, number>();
    for (const i of aCobrar) {
      if (esLibre(i)) continue;
      porVariante.set(i.variantId, (porVariante.get(i.variantId) ?? 0) + i.quantity);
    }
    const lineasLibres = aCobrar.filter(esLibre).map(
      (i: { variantId: number; quantity: number; nameSnapshot: string; unitPrice: number }) => ({
        variantId: i.variantId,
        quantity: i.quantity,
        libre: { nombre: i.nameSnapshot, precio: i.unitPrice },
      }),
    );

    // El createSale de siempre, sin modificar: resuelve precios contra el
    // catálogo, descuenta stock donde corresponde, arma la cuenta corriente y
    // exige caja abierta. Corre como savepoint dentro de esta transacción.
    // La venta se le acredita al mozo de la mesa y la anota quien cobra: la
    // misma separación que el mostrador entre `sellerId` y `registeredBy`. Si
    // el mozo ya no está activo (lo dieron de baja con la mesa abierta),
    // createSale lo rechazaría y la mesa quedaría sin poder cobrarse: en ese
    // caso se acredita a quien cobra.
    const [mozo] = await tx.select({ id: user.id }).from(user)
      .where(and(
        eq(user.id, orden.waiterId),
        eq(user.storeId, input.storeId),
        or(isNull(user.banned), eq(user.banned, false)),
      ));
    const sellerId = mozo ? orden.waiterId : input.userId;

    const sale = await createSale(tx, {
      storeId: input.storeId,
      sellerId,
      registeredBy: input.userId,
      paymentMethod: input.pagos ? undefined : input.paymentMethod,
      pagos: input.pagos,
      clientId: input.clientId,
      saleDiscount: input.saleDiscount,
      orderId: orden.id,
      uid,
      moneda: input.moneda,
      items: [...[...porVariante].map(([variantId, quantity]) => ({ variantId, quantity })), ...lineasLibres],
    }, {
      // Lo de la mesa ya se sirvió: si el stock cargado no alcanza, se cobra
      // igual y el dueño recibe el aviso. Ver OpcionesDeVenta.
      permitirStockNegativo: true,
    });

    // El uid ya se buscó para esta orden arriba. Si createSale igual devolvió
    // una venta existente, el uid es de otra orden: estampar los ítems con esa
    // venta los daría por pagados con plata de otra mesa.
    if (sale.duplicada) throw new Error("UID_REPETIDO");

    // `saleId IS NULL` además del bloqueo: si algún camino se saltea el FOR
    // UPDATE, un ítem nunca queda pagado por dos ventas.
    const estampados = await tx.update(orderItems)
      .set({ saleId: sale.id })
      .where(and(
        inArray(orderItems.id, aCobrar.map((i: { id: number }) => i.id)),
        isNull(orderItems.saleId),
      ))
      .returning({ id: orderItems.id });
    if (estampados.length !== aCobrar.length) throw new Error("ITEMS_YA_COBRADOS");

    const [restantes] = await tx
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(orderItems)
      .where(and(
        eq(orderItems.orderId, orden.id),
        isNull(orderItems.saleId),
        isNull(orderItems.voidedAt),
      ));
    const parcial = (restantes?.n ?? 0) > 0;

    const [ordenFinal] = await tx.update(orders)
      .set(parcial ? { status: "a_cobrar" } : { status: "pagada", closedAt: new Date() })
      .where(eq(orders.id, orden.id))
      .returning();

    // Sin descuento general, la cuenta impresa y lo cobrado deberían coincidir.
    // Si no coinciden, alguien editó el precio con la mesa abierta.
    const esperado = Math.round((totalEnLaCuenta - (sale.discountAmount ?? 0)) * 100) / 100;
    const avisoDePrecio = esperado !== sale.total
      ? { totalEnLaCuenta: esperado, totalCobrado: sale.total }
      : undefined;

    return { sale, orden: ordenFinal, parcial, avisoDePrecio };
  });
}

// ---- lecturas ----

export type OrdenViva = {
  id: number;
  waiterId: string;
  /** Nombre del mozo, para la tarjeta de la mesa. */
  mozo: string | null;
  status: Order["status"];
  total: number;
  openedAt: Date;
  guests: number | null;
  tableId: number | null;
  /** null en las órdenes de mostrador, que no tienen mesa. */
  tableName: string | null;
  sector: string | null;
};

/** Órdenes vivas de la tienda, con su mesa. Es lo que muestra el salón. */
export async function listarOrdenesAbiertas(db: any, storeId: number): Promise<OrdenViva[]> {
  return db
    .select({
      id: orders.id,
      status: orders.status,
      total: orders.total,
      openedAt: orders.openedAt,
      guests: orders.guests,
      tableId: orders.tableId,
      tableName: diningTables.name,
      sector: diningTables.sector,
      waiterId: orders.waiterId,
      mozo: user.name,
    })
    .from(orders)
    .leftJoin(diningTables, eq(orders.tableId, diningTables.id))
    .leftJoin(user, eq(orders.waiterId, user.id))
    .where(and(eq(orders.storeId, storeId), inArray(orders.status, [...EDITABLES])))
    .orderBy(orders.openedAt);
}

export async function getOrden(db: any, storeId: number, orderId: number) {
  const [orden] = await db.select().from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)));
  if (!orden) return null;

  const items = await db.select().from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(orderItems.createdAt, orderItems.id);

  const [mesa] = orden.tableId
    ? await db.select().from(diningTables).where(eq(diningTables.id, orden.tableId))
    : [null];

  return { orden, items, mesa };
}

export type MesaConOrden = { mesa: DiningTable; orden: OrdenViva | null };

/** Mesas activas de la tienda, con la orden viva de cada una si la hay. */
export async function listarMesas(db: any, storeId: number): Promise<MesaConOrden[]> {
  const mesas: DiningTable[] = await db.select().from(diningTables)
    .where(and(eq(diningTables.storeId, storeId), eq(diningTables.active, true)))
    .orderBy(diningTables.sector, diningTables.name);

  const abiertas = await listarOrdenesAbiertas(db, storeId);
  const porMesa = new Map<number, OrdenViva>(
    abiertas.flatMap((o) => (o.tableId != null ? [[o.tableId, o] as const] : [])),
  );

  return mesas.map((m) => ({ mesa: m, orden: porMesa.get(m.id) ?? null }));
}

export async function crearMesa(
  db: any,
  input: { storeId: number; name: string; sector?: string; capacity?: number | null },
) {
  if (!input.name.trim()) throw new Error("EMPTY_NAME");
  try {
    const [mesa] = await db.insert(diningTables).values({
      storeId: input.storeId,
      name: input.name.trim(),
      sector: input.sector?.trim() || "Salón",
      capacity: input.capacity ?? null,
    }).returning();
    return mesa;
  } catch (err) {
    if (codigoDe(err) === PG_UNIQUE_VIOLATION) throw new Error("MESA_DUPLICADA");
    throw err;
  }
}

/** Ventas de una orden, para el detalle y para dividir la cuenta. */
export async function ventasDeOrden(db: any, storeId: number, orderId: number) {
  // Sin las anuladas: el panel «Ya cobrado» las sumaba como plata que entró.
  return db.select().from(sales)
    .where(and(eq(sales.orderId, orderId), eq(sales.storeId, storeId), eq(sales.voided, false)))
    .orderBy(sales.id);
}

/**
 * Si lo pedido de esta variante en la mesa supera el stock cargado, cuánto
 * hay. null si alcanza o si el producto no lleva stock.
 *
 * Es un aviso y no un bloqueo: el stock del sistema rara vez coincide con la
 * cava a mitad de servicio, y quien sabe si queda una botella es el mozo que
 * la tiene en la mano. Pero tiene que saberlo antes de servirla, no al cobrar.
 */
export async function faltaStock(
  db: any,
  input: { storeId: number; orderId: number; variantId: number },
): Promise<{ disponible: number; pedido: number; nombre: string } | null> {
  const [v] = await db.select({
    stock: productVariants.stock, tracksStock: products.tracksStock,
    producto: products.name, variante: productVariants.name,
  })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(eq(productVariants.id, input.variantId), eq(productVariants.storeId, input.storeId)));
  if (!v || v.tracksStock === false) return null;

  const [fila] = await db
    .select({ pedido: sql<number>`coalesce(sum(${orderItems.quantity}), 0)`.mapWith(Number) })
    .from(orderItems)
    .where(and(
      eq(orderItems.orderId, input.orderId),
      eq(orderItems.storeId, input.storeId),
      eq(orderItems.variantId, input.variantId),
      isNull(orderItems.saleId),
      isNull(orderItems.voidedAt),
    ));
  const pedido = fila?.pedido ?? 0;
  const nombre = v.variante ? `${v.producto} — ${v.variante}` : v.producto;
  return pedido > v.stock ? { disponible: v.stock, pedido, nombre } : null;
}

/**
 * Pasa la mesa a otro mozo: cambio de turno, o una mesa que se reparte. Solo a
 * un usuario activo de la misma tienda, igual que createSale con `sellerId`:
 * es a quien se le va a acreditar la venta.
 */
export async function transferirMozo(
  db: any,
  input: { storeId: number; orderId: number; waiterId: string },
): Promise<Order> {
  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId, { bloquear: true });
    const [mozo] = await tx.select({ id: user.id, banned: user.banned }).from(user)
      .where(and(eq(user.id, input.waiterId), eq(user.storeId, input.storeId)));
    if (!mozo || mozo.banned) throw new Error("MOZO_INVALIDO");
    const [orden] = await tx.update(orders)
      .set({ waiterId: input.waiterId })
      .where(eq(orders.id, input.orderId))
      .returning();
    return orden;
  });
}

/**
 * Pasa la orden a otra mesa: la mesa de la barra que se mudó al salón, o la de
 * la vereda que entró por el frío. Se mueve todo —ítems, cocina, pagos
 * parciales— porque es la misma orden; solo cambia dónde está sentada.
 *
 * La mesa destino tiene que estar libre: lo garantiza el mismo índice único
 * parcial que impide abrir dos órdenes en una mesa. Unir dos mesas ocupadas es
 * otra operación.
 */
export async function moverOrden(
  db: any,
  input: { storeId: number; orderId: number; tableId: number },
): Promise<Order> {
  try {
    return await db.transaction(async (tx: any) => {
      const orden = await traerOrdenEditable(tx, input.storeId, input.orderId, { bloquear: true });
      if (orden.tableId === input.tableId) return orden;

      const [mesa] = await tx.select({ id: diningTables.id, active: diningTables.active })
        .from(diningTables)
        .where(and(eq(diningTables.id, input.tableId), eq(diningTables.storeId, input.storeId)));
      if (!mesa) throw new Error("MESA_NO_ENCONTRADA");
      if (!mesa.active) throw new Error("MESA_INACTIVA");

      const [movida] = await tx.update(orders)
        .set({ tableId: input.tableId })
        .where(eq(orders.id, input.orderId))
        .returning();
      return movida;
    });
  } catch (err) {
    if (codigoDe(err) === PG_UNIQUE_VIOLATION) throw new Error("MESA_YA_OCUPADA");
    throw err;
  }
}

/** Usuarios activos de la tienda: a quién se le puede pasar una mesa. */
export async function mozosDisponibles(
  db: any,
  storeId: number,
): Promise<{ id: string; name: string }[]> {
  return db.select({ id: user.id, name: user.name }).from(user)
    .where(and(eq(user.storeId, storeId), or(isNull(user.banned), eq(user.banned, false))))
    .orderBy(user.name);
}

// ---- administrar mesas ----

export type MesaParaAdministrar = {
  mesa: DiningTable;
  /** Tiene una orden viva ahora mismo. */
  ocupada: boolean;
  /** Alguna vez tuvo una orden: no se puede borrar sin perder historia. */
  usada: boolean;
};

/**
 * Todas las mesas del local, activas o no, para la pantalla de Mesas. El salón
 * usa listarMesas, que solo trae las activas.
 */
export async function mesasParaAdministrar(db: any, storeId: number): Promise<MesaParaAdministrar[]> {
  const mesas: DiningTable[] = await db.select().from(diningTables)
    .where(eq(diningTables.storeId, storeId))
    .orderBy(diningTables.sector, diningTables.name);
  const usos = await db
    .select({
      tableId: orders.tableId,
      vivas: sql<number>`count(*) filter (where ${orders.status} in ('abierta', 'a_cobrar'))`.mapWith(Number),
    })
    .from(orders)
    .where(and(eq(orders.storeId, storeId), isNotNull(orders.tableId)))
    .groupBy(orders.tableId);
  const porMesa = new Map<number, number>(usos.map((u: { tableId: number; vivas: number }) => [u.tableId, u.vivas]));
  return mesas.map((mesa) => ({
    mesa,
    ocupada: (porMesa.get(mesa.id) ?? 0) > 0,
    usada: porMesa.has(mesa.id),
  }));
}

/** Nombre, sector y lugares. El nombre sigue siendo único dentro del sector. */
export async function editarMesa(
  db: any,
  input: { storeId: number; tableId: number; name: string; sector?: string; capacity?: number | null },
): Promise<DiningTable> {
  if (!input.name.trim()) throw new Error("EMPTY_NAME");
  if (input.capacity != null && (!Number.isInteger(input.capacity) || input.capacity < 1)) {
    throw new Error("INVALID_QUANTITY");
  }
  try {
    const [mesa] = await db.update(diningTables)
      .set({
        name: input.name.trim(),
        sector: input.sector?.trim() || "Salón",
        capacity: input.capacity ?? null,
      })
      .where(and(eq(diningTables.id, input.tableId), eq(diningTables.storeId, input.storeId)))
      .returning();
    if (!mesa) throw new Error("MESA_NO_ENCONTRADA");
    return mesa;
  } catch (err) {
    if (codigoDe(err) === PG_UNIQUE_VIOLATION) throw new Error("MESA_DUPLICADA");
    throw err;
  }
}

/**
 * Desactivar saca la mesa del salón y del plano sin perder las ventas que se
 * hicieron en ella: la mesa de la vereda que se guarda en invierno. Una mesa
 * con gente sentada no se desactiva.
 */
export async function cambiarMesaActiva(
  db: any,
  input: { storeId: number; tableId: number; activa: boolean },
): Promise<DiningTable> {
  return db.transaction(async (tx: any) => {
    if (!input.activa) {
      const [viva] = await tx.select({ id: orders.id }).from(orders)
        .where(and(
          eq(orders.storeId, input.storeId),
          eq(orders.tableId, input.tableId),
          inArray(orders.status, [...EDITABLES]),
        ))
        .limit(1);
      if (viva) throw new Error("MESA_OCUPADA");
    }
    const [mesa] = await tx.update(diningTables)
      .set({ active: input.activa })
      .where(and(eq(diningTables.id, input.tableId), eq(diningTables.storeId, input.storeId)))
      .returning();
    if (!mesa) throw new Error("MESA_NO_ENCONTRADA");
    return mesa;
  });
}

/**
 * Borra una mesa que nunca se usó: la que se cargó por error. Una que ya tuvo
 * órdenes se desactiva, porque borrarla dejaría ventas apuntando a la nada.
 */
export async function borrarMesa(db: any, input: { storeId: number; tableId: number }): Promise<void> {
  await db.transaction(async (tx: any) => {
    const [usada] = await tx.select({ id: orders.id }).from(orders)
      .where(and(eq(orders.storeId, input.storeId), eq(orders.tableId, input.tableId)))
      .limit(1);
    if (usada) throw new Error("MESA_CON_HISTORIAL");
    const borradas = await tx.delete(diningTables)
      .where(and(eq(diningTables.id, input.tableId), eq(diningTables.storeId, input.storeId)))
      .returning({ id: diningTables.id });
    if (borradas.length === 0) throw new Error("MESA_NO_ENCONTRADA");
  });
}

// ---- carta del salón y carga en tanda ----

/** Lo más que se agrega de una vez: una mesa grande, no una planilla. */
const MAX_LINEAS_POR_TANDA = 50;

/**
 * Agrega varias líneas de una vez, en una sola transacción.
 *
 * Es lo que hace la bandeja de la comanda: el mozo toca dos milanesas, una
 * ensalada y tres cocas, y recién ahí confirma. Antes cada toque era un viaje
 * al servidor y, con el wifi del salón, el mozo esperaba en cada plato. Todo o
 * nada: si un plato se agotó mientras tanto, no entra ninguno y el mozo ve cuál.
 */
export async function agregarItems(
  db: any,
  input: { storeId: number; orderId: number; items: { variantId: number; quantity: number }[] },
): Promise<Order> {
  if (input.items.length === 0 || input.items.length > MAX_LINEAS_POR_TANDA) throw new Error("INVALID_QUANTITY");
  for (const i of input.items) {
    if (!Number.isInteger(i.variantId) || !Number.isInteger(i.quantity) || i.quantity <= 0 || i.quantity > 99) {
      throw new Error("INVALID_QUANTITY");
    }
  }

  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);

    const ids = [...new Set(input.items.map((i) => i.variantId))];
    const variantes = await tx
      .select({
        id: productVariants.id,
        variantName: productVariants.name,
        productName: products.name,
        price: productVariants.price,
        basePrice: products.basePrice,
        soldOutOn: products.soldOutOn,
        productUid: products.uid,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(eq(productVariants.storeId, input.storeId), inArray(productVariants.id, ids)));
    const porId = new Map<number, (typeof variantes)[number]>(variantes.map((v: { id: number }) => [v.id, v]));
    if (porId.size !== ids.length) throw new Error("VARIANT_NOT_FOUND");
    if (variantes.some((v: { productUid: string | null }) => v.productUid === UID_ITEM_LIBRE)) {
      throw new Error("ITEM_LIBRE_INVALIDO");
    }

    const hoy = diaOperativo();
    const agotado = variantes.find((v: { soldOutOn: string | null }) => v.soldOutOn === hoy);
    if (agotado) {
      throw Object.assign(new Error("PRODUCTO_AGOTADO"), { producto: agotado.productName as string });
    }

    // La misma variante dos veces en la bandeja es una sola línea: así la ve
    // la cocina («3 cocas», no «1 coca, 2 cocas»).
    const cantidades = new Map<number, number>();
    for (const i of input.items) cantidades.set(i.variantId, (cantidades.get(i.variantId) ?? 0) + i.quantity);

    await tx.insert(orderItems).values([...cantidades].map(([variantId, quantity]) => {
      const v = porId.get(variantId)!;
      return {
        orderId: input.orderId,
        storeId: input.storeId,
        variantId,
        quantity,
        unitPrice: v.price ?? v.basePrice,
        nameSnapshot: v.variantName ? `${v.productName} — ${v.variantName}` : v.productName,
      };
    }));

    return recalcularTotales(tx, input.orderId);
  });
}

/**
 * Ítem libre en la mesa: lo que no está en la carta («Descorche», «Torta de
 * cumpleaños»), con nombre, precio y cantidad escritos por el mozo. Va en su
 * propia línea —nunca se junta con otra— y al cobrar pasa a la venta con ese
 * nombre y ese precio (ver pagarOrden). No tiene estación: no va a la cocina.
 */
export async function agregarItemLibre(
  db: any,
  input: { storeId: number; orderId: number; nombre: string; precio: number; quantity: number },
): Promise<Order> {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0 || input.quantity > 99) {
    throw new Error("INVALID_QUANTITY");
  }
  const libre = validarLibre({ nombre: input.nombre, precio: input.precio });
  const variantId = await varianteItemLibre(db, input.storeId);

  return db.transaction(async (tx: any) => {
    await traerOrdenEditable(tx, input.storeId, input.orderId);
    await tx.insert(orderItems).values({
      orderId: input.orderId,
      storeId: input.storeId,
      variantId,
      quantity: input.quantity,
      unitPrice: libre.precio,
      nameSnapshot: libre.nombre,
    });
    return recalcularTotales(tx, input.orderId);
  });
}

export type PlatoDeLaCarta = {
  variantId: number;
  nombre: string;
  precio: number;
  categoria: string;
  agotado: boolean;
};

/**
 * La carta para tocar en la comanda, agrupable por categoría. Una carta de
 * restaurante son decenas o pocos cientos de platos: viaja entera y el filtro
 * por categoría es local, sin ir al servidor en cada toque.
 */
export async function cartaDelSalon(db: any, storeId: number): Promise<PlatoDeLaCarta[]> {
  const hoy = diaOperativo();
  const filas = await db
    .select({
      variantId: productVariants.id,
      productName: products.name,
      variantName: productVariants.name,
      price: productVariants.price,
      basePrice: products.basePrice,
      category: products.category,
      soldOutOn: products.soldOutOn,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(
      eq(productVariants.storeId, storeId),
      eq(products.active, true),
      eq(productVariants.active, true),
    ))
    .orderBy(products.category, products.name, productVariants.name);
  return filas.map((f: {
    variantId: number; productName: string; variantName: string; price: number | null;
    basePrice: number; category: string | null; soldOutOn: string | null;
  }) => ({
    variantId: f.variantId,
    nombre: f.variantName ? `${f.productName} — ${f.variantName}` : f.productName,
    precio: f.price ?? f.basePrice,
    categoria: f.category?.trim() || "Otros",
    agotado: f.soldOutOn === hoy,
  }));
}
