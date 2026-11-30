import { eq, sql } from "drizzle-orm";
import { productVariants, stockMovements } from "@/db/schema";
import { marcarParaSincronizar } from "@/domain/sync-pendiente";

type Tx = Parameters<Parameters<import("@/db").Db["transaction"]>[0]>[0] | any;

export type StockMovementInput = {
  variantId: number;
  storeId: number; // guardia de tienda: no permite mover stock de otra tienda
  type: "venta" | "reposicion" | "ajuste" | "anulacion" | "venta_externa";
  quantity: number; // con signo
  /**
   * Quién movió la mercadería. Null SOLO para lo que viene de otra plataforma
   * (ver src/domain/sync-stock.ts), y entonces `externalRef` es obligatorio:
   * el libro tiene que poder decir siempre de dónde salió cada movimiento.
   */
  userId: string | null;
  saleId?: number;
  reason?: string;
  /** "tiendanube:123456": la orden externa que originó el movimiento. */
  externalRef?: string;
  /**
   * Deja que el stock quede negativo. SOLO para el replay de ventas hechas sin
   * conexión (src/domain/sales-replay.ts): esa mercadería ya salió del local y
   * ya se cobró, así que rechazar el movimiento no devuelve las unidades — solo
   * borra el registro de que se vendieron. El negativo queda visible a
   * propósito para que el dueño lo corrija con un ajuste.
   *
   * El camino online NUNCA lo usa: ahí el guard `>= 0` es lo que impide
   * sobrevender.
   */
  permitirNegativo?: boolean;
};

/** Devuelve el stock resultante de la variante. */
export async function applyStockMovement(tx: Tx, input: StockMovementInput): Promise<number> {
  if (input.userId == null && !input.externalRef) throw new Error("MOVIMIENTO_SIN_ORIGEN");
  // UPDATE condicional: solo aplica si el stock resultante es >= 0 Y la variante
  // pertenece a la tienda. Atómico frente a concurrencia (no sobrevende) y
  // defensa contra tocar stock de otra tienda por id.
  // La guarda solo frena lo que RESTA. Un movimiento que suma (reposición,
  // anulación, ajuste hacia arriba) siempre entra: con el stock en negativo
  // —una venta offline o de otra plataforma que se vendió sin stock—, rechazar
  // la reposición dejaba al dueño sin forma de corregirlo.
  const guardaDeStock = input.permitirNegativo || input.quantity >= 0
    ? sql``
    : sql` AND ${productVariants.stock} + ${input.quantity} >= 0`;

  const updated = await tx
    .update(productVariants)
    .set({ stock: sql`${productVariants.stock} + ${input.quantity}` })
    .where(sql`${productVariants.id} = ${input.variantId} AND ${productVariants.storeId} = ${input.storeId}${guardaDeStock}`)
    .returning({ stock: productVariants.stock });

  if (updated.length === 0) {
    // Sin la guarda de stock, cero filas solo puede significar que la variante
    // no existe o es de otra tienda: decirlo así evita un mensaje de "stock
    // insuficiente" que mandaría a mirar el lugar equivocado.
    throw new Error(input.permitirNegativo || input.quantity >= 0 ? "VARIANT_NOT_FOUND" : "INSUFFICIENT_STOCK");
  }

  await tx.insert(stockMovements).values({
    variantId: input.variantId,
    type: input.type,
    quantity: input.quantity,
    userId: input.userId,
    saleId: input.saleId,
    reason: input.reason,
    externalRef: input.externalRef,
  });

  // El pendiente para las plataformas va en la misma transacción que el
  // movimiento: si esto vuelve atrás, no queda un empuje de un stock que no
  // existió.
  await marcarParaSincronizar(tx, input.storeId, [input.variantId]);

  return updated[0].stock;
}
