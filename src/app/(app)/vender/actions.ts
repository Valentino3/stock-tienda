"use server";
import { db } from "@/db";
import { sincronizarDespues } from "@/lib/integraciones/sincronizar";
import { requireStore } from "@/lib/session";
import { varianteItemLibre } from "@/domain/item-libre";
import { createSale, type Discount } from "@/domain/sales";
import { pagoValido, type Pago, type PaymentMethod } from "@/domain/pagos";
import { searchVariants as searchVariantsQuery } from "@/domain/catalog";
import { createClient } from "@/domain/clients";
import { DOC_CUIT, DOC_DNI, normalizarDoc, validarCuit } from "@/domain/fiscal-catalogs";
import { esErrorDeRed } from "@/lib/errores-red";
import { cotizacionVigente } from "@/domain/cotizacion";
import { esMonedaValida, type Moneda } from "@/domain/moneda";

/**
 * Alta rápida de cliente desde la pantalla de venta (para venta a cuenta).
 *
 * Este diálogo tiene UN solo campo fiscal opcional (documento) y el tipo se
 * infiere por el largo. No lleva razón social, domicilio ni condición frente al
 * IVA a propósito: existe porque hay cola en el mostrador, y cargarlo de campos
 * fiscales mataría la razón por la que se construyó. Lo que falte se pide
 * después, al facturar o desde la ficha del cliente.
 */
export async function createClientForSale(name: string, phone?: string, doc?: string) {
  const { storeId } = await requireStore();
  if (!name.trim()) return { error: "Nombre requerido" };

  const docNro = normalizarDoc(doc);
  if (docNro && docNro.length === 11 && !validarCuit(docNro)) {
    return { error: "El CUIT no es válido" };
  }
  if (docNro && docNro.length !== 11 && (docNro.length < 7 || docNro.length > 8)) {
    return { error: "Poné un DNI (7-8 dígitos) o un CUIT (11)" };
  }

  try {
    const c = await createClient(db, {
      storeId, name, phone,
      docNro,
      docTipo: docNro ? (docNro.length === 11 ? DOC_CUIT : DOC_DNI) : null,
    });
    return { ok: true as const, id: c.id, name: c.name };
  } catch {
    return { error: "No se pudo crear el cliente" };
  }
}

// Un descuento es válido si es monto ≥ 0, o porcentaje entre 0 y 100.
function validDiscount(d: Discount | undefined): boolean {
  if (d === undefined) return true;
  if (d.kind !== "amount" && d.kind !== "percent") return false;
  if (typeof d.value !== "number" || Number.isNaN(d.value) || d.value < 0) return false;
  if (d.kind === "percent" && d.value > 100) return false;
  return true;
}

export async function searchVariants(term: string) {
  const { storeId } = await requireStore();
  return searchVariantsQuery(db, storeId, term);
}

const ERROR_MESSAGES: Record<string, string> = {
  NO_OPEN_SESSION: "No hay caja abierta. Abrí la caja antes de vender.",
  INSUFFICIENT_STOCK: "Stock insuficiente para uno de los productos.",
  EMPTY_SALE: "El carrito está vacío.",
  INVALID_QUANTITY: "Cantidad inválida",
  VARIANT_NOT_FOUND: "Producto no encontrado",
  CLIENT_REQUIRED: "Elegí un cliente para la venta a cuenta.",
  CLIENT_NOT_FOUND: "Cliente no encontrado.",
  PAYMENT_INPUT_INVALID: "Pago inválido.",
  INVALID_PAYMENT_METHOD: "Medio de pago inválido.",
  INVALID_PAYMENT_AMOUNT: "Los montos del pago tienen que ser mayores a cero.",
  SELLER_NOT_IN_STORE: "Ese vendedor no es de esta tienda. Recargá la pantalla y elegilo de nuevo.",
  SELLER_INACTIVE: "Ese vendedor está desactivado. Elegí otro.",
  ITEM_LIBRE_INVALIDO: "El ítem libre necesita un nombre y un precio mayor a cero.",
  SIN_COTIZACION: "La tienda no tiene cotización del dólar: cargala en Precios o cobrá en pesos.",
  MONEDA_INVALIDA: "Moneda inválida.",
  PAGO_USD_REQUIERE_DOLARES: "Para cobrar con dólares, elegí Dólares como moneda de la venta.",
  PAGO_USD_SIN_COTIZACION: "La tienda no tiene cotización del dólar: cargala en Precios.",
};

