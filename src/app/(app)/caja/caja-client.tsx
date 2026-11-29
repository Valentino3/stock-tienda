"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { StatTile } from "@/components/ui/stat-tile";
import { money, number } from "@/lib/format";
import { useEstadoOffline } from "@/lib/offline/estado";
import { UMBRAL_DIFERENCIA_CON_MOTIVO, type MesaAbiertaAlCerrar } from "@/domain/cierre-reglas";
import { openSession, closeSession, addGasto, addEgreso } from "./actions";

const METHOD_LABEL: Record<string, string> = {
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  tarjeta: "Tarjeta",
  cuenta: "Cuenta",
  efectivo_usd: "Efectivo US$",
};

const MOVEMENT_LABEL: Record<string, string> = { gasto: "Gasto", egreso: "Egreso" };

type SessionInfo = { id: number; openedAt: Date; openingCash: number; openingUsd?: number };
/** `usd`: billetes de dólar del medio `efectivo_usd`; 0 en los demás. */
type MethodTotal = { method: string; count: number; total: number; usd?: number };
type MovementInfo = { id: number; kind: "gasto" | "egreso"; amount: number; description: string; createdAt: Date };
type ClosedResult = {
  sessionId: number; expectedCash: number; countedCash: number; difference: number;
  /** null si la caja no tuvo dólares. */
  expectedUsd: number | null; countedUsd: number | null; differenceUsd: number | null;
};

type Props = {
  session: SessionInfo | null;
  openedByName: string | null;
  totals: MethodTotal[];
  movements: MovementInfo[];
  /** Cobros de fiado y cargas de credito en efectivo imputados a esta caja. */
  cobrosCuenta: { id: number; clientName: string; type: string; amount: number }[];
  isOwner: boolean;
  /**
   * La lista de ventas del turno, ya renderizada en el servidor. Llega como
   * nodo y no como datos para no serializar cada remito con sus líneas al
   * navegador en cada carga de la caja.
   */
  ventasDelTurno?: React.ReactNode;
  /** Mesas que siguen abiertas: si se cierra, se cobran en la caja siguiente. */
  mesasAbiertas?: MesaAbiertaAlCerrar[];
  /** Rubros activos, para decir en qué se gastó. */
  rubros?: { id: number; nombre: string }[];
  /** La tienda tiene cotización: se puede abrir con dólares y cobrar en dólares. */
  aceptaDolares?: boolean;
};

