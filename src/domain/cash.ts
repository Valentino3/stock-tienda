import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  cashMovements, cashSessions, clientAccountMovements, diningTables, orders, sales, salePayments,
  type CashMovement, type CashSession,
} from "@/db/schema";
import { MOTIVO_MIN } from "@/domain/clients";
import { validarRubro } from "@/domain/gastos";
import {
  UMBRAL_DIFERENCIA_CON_MOTIVO, UMBRAL_DIFERENCIA_USD_CON_MOTIVO, type MesaAbiertaAlCerrar,
} from "@/domain/cierre-reglas";

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Los movimientos de cuenta corriente que metieron billetes en el cajón de una
 * caja: cobros y créditos en efectivo, NO anulados.
 *
 * Es la única definición. La usan el cierre (`closeCashSession`), la hoja
 * impresa y la pantalla de la caja; si cada uno la escribiera a mano, el
 * primero que se olvide de `voided` hace que la pantalla y el arqueo digan dos
 * números distintos, y un cobro anulado siga sumando al esperado.
 *
 * El filtro por `method` es redundante con la invariante de la columna
 * (`cashSessionId` solo se completa si el movimiento fue en efectivo). Va
 * igual, como segunda guarda: mismo criterio de cinturón-y-tirantes que usa
 * openCashSession con su pre-check más el índice único.
 */
export function efectivoDeCuentaEnCaja(sessionId: number) {
  return and(
    eq(clientAccountMovements.cashSessionId, sessionId),
    eq(clientAccountMovements.method, "efectivo"),
    inArray(clientAccountMovements.type, ["pago", "credito"]),
    eq(clientAccountMovements.voided, false),
  );
}

export async function getOpenSession(db: any, storeId: number): Promise<CashSession | null> {
  const rows = await db.select().from(cashSessions)
    .where(and(eq(cashSessions.storeId, storeId), isNull(cashSessions.closedAt))).limit(1);
  return rows[0] ?? null;
}

// Registra una salida de efectivo (gasto o egreso) contra la caja abierta.
// Ambos tipos restan del efectivo esperado al cerrar (ver closeCashSession).
export async function createCashMovement(
  db: any,
  input: {
    storeId: number; sessionId: number; kind: "gasto" | "egreso"; amount: number; description: string; userId: string;
    /** Solo para un gasto: en qué se gastó. Un egreso no es un gasto del local. */
    rubroId?: number | null;
  }
): Promise<CashMovement> {
  if (!(input.amount > 0)) throw new Error("INVALID_AMOUNT");
  if (!input.description.trim()) throw new Error("EMPTY_DESCRIPTION");
  const rubroId = input.kind === "gasto" ? input.rubroId ?? null : null;
  if (rubroId != null) await validarRubro(db, input.storeId, rubroId);
  const session = await getOpenSession(db, input.storeId);
  if (!session || session.id !== input.sessionId) throw new Error("NO_OPEN_SESSION");
  const [row] = await db.insert(cashMovements).values({
    cashSessionId: input.sessionId,
    kind: input.kind,
    amount: round2(input.amount),
    description: input.description.trim(),
    rubroId,
    createdBy: input.userId,
  }).returning();
  return row;
}

export async function getSessionCashMovements(db: any, sessionId: number): Promise<CashMovement[]> {
  return db.select().from(cashMovements)
    .where(eq(cashMovements.cashSessionId, sessionId))
    .orderBy(desc(cashMovements.createdAt));
}

// Código de error de Postgres (y PGlite) para violación de restricción
// unique/exclusion, incluyendo índices únicos parciales.
const PG_UNIQUE_VIOLATION = "23505";

