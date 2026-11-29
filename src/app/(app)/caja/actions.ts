"use server";
import { db } from "@/db";
import { requireStore, requireStoreOwner } from "@/lib/session";
import { openCashSession, closeCashSession, getOpenSession, createCashMovement } from "@/domain/cash";
import { UMBRAL_DIFERENCIA_CON_MOTIVO, type MesaAbiertaAlCerrar } from "@/domain/cierre-reglas";
import { money } from "@/lib/format";
import { revalidatePath } from "next/cache";

const MOVEMENT_ERRORS: Record<string, string> = {
  INVALID_AMOUNT: "Monto inválido",
  EMPTY_DESCRIPTION: "Escribí una descripción",
  NO_OPEN_SESSION: "No hay caja abierta",
  RUBRO_NO_ENCONTRADO: "Ese rubro no existe",
  RUBRO_INACTIVO: "Ese rubro está desactivado",
};

async function recordMovement(
  kind: "gasto" | "egreso", storeId: number, userId: string, amount: number, description: string,
  rubroId: number | null = null,
) {
  const open = await getOpenSession(db, storeId);
  if (!open) return { error: "No hay caja abierta" };
  try {
    await createCashMovement(db, { storeId, sessionId: open.id, kind, amount, description, userId, rubroId });
  } catch (e) {
    return { error: (e instanceof Error && MOVEMENT_ERRORS[e.message]) || "No se pudo registrar" };
  }
  revalidatePath("/caja");
  return { ok: true as const };
}

// Gasto: compra/pago operativo. Lo puede cargar cualquier usuario de la tienda.
export async function addGasto(amount: number, description: string, rubroId?: number | null) {
  const { id, storeId } = await requireStore();
  const rubro = rubroId == null || rubroId === 0 ? null : Number(rubroId);
  return recordMovement("gasto", storeId, id, amount, description, Number.isInteger(rubro) ? rubro : null);
}

// Egreso: retiro de efectivo. Solo dueño.
export async function addEgreso(amount: number, description: string) {
  const { id, storeId } = await requireStoreOwner();
  return recordMovement("egreso", storeId, id, amount, description);
}

export async function openSession(openingCash: number, openingUsd = 0) {
  const { id, storeId } = await requireStore();
  if (openingCash < 0) return { error: "Monto inválido" };
  if (!Number.isFinite(openingUsd) || openingUsd < 0) return { error: "Monto en dólares inválido" };
  try {
    await openCashSession(db, { storeId, userId: id, openingCash, openingUsd });
  } catch {
    return { error: "Ya hay una caja abierta" };
  }
  revalidatePath("/caja"); revalidatePath("/vender");
  return { ok: true };
}

export async function closeSession(
  countedCash: number, notes: string, confirmarMesasAbiertas = false,
  /** Billetes de dólar contados. Ausente si la caja no tuvo dólares. */
  countedUsd?: number,
) {
  const { id, storeId } = await requireStore();
  if (!Number.isFinite(countedCash) || countedCash < 0) return { error: "Monto inválido" };
  if (countedUsd !== undefined && (!Number.isFinite(countedUsd) || countedUsd < 0)) {
    return { error: "Monto en dólares inválido" };
  }
  const open = await getOpenSession(db, storeId);
  if (!open) return { error: "No hay caja abierta" };
  let closed;
  try {
    closed = await closeCashSession(db, {
      storeId, sessionId: open.id, userId: id, countedCash, notes: notes || undefined,
      confirmarMesasAbiertas: confirmarMesasAbiertas === true,
      countedUsd,
    });
  } catch (e) {
    const codigo = e instanceof Error ? e.message : "";
    if (codigo === "SESSION_NOT_OPEN") return { error: "La caja ya fue cerrada" };
    if (codigo === "MESAS_ABIERTAS") {
      const mesas = (e as Error & { mesas: MesaAbiertaAlCerrar[] }).mesas;
      return {
        error: mesas.length === 1 ? "Hay una mesa abierta." : `Hay ${mesas.length} mesas abiertas.`,
        mesasAbiertas: mesas,
      };
    }
    if (codigo === "FALTA_CONTEO_USD") {
      return { error: "La caja tuvo dólares: contalos y anotá cuántos hay.", pedirDolares: true as const };
    }
    if (codigo === "DIFERENCIA_SIN_MOTIVO") {
      const { diferencia, diferenciaUsd } = e as Error & { diferencia: number; diferenciaUsd?: number | null };
      if (diferenciaUsd != null && Math.abs(diferencia) < UMBRAL_DIFERENCIA_CON_MOTIVO) {
        return {
          error: `Los dólares ${diferenciaUsd < 0 ? "tienen un faltante" : "tienen un sobrante"} de ${money(Math.abs(diferenciaUsd), "USD")}. Anotá el motivo en Notas para cerrar.`,
          pedirMotivo: true as const,
        };
      }
      return {
        error: `La caja ${diferencia < 0 ? "tiene un faltante" : "tiene un sobrante"} de ${money(Math.abs(diferencia))}. Anotá el motivo en Notas para cerrar.`,
        pedirMotivo: true as const,
      };
    }
    return { error: "No se pudo cerrar la caja" };
  }
  revalidatePath("/caja"); revalidatePath("/vender");
  // El id vuelve para poder ofrecer la descarga del cierre sin otra consulta.
  return {
    ok: true as const, sessionId: closed.id, expectedCash: closed.expectedCash, difference: closed.difference,
    expectedUsd: closed.expectedUsd, countedUsd: closed.countedUsd, differenceUsd: closed.differenceUsd,
  };
}