export function CajaClient({
  session, openedByName, totals, movements, cobrosCuenta, isOwner, ventasDelTurno, mesasAbiertas: mesasIniciales = [],
  rubros = [], aceptaDolares = false,
}: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const { pendientes } = useEstadoOffline();

  const [openingCash, setOpeningCash] = useState("");
  const [openingUsd, setOpeningUsd] = useState("");
  const [countedUsd, setCountedUsd] = useState("");
  const [openError, setOpenError] = useState("");

  const [countedCash, setCountedCash] = useState("");
  const [notes, setNotes] = useState("");
  const [closeError, setCloseError] = useState("");
  const [mesasAbiertas, setMesasAbiertas] = useState<MesaAbiertaAlCerrar[]>(mesasIniciales);
  const [cerrarConMesas, setCerrarConMesas] = useState(false);
  const [pedirMotivo, setPedirMotivo] = useState(false);
  const [closedResult, setClosedResult] = useState<ClosedResult | null>(null);

  // La caja tuvo dólares (apertura o cobros en billetes): el cierre los
  // cuenta aparte. Si no, el campo no aparece y el cierre es el de siempre.
  const cajaConDolares =
    (session?.openingUsd ?? 0) > 0 || totals.some((t) => t.method === "efectivo_usd");

  const [movKind, setMovKind] = useState<"gasto" | "egreso">("gasto");
  const [movAmount, setMovAmount] = useState("");
  const [movDescription, setMovDescription] = useState("");
  const [movRubro, setMovRubro] = useState("");
  const [movError, setMovError] = useState("");

  function submitMovement(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const res = movKind === "egreso"
        ? await addEgreso(Number(movAmount), movDescription)
        : await addGasto(Number(movAmount), movDescription, movRubro ? Number(movRubro) : null);
      if ("error" in res && res.error) {
        setMovError(res.error);
        return;
      }
      setMovError("");
      setMovAmount("");
      setMovDescription("");
      router.refresh();
    });
  }

  function submitOpen(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const res = await openSession(Number(openingCash), Number(openingUsd) || 0);
      if ("error" in res && res.error) {
        setOpenError(res.error);
        return;
      }
      setOpenError("");
      setOpeningCash("");
      setOpeningUsd("");
      router.refresh();
    });
  }

  function submitClose(e: React.FormEvent) {
    e.preventDefault();
    // Cerrar con ventas sin sincronizar deja un arqueo que no cuadra: los
    // totales del cierre se calculan sobre lo que hay en el servidor, y esas
    // ventas todavía no llegaron. Se sincroniza primero. El servidor igual
    // acepta la venta tardía y levanta un aviso (ver sales-replay.ts), pero
    // el número del cierre ya quedó mal.
    if (pendientes > 0) {
      setCloseError(
        `Hay ${pendientes} venta(s) sin sincronizar. Sincronizalas antes de cerrar la caja para que el arqueo cuadre.`,
      );
      return;
    }
    startTransition(async () => {
      const res = await closeSession(
        Number(countedCash), notes, cerrarConMesas,
        cajaConDolares ? Number(countedUsd) : undefined,
      );
      if ("error" in res && res.error) {
        setCloseError(res.error);
        if ("mesasAbiertas" in res && res.mesasAbiertas) {
          setMesasAbiertas(res.mesasAbiertas);
          setCerrarConMesas(false);
        }
        if ("pedirMotivo" in res && res.pedirMotivo) setPedirMotivo(true);
        return;
      }
      if ("ok" in res && res.ok) {
        setCloseError("");
        setClosedResult({
          sessionId: res.sessionId,
          expectedCash: res.expectedCash ?? 0,
          countedCash: Number(countedCash),
          difference: res.difference ?? 0,
          expectedUsd: res.expectedUsd ?? null,
          countedUsd: res.countedUsd ?? null,
          differenceUsd: res.differenceUsd ?? null,
        });
        setCountedUsd("");
        router.refresh();
      }
    });
  }

  if (closedResult) {
    const matches = closedResult.difference === 0;
    return (
      <Card className="max-w-md">
        <CardHeader>
          <CardTitle className="text-base">Caja cerrada</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <dl className="space-y-2 text-sm">
            <div className="flex items-baseline justify-between">
              <dt className="text-muted-foreground">Esperado</dt>
              <dd className="figure font-medium">{money(closedResult.expectedCash)}</dd>
            </div>
            <div className="flex items-baseline justify-between">
              <dt className="text-muted-foreground">Contado</dt>
              <dd className="figure font-medium">{money(closedResult.countedCash)}</dd>
            </div>
          </dl>
          <StatTile
            label="Diferencia"
            value={money(closedResult.difference)}
            tone={matches ? "success" : "destructive"}
            hint={matches ? "La caja cuadra." : "Revisar el conteo."}
          />
          {/* La caja en dólares se arquea aparte y en dólares: un faltante de
              US$ 20 es eso, no "lo que valían" a una cotización. */}
          {closedResult.expectedUsd != null && (
            <>
              <dl className="space-y-2 text-sm">
                <div className="flex items-baseline justify-between">
                  <dt className="text-muted-foreground">Dólares esperados</dt>
                  <dd className="figure font-medium">{money(closedResult.expectedUsd, "USD")}</dd>
                </div>
                <div className="flex items-baseline justify-between">
                  <dt className="text-muted-foreground">Dólares contados</dt>
                  <dd className="figure font-medium">{money(closedResult.countedUsd, "USD")}</dd>
                </div>
              </dl>
              <StatTile
                label="Diferencia en dólares"
                value={money(closedResult.differenceUsd, "USD")}
                tone={closedResult.differenceUsd === 0 ? "success" : "destructive"}
                hint={closedResult.differenceUsd === 0 ? "Los dólares cuadran." : "Revisar el conteo de dólares."}
              />
            </>
          )}
          {/* El momento en que se quiere el papel del turno es este, no tres
              pantallas más adelante. Solo al dueño: la hoja lo redirige al
              empleado, y un botón que no lleva a ningún lado es peor que
              ninguno. */}
          {isOwner && (
            <Button asChild className="w-full">
              <a href={`/caja/${closedResult.sessionId}/cierre`}>Descargar cierre con los remitos</a>
            </Button>
          )}
          {/* Sin esto la pantalla de cierre es un callejón: el arqueo queda
              a la vista y no hay forma de volver a abrir sin navegar afuera y
              entrar de nuevo. Pasa cuando se cierra por error, o cuando hay
              dos turnos en el día. */}
          <Button type="button" variant="outline" className="w-full" onClick={() => setClosedResult(null)}>
            Abrir otra caja
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!session) {
    return (
      <Card className="max-w-sm">
        <CardHeader>
          <CardTitle className="text-base">Abrir caja</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={submitOpen} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="opening-cash">Monto inicial en efectivo</Label>
              <Input
                id="opening-cash"
                type="number"
                step="0.01"
                min="0"
                required
                placeholder="0,00"
                value={openingCash}
                onChange={(e) => setOpeningCash(e.target.value)}
              />
            </div>
            {aceptaDolares && (
              <div className="space-y-2">
                <Label htmlFor="opening-usd">Dólares iniciales (opcional)</Label>
                <Input
                  id="opening-usd"
                  type="number"
                  step="0.01"
                  min="0"
                  placeholder="0,00"
                  value={openingUsd}
                  onChange={(e) => setOpeningUsd(e.target.value)}
                />
              </div>
            )}
            {openError && (
              <Notice tone="danger" role="alert">
                {openError}
              </Notice>
            )}
            <Button type="submit" size="lg" disabled={pending} className="w-full">
              {pending ? "Abriendo…" : "Abrir caja"}
            </Button>
          </form>
        </CardContent>
      </Card>
    );
  }

  const sessionTotal = totals.reduce((acc, t) => acc + t.total, 0);
  const movementsTotal = movements.reduce((acc, m) => acc + m.amount, 0);
  const cuentaTotal = cobrosCuenta.reduce((acc, m) => acc + m.amount, 0);

  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <div className="space-y-6">
        <Notice tone="success">
          <div className="flex items-center gap-2 font-medium text-success">
            <span className="size-2 rounded-full bg-success" aria-hidden />
            Caja abierta
          </div>
          <p className="mt-1.5 text-muted-foreground">
            Abierta el {session.openedAt.toLocaleString("es-AR")} por {openedByName ?? "—"}.
          </p>
          <p className="mt-0.5 text-muted-foreground">
            Monto inicial <span className="figure text-foreground">{money(session.openingCash)}</span>
            {(session.openingUsd ?? 0) > 0 && (
              <> · <span className="figure text-foreground">{money(session.openingUsd, "USD")}</span></>
            )}
          </p>
        </Notice>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Cobrado por medio de pago</CardTitle>
          </CardHeader>
          <CardContent>
            {totals.length === 0 ? (
              <p className="text-sm text-muted-foreground">Sin ventas todavía.</p>
            ) : (
              <ul className="divide-y divide-border text-sm">
                {totals.map((t) => (
                  <li key={t.method} className="flex items-baseline justify-between py-2 first:pt-0 last:pb-0">
                    <span>
                      {METHOD_LABEL[t.method] ?? t.method}{" "}
                      <span className="text-muted-foreground">· {number(t.count)} pago(s)</span>
                      {t.method === "efectivo_usd" && (t.usd ?? 0) > 0 && (
                        <span className="figure text-muted-foreground"> · {money(t.usd, "USD")} en billetes</span>
                      )}
                    </span>
                    <span className="figure font-medium">{money(t.total)}</span>
                  </li>
                ))}
                <li className="flex items-baseline justify-between border-t-2 border-foreground/80 py-2 pb-0">
                  <span className="ledger-label">Total</span>
                  <span className="figure font-semibold">{money(sessionTotal)}</span>
                </li>
              </ul>
            )}
          </CardContent>
        </Card>

        {cobrosCuenta.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Cobros de cuenta corriente</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="divide-y divide-border text-sm">
                {cobrosCuenta.map((m) => (
                  <li key={m.id} className="flex items-baseline justify-between gap-3 py-2 first:pt-0">
                    <span className="min-w-0">
                      <span className="ledger-label mr-2">
                        {m.type === "credito" ? "crédito" : "cobro"}
                      </span>
                      {m.clientName}
                    </span>
                    <span className="figure shrink-0 font-medium text-success">+{money(m.amount)}</span>
                  </li>
                ))}
                <li className="flex items-baseline justify-between border-t-2 border-foreground/80 py-2 pb-0">
                  <span className="ledger-label">Total en efectivo</span>
                  <span className="figure font-semibold text-success">+{money(cuentaTotal)}</span>
                </li>
              </ul>
              <p className="mt-3 text-xs text-muted-foreground">
                Es efectivo que entró al cajón sin ser una venta de este turno, y
                por eso suma al esperado del cierre.
              </p>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Gastos y egresos</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {movements.length === 0 ? (
              <p className="text-sm text-muted-foreground">Sin gastos ni egresos en esta caja.</p>
            ) : (
              <ul className="divide-y divide-border text-sm">
                {movements.map((m) => (
                  <li key={m.id} className="flex items-baseline justify-between gap-3 py-2 first:pt-0">
                    <span className="min-w-0">
                      <span className="ledger-label mr-2">{MOVEMENT_LABEL[m.kind]}</span>
                      {m.description}
                    </span>
                    <span className="figure shrink-0 font-medium text-destructive">−{money(m.amount)}</span>
                  </li>
                ))}
                <li className="flex items-baseline justify-between border-t-2 border-foreground/80 py-2 pb-0">
                  <span className="ledger-label">Total salidas</span>
                  <span className="figure font-semibold text-destructive">−{money(movementsTotal)}</span>
                </li>
              </ul>
            )}

            <form onSubmit={submitMovement} className="space-y-3 border-t border-border pt-4">
              {isOwner && (
                <div className="flex gap-2">
                  {(["gasto", "egreso"] as const).map((k) => (
                    <Button
                      key={k}
                      type="button"
                      variant={movKind === k ? "brand" : "outline"}
                      size="sm"
                      onClick={() => setMovKind(k)}
                    >
                      {MOVEMENT_LABEL[k]}
                    </Button>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-end gap-2">
                <div className="space-y-1.5">
                  <Label htmlFor="mov-amount" className="ledger-label">Monto</Label>
                  <Input
                    id="mov-amount"
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    placeholder="0,00"
                    value={movAmount}
                    onChange={(e) => setMovAmount(e.target.value)}
                    className="w-28"
                  />
                </div>
                <div className="min-w-40 flex-1 space-y-1.5">
                  <Label htmlFor="mov-desc" className="ledger-label">Descripción</Label>
                  <Input
                    id="mov-desc"
                    required
                    placeholder={movKind === "egreso" ? "Ej: retiro de efectivo" : "Ej: insumos, envío"}
                    value={movDescription}
                    onChange={(e) => setMovDescription(e.target.value)}
                  />
                </div>
                {movKind === "gasto" && rubros.length > 0 && (
                  // Opcional: sin rubro el gasto igual resta del arqueo, pero
                  // en el reporte de gastos queda como "Sin rubro".
                  <div className="space-y-1.5">
                    <Label htmlFor="mov-rubro" className="ledger-label">Rubro</Label>
                    <select
                      id="mov-rubro"
                      value={movRubro}
                      onChange={(e) => setMovRubro(e.target.value)}
                      className="h-9 rounded-lg border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      <option value="">Sin rubro</option>
                      {rubros.map((r) => <option key={r.id} value={r.id}>{r.nombre}</option>)}
                    </select>
                  </div>
                )}
                <Button type="submit" size="sm" disabled={pending}>
                  Registrar
                </Button>
              </div>
              {movError && (
                <Notice tone="danger" role="alert">
                  {movError}
                </Notice>
              )}
            </form>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Cerrar caja</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={submitClose} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="counted-cash">Efectivo contado</Label>
              <Input
                id="counted-cash"
                type="number"
                step="0.01"
                min="0"
                required
                placeholder="0,00"
                value={countedCash}
                onChange={(e) => setCountedCash(e.target.value)}
              />
            </div>
            {cajaConDolares && (
              <div className="space-y-2">
                <Label htmlFor="counted-usd">Dólares contados</Label>
                <Input
                  id="counted-usd"
                  type="number"
                  step="0.01"
                  min="0"
                  required
                  placeholder="0,00"
                  value={countedUsd}
                  onChange={(e) => setCountedUsd(e.target.value)}
                />
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="notes">Notas{pedirMotivo ? "" : " (opcional)"}</Label>
              <Input
                id="notes"
                value={notes}
                required={pedirMotivo}
                aria-invalid={pedirMotivo && notes.trim().length < 3}
                placeholder={pedirMotivo ? "Qué pasó con la diferencia" : undefined}
                onChange={(e) => setNotes(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Obligatorias si la diferencia es de {money(UMBRAL_DIFERENCIA_CON_MOTIVO)} o más.
              </p>
            </div>
            {mesasAbiertas.length > 0 && (
              // Una mesa abierta al cerrar se cobra en la caja siguiente. Bien si
              // es la del postre; mal si se fue sin pagar y nadie lo notó.
              <Notice tone="warn">
                <p className="font-medium">
                  {mesasAbiertas.length === 1 ? "Queda una mesa abierta:" : `Quedan ${mesasAbiertas.length} mesas abiertas:`}
                </p>
                <ul className="mt-1 space-y-0.5">
                  {mesasAbiertas.map((m) => (
                    <li key={m.orderId}>
                      <Link href={`/salon/${m.orderId}`} className="underline">
                        {m.mesa ? `Mesa ${m.mesa}` : `Pedido #${m.orderId}`}
                      </Link>{" "}
                      · {money(m.total)}{m.status === "a_cobrar" && " · pago parcial"}
                    </li>
                  ))}
                </ul>
                <label className="mt-2 flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={cerrarConMesas}
                    onChange={(e) => setCerrarConMesas(e.target.checked)}
                  />
                  Cerrar igual: se cobran en la caja siguiente
                </label>
              </Notice>
            )}
            {closeError && (
              <Notice tone="danger" role="alert">
                {closeError}
              </Notice>
            )}
            <Button
              type="submit" size="lg" className="w-full"
              disabled={pending || (mesasAbiertas.length > 0 && !cerrarConMesas)}
            >
              {pending ? "Cerrando…" : "Cerrar caja"}
            </Button>
          </form>
        </CardContent>
      </Card>

      {/* A lo ancho: son siete columnas y en media pantalla no entran. */}
      {ventasDelTurno && <div className="lg:col-span-2">{ventasDelTurno}</div>}
    </div>
  );
}