export async function openCashSession(
  db: any,
  input: {
    storeId: number; userId: string; openingCash: number;
    /** Billetes de dólar con los que arranca la caja. Ausente = 0, lo de siempre. */
    openingUsd?: number;
  },
): Promise<CashSession> {
  const openingUsd = input.openingUsd ?? 0;
  if (!Number.isFinite(openingUsd) || openingUsd < 0) throw new Error("MONTO_INVALIDO");
  if (await getOpenSession(db, input.storeId)) throw new Error("SESSION_ALREADY_OPEN");
  try {
    const [s] = await db.insert(cashSessions)
      .values({
        storeId: input.storeId, openedBy: input.userId, openingCash: round2(input.openingCash),
        openingUsd: round2(openingUsd),
      })
      .returning();
    return s;
  } catch (err: any) {
    // Guarda de última instancia contra la carrera check-then-insert: si dos
    // llamadas concurrentes pasan el pre-check de arriba, el índice único
    // parcial `cash_sessions_one_open_idx` (ver schema.ts) rechaza la
    // segunda inserción a nivel de DB. Drizzle envuelve el error real del
    // driver (con el `code` de Postgres) en `err.cause`, así que hay que
    // mirar tanto `err` como `err.cause`.
    const code = err?.code ?? err?.cause?.code;
    const message = String(err?.message ?? err?.cause?.message ?? err ?? "");
    if (code === PG_UNIQUE_VIOLATION || /cash_sessions_one_open_idx/.test(message)) {
      throw new Error("SESSION_ALREADY_OPEN");
    }
    throw err;
  }
}