// Un uid válido es el crypto.randomUUID() que arma el carrito en el cliente.
// Se valida el formato para que el índice único no termine indexando basura
// arbitraria mandada a mano.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function submitSale(input: {
  /** Un solo medio por el total. Excluyente con `pagos`. */
  paymentMethod?: PaymentMethod;
  /** Pago dividido: varios medios que tienen que sumar el total. */
  pagos?: Pago[];
  items: {
    variantId: number; quantity: number; discount?: Discount;
    /** Ítem libre: el `variantId` que manda el carrito no importa, lo pone el servidor. */
    libre?: { nombre: string; precio: number };
  }[];
  saleDiscount?: Discount;
  clientId?: number | null;
  // A quién se le acredita la venta. Ausente = quien está operando, que es lo
  // que pasaba siempre. El servidor valida que sea de esta tienda: acá no se
  // le cree al navegador, se le cree a la consulta.
  sellerId?: string;
  // Clave de idempotencia del carrito. El cliente la conserva entre reintentos.
  uid?: string;
  /** Moneda de los papeles. La cotización la pone el servidor, no el navegador. */
  moneda?: Moneda;
}) {
  const { id: operador, storeId } = await requireStore();
  const sellerId = input.sellerId?.trim() || operador;
  const invalid = input.items.some(
    (i) =>
      !Number.isInteger(i.variantId) ||
      !Number.isInteger(i.quantity) ||
      i.quantity <= 0 ||
      !validDiscount(i.discount)
  );
  if (invalid || !validDiscount(input.saleDiscount)) return { error: "Cantidad o descuento inválido" };
  // Se valida en el borde igual que los descuentos: el dominio vuelve a
  // hacerlo, pero acá el mensaje puede ser el que lee el cajero.
  if (input.pagos !== undefined) {
    const pagosInvalidos =
      !Array.isArray(input.pagos) || input.pagos.length === 0 ||
      input.pagos.some((p) => !pagoValido(p));
    if (pagosInvalidos) return { error: "Pago inválido" };
  }
  if (input.uid !== undefined && !UUID_RE.test(input.uid)) return { error: "Identificador de venta inválido" };
  if (input.moneda !== undefined && !esMonedaValida(input.moneda)) return { error: "Moneda inválida" };
  try {
    // Afuera de la transacción de createSale, que solo lee lo guardado: si la
    // fuente es automática y el dato está viejo, este es el fetch que lo
    // renueva. Si la API no responde, se cobra con el último dato.
    if (input.moneda === "USD") await cotizacionVigente(db, storeId);
    // ⚠️ El orden importa: `sellerId` ahora también vive dentro de `input`, así
    // que lo derivado del servidor va DESPUÉS del spread. Con el orden viejo
    // (`{ storeId, sellerId, ...input }`) el cliente pisaba el vendedor ya
    // resuelto y se salteaba el `|| operador`.
    // El ítem libre va sobre la variante interna de ESTA tienda, la resuelva el
    // servidor: el carrito no la conoce, y no se le cree un id que mande.
    const libreId = input.items.some((i) => i.libre) ? await varianteItemLibre(db, storeId) : null;
    const items = input.items.map((i) => (i.libre ? { ...i, variantId: libreId! } : i));
    const sale = await createSale(db, { ...input, items, storeId, sellerId, registeredBy: operador });
    sincronizarDespues(storeId);
    return {
      ok: true as const, saleId: sale.id, total: sale.total, duplicada: sale.duplicada === true,
      moneda: sale.moneda as Moneda, usdRate: sale.usdRate,
    };
  } catch (e) {
    // El total del servidor va en el mensaje: si un precio cambio con el
    // carrito abierto, reintentar a ciegas con el total viejo falla siempre.
    if (e instanceof Error && e.message === "PAYMENT_TOTAL_MISMATCH") {
      const total = (e as Error & { total?: number }).total;
      return {
        error: total != null
          ? `Los pagos no suman el total de la venta ($ ${total.toFixed(2)}). Cambió un precio: volvé a repartir el pago.`
          : "Los pagos no suman el total de la venta.",
      };
    }
    // Un corte de red no dice si la venta entró: puede haberse perdido solo la
    // respuesta. Se marca como reintentable para que el form reuse el uid en
    // vez de armar un carrito nuevo (que sí cobraría dos veces).
    if (esErrorDeRed(e)) {
      return {
        error: "Sin conexión con el servidor. Reintentá: si la venta ya entró, no se va a duplicar.",
        reintentable: true as const,
      };
    }
    const msg = e instanceof Error ? ERROR_MESSAGES[e.message] : undefined;
    return { error: msg ?? "Error al registrar la venta" };
  }
}
