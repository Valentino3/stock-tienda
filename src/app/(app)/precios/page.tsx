import { redirect, unstable_rethrow } from "next/navigation";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { user } from "@/db/schema";
import { requireStoreOwner } from "@/lib/session";
import { getPricingConfig } from "@/domain/pricing-config";
import { getUltimoLoteConfirmado } from "@/domain/pricing-recalc";
import { REGLA_POR_DEFECTO } from "@/domain/pricing-usd";
import {
  componerVigente, cotizacionDeFuente, esFuenteAutomatica, hayQueAvisarRecalculo,
  variacionDesdeRecalculo, type FuenteAutomatica,
} from "@/domain/cotizacion";
import { money, diaHora } from "@/lib/format";
import { Notice } from "@/components/ui/notice";
import { Panel } from "@/components/ui/panel";
import { Section } from "@/components/ui/section";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { CotizacionForm } from "./cotizacion-form";
import { RecalculoPanel } from "./recalculo-panel";

/**
 * Precios atados al dólar.
 *
 * Dos bloques y en este orden: primero cuánto vale el dólar y cómo se
 * redondea, después el botón que reescribe el catálogo. Guardar la cotización
 * no cambia ningún precio — el único momento en que se toca plata es al
 * confirmar el recálculo.
 */
export default async function PreciosPage() {
  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch (err) {
    unstable_rethrow(err);
    redirect("/vender");
  }

  const cfg = await getPricingConfig(db, storeId);
  const ultimo = await getUltimoLoteConfirmado(db, storeId);

  // Las dos fuentes automáticas, para que el formulario muestre "blue $X" al
  // cambiar el selector. Solo la elegida sale a la red si su dato está viejo;
  // la otra se muestra como quedó guardada. Una tienda en manual no hace
  // ningún fetch.
  const vigente0 = componerVigente(cfg, null);
  const consultar = (f: FuenteAutomatica) =>
    cotizacionDeFuente(db, f, { refrescar: vigente0.fuente === f });
  const [blue, oficial] = await Promise.all([consultar("blue"), consultar("oficial")]);
  const automaticas = { blue, oficial };
  const vigente = componerVigente(
    cfg, esFuenteAutomatica(vigente0.fuente) ? automaticas[vigente0.fuente] : null,
  );

  // El último recálculo se hizo con una cotización: si la de hoy se alejó más
  // de 5%, el catálogo está atrasado (o adelantado) y el dueño lo tiene que ver.
  const variacion = variacionDesdeRecalculo(vigente.efectiva, ultimo?.usdRate ?? null);

  // Quién cargó la cotización: importa para poder preguntarle si el número
  // parece raro.
  let autor: string | null = null;
  if (cfg?.usdRateUpdatedBy) {
    const [u] = await db.select({ name: user.name }).from(user)
      .where(eq(user.id, cfg.usdRateUpdatedBy));
    autor = u?.name ?? null;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Precios"
        description="Cargá la cotización del dólar y actualizá los precios del catálogo."
      />

      <div className="grid gap-4 sm:grid-cols-[16rem_1fr]">
        <StatTile
          label="Cotización vigente"
          value={vigente.efectiva != null ? money(vigente.efectiva) : "Sin cargar"}
          tone={vigente.efectiva != null ? "brand" : "default"}
          hint={hintVigente(vigente, autor)}
        />
        <Section label="Cómo se convierte">
          <Panel>
            <CotizacionForm
              inicial={{
                usdRate: cfg?.usdRate ?? null,
                roundingMode: cfg?.roundingMode ?? REGLA_POR_DEFECTO.mode,
                roundingStep: cfg?.roundingStep ?? REGLA_POR_DEFECTO.step,
                cashPct: cfg?.cashPct ?? null,
                wholesalePct: cfg?.wholesalePct ?? null,
                usdFuente: vigente.fuente,
                usdRecargo: vigente.recargo,
              }}
              automaticas={{
                blue: blue ? { venta: blue.venta } : null,
                oficial: oficial ? { venta: oficial.venta } : null,
              }}
            />
          </Panel>
        </Section>
      </div>

      {vigente.desactualizada && esFuenteAutomatica(vigente.fuente) && (
        <Notice tone="warn">
          {vigente.base != null
            ? `No se pudo actualizar el dólar ${vigente.fuente}: se está usando el último dato, del ${vigente.obtenidaEn ? diaHora(vigente.obtenidaEn) : "—"}.`
            : `Todavía no se pudo bajar el dólar ${vigente.fuente}. Probá de nuevo en un rato o pasá a cotización manual.`}
        </Notice>
      )}

      <Section label="Actualizar precios">
        <Panel className="space-y-4">
          {hayQueAvisarRecalculo(variacion) && ultimo && (
            <Notice tone="warn">
              El dólar se movió {formatoPct(variacion!)} desde la última actualización de
              precios ({money(ultimo.usdRate)} → {money(vigente.efectiva!)}). Los precios no
              cambian solos: previsualizá y aplicá si querés seguirlo.
            </Notice>
          )}
          <p className="text-sm text-muted-foreground">
            Recalcula el precio en pesos de todo lo que tenga precio en dólares.
            Las ventas y los comprobantes ya emitidos no se tocan.
          </p>
          <RecalculoPanel
            hayCotizacion={vigente.efectiva != null}
            ultimoLote={
              ultimo
                ? { id: ultimo.id, confirmadoEn: ultimo.confirmedAt, cambiados: ultimo.changed }
                : null
            }
          />
        </Panel>
      </Section>
    </div>
  );
}

const NOMBRE_FUENTE = { blue: "Blue", oficial: "Oficial" } as const;

function hintVigente(v: ReturnType<typeof componerVigente>, autor: string | null): string {
  if (esFuenteAutomatica(v.fuente)) {
    if (v.base == null) return `Dólar ${v.fuente}: sin datos todavía`;
    const suma = v.recargo > 0 ? ` + ${money(v.recargo)}` : "";
    return `${NOMBRE_FUENTE[v.fuente]} ${money(v.base)}${suma} · actualizada ${v.obtenidaEn ? diaHora(v.obtenidaEn) : "—"}`;
  }
  if (!v.obtenidaEn) return "Todavía no se cargó";
  const suma = v.recargo > 0 && v.base != null ? `${money(v.base)} + ${money(v.recargo)} · ` : "";
  return `${suma}Cargada el ${v.obtenidaEn.toLocaleString("es-AR")}${autor ? ` por ${autor}` : ""}`;
}

function formatoPct(v: number): string {
  const pct = (v * 100).toLocaleString("es-AR", { maximumFractionDigits: 1 });
  return v > 0 ? `+${pct}%` : `${pct}%`;
}