export async function closeCashSession(
  db: any,
  input: {
    storeId: number; sessionId: number; userId: string; countedCash: number; notes?: string;
    /**
     * Billetes de dólar contados. Obligatorio solo si la caja tuvo dólares
     * (apertura o cobros): una caja que nunca los vio cierra como siempre.
     */
    countedUsd?: number;
    /**
     * Quien cierra vio las mesas abiertas y cierra igual: se van a cobrar en
     * la caja siguiente. Sin esto, cerrar con mesas abiertas se rechaza.
     */
    confirmarMesasAbiertas?: boolean;
  }
): Promise<CashSession> {
  if (input.countedUsd !== undefined && (!Number.isFinite(input.countedUsd) || input.countedUsd < 0)) {
    throw new Error("MONTO_INVALIDO");
  }
  return db.transaction(async (tx: any) => {
    // Lock the session row so a concurrent close (or a sale committing
    // between the totals select and the final update) serializes against
    // this transaction — same FOR UPDATE pattern as createSale in sales.ts.
    // Scopeado por tienda: no se cierra la caja de otra tienda por id.
    const [session] = await tx.select().from(cashSessions)
      .where(and(eq(cashSessions.id, input.sessionId), eq(cashSessions.storeId, input.storeId))).for("update");
    if (!session || session.closedAt) throw new Error("SESSION_NOT_OPEN");

    // Una mesa abierta al cerrar se cobra en la caja siguiente: está bien si
    // es la del postre, y está mal si es una mesa que se fue sin pagar y nadie
    // lo notó. Quien cierra la tiene que ver antes.
    if (!input.confirmarMesasAbiertas) {
      const abiertas: MesaAbiertaAlCerrar[] = await tx
        .select({ orderId: orders.id, mesa: diningTables.name, total: orders.total, status: orders.status })
        .from(orders)
        .leftJoin(diningTables, eq(orders.tableId, diningTables.id))
        .where(and(eq(orders.storeId, input.storeId), inArray(orders.status, ["abierta", "a_cobrar"])))
        .orderBy(orders.openedAt);
      if (abiertas.length > 0) throw Object.assign(new Error("MESAS_ABIERTAS"), { mesas: abiertas });
    }

    // Se suma de `sale_payments` y no de `sales.total`: una venta puede
    // haberse cobrado con varios medios, y agrupar por el predominante metería
    // la parte de tarjeta dentro del efectivo esperado. `sales.payment_method`
    // sigue existiendo, pero para mostrar, no para sumar.
    const totals = await tx
      .select({
        method: salePayments.method,
        total: sql<number>`coalesce(sum(${salePayments.amount}), 0)`.mapWith(Number),
      })
      .from(salePayments)
      .innerJoin(sales, eq(salePayments.saleId, sales.id))
      .where(and(eq(sales.cashSessionId, input.sessionId), eq(sales.voided, false)))
      .groupBy(salePayments.method);

    // Gastos + egresos: efectivo que salió de la caja, resta del esperado.
    const [{ out }] = await tx
      .select({ out: sql<number>`coalesce(sum(${cashMovements.amount}), 0)`.mapWith(Number) })
      .from(cashMovements)
      .where(eq(cashMovements.cashSessionId, input.sessionId));

    // Cobros de cuenta corriente en efectivo: plata que entró al cajón sin ser
    // una venta de este turno —un cliente que salda su fiado, una inscripción
    // cobrada por adelantado— y que por eso el `sales` de arriba no ve.
    const [{ inflow }] = await tx
      .select({ inflow: sql<number>`coalesce(sum(${clientAccountMovements.amount}), 0)`.mapWith(Number) })
      .from(clientAccountMovements)
      .where(efectivoDeCuentaEnCaja(input.sessionId));

    const byMethod = Object.fromEntries(totals.map((t: any) => [t.method, t.total]));
    const expectedCash = round2(session.openingCash + (byMethod.efectivo ?? 0) + inflow - out);

    const diferencia = round2(input.countedCash - expectedCash);
    if (Math.abs(diferencia) >= UMBRAL_DIFERENCIA_CON_MOTIVO && (input.notes?.trim().length ?? 0) < MOTIVO_MIN) {
      throw Object.assign(new Error("DIFERENCIA_SIN_MOTIVO"), { diferencia });
    }

    // La caja en dólares, en dólares: apertura más los billetes cobrados. Los
    // pesos de `efectivo_usd` ya quedaron afuera del esperado de arriba, que
    // solo suma `efectivo`.
    const [{ usdCobrado }] = await tx
      .select({ usdCobrado: sql<number>`coalesce(sum(${salePayments.usdAmount}), 0)`.mapWith(Number) })
      .from(salePayments)
      .innerJoin(sales, eq(salePayments.saleId, sales.id))
      .where(and(
        eq(sales.cashSessionId, input.sessionId), eq(sales.voided, false),
        eq(salePayments.method, "efectivo_usd"),
      ));
    const expectedUsd = round2(session.openingUsd + usdCobrado);
    const tuvoDolares = session.openingUsd > 0 || usdCobrado > 0;
    if (tuvoDolares && input.countedUsd === undefined) throw new Error("FALTA_CONTEO_USD");
    const countedUsd = input.countedUsd !== undefined ? round2(input.countedUsd) : null;
    const diferenciaUsd = countedUsd != null ? round2(countedUsd - expectedUsd) : null;
    if (
      diferenciaUsd != null && Math.abs(diferenciaUsd) >= UMBRAL_DIFERENCIA_USD_CON_MOTIVO &&
      (input.notes?.trim().length ?? 0) < MOTIVO_MIN
    ) {
      throw Object.assign(new Error("DIFERENCIA_SIN_MOTIVO"), { diferencia, diferenciaUsd });
    }

    const [closed] = await tx.update(cashSessions)
      .set({
        // El reloj de la base, el mismo que estampa `sales.createdAt`. La hoja
        // de cierre marca como tardía toda venta posterior a esta hora: con el
        // reloj de la app, una venta hecha justo antes de cerrar podía quedar
        // "después" si la base iba apenas adelantada.
        closedAt: sql`now()`,
        closedBy: input.userId,
        expectedCash,
        totalTransfer: round2(byMethod.transferencia ?? 0),
        totalCard: round2(byMethod.tarjeta ?? 0),
        countedCash: round2(input.countedCash),
        difference: diferencia,
        // Null si la caja nunca vio dólares: no hay nada que arquear, y un
        // "esperado 0, contado 0" en cada cierre sería ruido en la hoja.
        expectedUsd: tuvoDolares || countedUsd != null ? expectedUsd : null,
        countedUsd,
        differenceUsd: diferenciaUsd,
        notes: input.notes,
      })
      .where(and(eq(cashSessions.id, input.sessionId), eq(cashSessions.storeId, input.storeId), isNull(cashSessions.closedAt)))
      .returning();
    if (!closed) throw new Error("SESSION_NOT_OPEN");
    return closed;
  });
}
