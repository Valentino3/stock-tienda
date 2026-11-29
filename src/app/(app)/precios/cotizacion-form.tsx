"use client";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { money } from "@/lib/format";
import {
  PASOS_REDONDEO, precioDesdeUsd, esCotizacionValida, cotizacionEfectiva, esRecargoValido,
  type FuenteUsd,
} from "@/domain/pricing-usd";
import { guardarCotizacion } from "./actions";

/**
 * Cotización y reglas de conversión.
 *
 * Guardar acá NO cambia ningún precio: solo describe cómo se van a calcular.
 * El ejemplo en vivo es la pieza que más rinde de todo el formulario — es el
 * redondeo explicándose solo, con la cotización que el dueño está tipeando.
 *
 * Con fuente blue u oficial la base no se tipea: llega del servidor (la última
 * bajada de dolarapi.com) y el dueño solo pone el recargo. La cuenta
 * "blue $X + $15 = $Y" se muestra entera para que no haya que confiar en ella.
 */

type DatoAutomatico = { venta: number } | null;

const NOMBRE: Record<FuenteUsd, string> = { manual: "Manual", blue: "Blue", oficial: "Oficial" };

const USD_EJEMPLO = 58.9;

export function CotizacionForm({ inicial, automaticas }: {
  inicial: {
    usdRate: number | null;
    roundingMode: string;
    roundingStep: number;
    cashPct: number | null;
    wholesalePct: number | null;
    usdFuente: FuenteUsd;
    usdRecargo: number;
  };
  automaticas: { blue: DatoAutomatico; oficial: DatoAutomatico };
}) {
  const [pending, startTransition] = useTransition();
  const [fuente, setFuente] = useState<FuenteUsd>(inicial.usdFuente);
  const [usdRate, setUsdRate] = useState(inicial.usdRate != null ? String(inicial.usdRate) : "");
  const [recargo, setRecargo] = useState(inicial.usdRecargo ? String(inicial.usdRecargo) : "");
  const [mode, setMode] = useState(inicial.roundingMode);
  const [step, setStep] = useState(String(inicial.roundingStep));
  const [cashPct, setCashPct] = useState(inicial.cashPct != null ? String(inicial.cashPct) : "");
  const [wholesalePct, setWholesalePct] = useState(
    inicial.wholesalePct != null ? String(inicial.wholesalePct) : ""
  );

  const automatica = fuente === "manual" ? null : automaticas[fuente];
  const base = fuente === "manual" ? Number(usdRate) : (automatica?.venta ?? NaN);
  const recargoNum = recargo === "" ? 0 : Number(recargo);
  // La misma suma que usa el servidor: centavos enteros.
  const cotizacion = esCotizacionValida(base) && esRecargoValido(recargoNum)
    ? cotizacionEfectiva(base, recargoNum)
    : NaN;
  // El ejemplo se calcula con la MISMA función que escribe la base: si alguna
  // vez divergieran, el dueño vería un número en pantalla y otro en el catálogo.
  const ejemplo = esCotizacionValida(cotizacion)
    ? precioDesdeUsd(USD_EJEMPLO, cotizacion, { mode: mode as "nearest" | "up", step: Number(step) })
    : null;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const res = await guardarCotizacion({
        usdRate: usdRate === "" ? null : Number(usdRate),
        roundingMode: mode,
        roundingStep: Number(step),
        cashPct: cashPct === "" ? null : Number(cashPct),
        wholesalePct: wholesalePct === "" ? null : Number(wholesalePct),
        usdFuente: fuente,
        usdRecargo: recargoNum,
      });
      if ("error" in res) { toast.error(res.error); return; }
      toast.success("Cotización guardada. Todavía no se cambió ningún precio.");
    });
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-2">
          <Label htmlFor="usd-fuente">De dónde sale el dólar</Label>
          <Select id="usd-fuente" value={fuente} onChange={(e) => setFuente(e.target.value as FuenteUsd)}>
            <option value="manual">La cargo a mano</option>
            <option value="blue">Dólar blue (automático)</option>
            <option value="oficial">Dólar oficial (automático)</option>
          </Select>
        </div>
        {fuente === "manual" ? (
          <div className="space-y-2">
            <Label htmlFor="usd-rate">Cotización del dólar</Label>
            <Input
              id="usd-rate" type="number" step="0.01" min="0" inputMode="decimal"
              value={usdRate} onChange={(e) => setUsdRate(e.target.value)} placeholder="1480"
            />
          </div>
        ) : (
          <div className="space-y-2">
            <span className="text-sm font-medium">{NOMBRE[fuente]} hoy</span>
            <p className="figure flex h-9 items-center text-sm">
              {automatica ? money(automatica.venta) : "Se baja al guardar"}
            </p>
          </div>
        )}
        <div className="space-y-2">
          <Label htmlFor="usd-recargo">Recargo en pesos</Label>
          <Input
            id="usd-recargo" type="number" step="0.01" min="0" inputMode="decimal"
            value={recargo} onChange={(e) => setRecargo(e.target.value)} placeholder="0"
          />
        </div>
      </div>

      {esCotizacionValida(cotizacion) && recargoNum > 0 && (
        <p className="figure rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm">
          {NOMBRE[fuente]} {money(base)} + {money(recargoNum)} = <strong>{money(cotizacion)}</strong>
        </p>
      )}
      {automatica && (
        <p className="text-xs text-muted-foreground">
          Se actualiza sola cada 30 minutos desde dolarapi.com (valor de venta). Los
          precios del catálogo no cambian solos: se actualizan abajo, con vista previa.
        </p>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="rounding-mode">Redondeo</Label>
          <Select id="rounding-mode" value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="nearest">Al más cercano</option>
            <option value="up">Siempre para arriba</option>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="rounding-step">Múltiplo</Label>
          <Select id="rounding-step" value={step} onChange={(e) => setStep(e.target.value)}>
            {PASOS_REDONDEO.map((p) => (
              <option key={p} value={p}>{p === 1 ? "Al peso" : `De a ${p}`}</option>
            ))}
          </Select>
        </div>
      </div>

      {ejemplo != null && (
        <p className="figure rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm">
          US$ {USD_EJEMPLO} × {money(cotizacion)} = {money(USD_EJEMPLO * cotizacion)} →{" "}
          <strong>{money(ejemplo)}</strong>
        </p>
      )}

      <fieldset className="space-y-3 rounded-lg border border-border p-3">
        <legend className="px-1 text-xs font-medium text-muted-foreground">
          Listas de precio (vacío = no se tocan)
        </legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="cash-pct">Efectivo menor</Label>
            <div className="flex items-center gap-2">
              <Input
                id="cash-pct" type="number" step="0.01" min="0" max="99.99" className="w-24"
                value={cashPct} onChange={(e) => setCashPct(e.target.value)} placeholder="—"
              />
              <span className="text-sm text-muted-foreground">% menos que el precio de venta</span>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="wholesale-pct">Mayorista</Label>
            <div className="flex items-center gap-2">
              <Input
                id="wholesale-pct" type="number" step="0.01" min="0" max="99.99" className="w-24"
                value={wholesalePct} onChange={(e) => setWholesalePct(e.target.value)} placeholder="—"
              />
              <span className="text-sm text-muted-foreground">% menos que el precio de venta</span>
            </div>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          Solo se recalculan las listas que el artículo ya tenía cargadas. A lo
          que hoy no tiene precio de efectivo o mayorista no se le inventa uno:
          eso cambiaría lo que la caja puede cobrar.
        </p>
      </fieldset>

      <Button type="submit" disabled={pending}>
        {pending ? "Guardando…" : "Guardar"}
      </Button>
    </form>
  );
}
