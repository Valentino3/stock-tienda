"use client";
import { HojaImprimible } from "@/components/ticket/hoja-imprimible";
import { money } from "@/lib/format";
import type { VentaEnCola } from "@/lib/offline/db";
import { aUsd, esCotizacionDeVentaValida, montosEnUsd } from "@/domain/moneda";

const METODO: Record<VentaEnCola["paymentMethod"], string> = {
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  tarjeta: "Tarjeta",
  cuenta: "Cuenta corriente",
};

const round2 = (n: number) => Math.round(n * 100) / 100;

function descuentoDe(base: number, d?: { kind: "amount" | "percent"; value: number }): number {
  if (!d || !(d.value > 0)) return 0;
  const bruto = d.kind === "percent" ? (base * d.value) / 100 : d.value;
  return round2(Math.min(Math.max(bruto, 0), base));
}

/**
 * Comprobante no fiscal para una venta cobrada sin conexión.
 *
 * Existe porque hasta ahora una venta común no imprimía NADA: la pantalla
 * mostraba un toast y listo. Con conexión eso se tolera —el cliente puede
 * pedir la factura después—, pero en una feria el comprador se va con la
 * mercadería y sin ningún papel.
 *
 * No es un comprobante fiscal y lo dice explícitamente: la factura ARCA se
 * emite al volver la conexión, desde /ventas.
 *
 * El aislamiento de la impresión lo resuelve HojaImprimible.
 */
export function TicketOffline({ venta, onClose }: { venta: VentaEnCola | null; onClose: () => void }) {
  if (!venta) return null;

  const lineas = venta.items.map((i) => {
    const bruto = round2(i.unitPrice * i.quantity);
    const desc = descuentoDe(bruto, i.discount);
    return { ...i, bruto, desc, neto: round2(bruto - desc) };
  });
  const subtotal = round2(lineas.reduce((a, l) => a + l.neto, 0));
  const descGeneral = descuentoDe(subtotal, venta.saleDiscount);

  // Venta en dólares: se convierte todo de una vez (ver domain/moneda.ts) para
  // que las líneas sumen el subtotal al centavo, igual que en el remito.
  const rate = venta.moneda === "USD" && esCotizacionDeVentaValida(venta.usdRate) ? venta.usdRate : null;
  const usd = rate != null
    ? montosEnUsd({
        lineas: lineas.map((l) => l.neto),
        bonificaciones: lineas.map((l) => l.desc),
        descuento: descGeneral,
        total: venta.total,
        pagos: [venta.total],
      }, rate)
    : null;
  const plata = (n: number) => money(n, usd ? "USD" : "ARS");
  const unitario = (n: number) => plata(rate != null ? aUsd(n, rate) : n);

  return (
    <HojaImprimible titulo="Comprobante de la venta" onClose={onClose}>
      <p className="text-center font-semibold uppercase">Comprobante no fiscal</p>
      <p className="mt-1 text-center text-[10px]">
        {new Date(venta.capturadoEn).toLocaleString("es-AR")}
      </p>
      <p className="text-center text-[10px]">Venta sin conexión</p>

      <hr className="my-2 border-black/30" />

      <table className="w-full">
        <tbody>
          {lineas.map((l, i) => (
            <tr key={l.variantId} className="align-top">
              <td className="py-0.5">
                {l.productName}{l.variantName ? ` — ${l.variantName}` : ""}
                <br />
                <span className="text-[10px]">
                  {l.quantity} × {unitario(l.unitPrice)}
                  {l.desc > 0 && ` − ${plata(usd ? usd.bonificaciones[i] : l.desc)}`}
                </span>
              </td>
              <td className="figure py-0.5 text-right whitespace-nowrap">{plata(usd ? usd.lineas[i] : l.neto)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <hr className="my-2 border-black/30" />

      {descGeneral > 0 && (
        <>
          <div className="flex justify-between">
            <span>Subtotal</span><span className="figure">{plata(usd ? round2(usd.total + usd.descuento) : subtotal)}</span>
          </div>
          <div className="flex justify-between">
            <span>Descuento</span><span className="figure">− {plata(usd ? usd.descuento : descGeneral)}</span>
          </div>
        </>
      )}
      <div className="flex justify-between text-sm font-semibold">
        <span>Total</span><span className="figure">{plata(usd ? usd.total : venta.total)}</span>
      </div>
      {rate != null && (
        <p className="figure text-[10px]">
          Cotización {money(rate)} · equivale a {money(venta.total)}
        </p>
      )}
      <p className="mt-1">{METODO[venta.paymentMethod]}</p>

      <p className="mt-3 text-center text-[9px] leading-tight">
        Documento no válido como factura. La factura electrónica se emite
        al restablecerse la conexión.
      </p>
    </HojaImprimible>
  );
}
