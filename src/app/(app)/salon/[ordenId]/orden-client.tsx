"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Ban, ChefHat, Minus, Plus, Printer, Scissors, Search, StickyNote, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { money, number } from "@/lib/format";
import { cn } from "@/lib/utils";
import { aUsd, type Moneda } from "@/domain/moneda";
import { pesosDeDolares, toleranciaConversion } from "@/domain/pagos";
import type { Order, OrderItem, Sale } from "@/db/schema";
import {
  agregarVariosALaComanda, anularLinea, buscarParaComanda, cambiarCantidadDeItem, cambiarMozo,
  cancelarComanda, cobrarComanda, dividirLinea, mandarComandaACocina, pasarAMesa, ponerComensales,
  ponerNota, agregarLibreALaComanda,
} from "../actions";
import { CuentaImprimible } from "./cuenta-imprimible";
import { MotivoDialog, type ResultadoMotivo } from "./motivo-dialog";
import { ItemLibreForm } from "../../vender/item-libre-form";
import type { PlatoDeLaCarta } from "@/domain/orders";

type LineaDeBandeja = { variantId: number; nombre: string; precio: number; cantidad: number };

type ClienteOption = { id: number; name: string };
type Resultado = Awaited<ReturnType<typeof buscarParaComanda>>[number];

const METODOS = [
  { value: "efectivo", label: "Efectivo" },
  { value: "transferencia", label: "Transferencia" },
  { value: "tarjeta", label: "Tarjeta" },
  { value: "cuenta", label: "Cuenta" },
  // Billetes de dólar. Solo si la tienda tiene cotización: ver `metodosVisibles`.
  { value: "efectivo_usd", label: "Dólares" },
] as const;

type Metodo = (typeof METODOS)[number]["value"];

const MONTOS_VACIOS: Record<Metodo, string> = {
  efectivo: "", transferencia: "", tarjeta: "", cuenta: "", efectivo_usd: "",
};

export function OrdenClient({
  orden, items, clientes, ventas, titulo, mozos, mesasLibres, carta, usdRate = null,
}: {
  orden: Order;
  items: OrderItem[];
  clientes: ClienteOption[];
  ventas: Sale[];
  titulo: string;
  mozos: { id: string; name: string }[];
  mesasLibres: { id: number; nombre: string; sector: string }[];
  carta: PlatoDeLaCarta[];
  /** Cotización efectiva del dólar. null = no se ofrece cobrar en dólares. */
  usdRate?: number | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [term, setTerm] = useState("");
  // Lo elegido que todavía no entró a la comanda. Se confirma todo junto: con
  // el wifi del salón, un viaje al servidor por plato era una espera por plato.
  const [bandeja, setBandeja] = useState<LineaDeBandeja[]>([]);
  const [categoria, setCategoria] = useState<string | null>(null);
  const [resultados, setResultados] = useState<Resultado[]>([]);
  const [metodo, setMetodo] = useState<Metodo>("efectivo");
  // Moneda de los papeles del cobro. La plata es en pesos igual.
  const [moneda, setMoneda] = useState<Moneda>("ARS");
  const [clientId, setClientId] = useState("");
  const [seleccion, setSeleccion] = useState<number[]>([]);
  const [error, setError] = useState("");
  const [mostrarCuenta, setMostrarCuenta] = useState(false);
  const [descuento, setDescuento] = useState("");
  // Pago con varios medios: «20 mil en efectivo y el resto con tarjeta».
  const [dividido, setDividido] = useState(false);
  const [montos, setMontos] = useState<Record<Metodo, string>>(MONTOS_VACIOS);
  const [personas, setPersonas] = useState("");
  // Clave del intento de cobro. Se conserva si la red se corta en el medio, y
  // el reintento devuelve el cobro que ya entró en vez de cobrar otra vez.
  const uidDelCobro = useRef<string | null>(null);
  const [tipoDescuento, setTipoDescuento] = useState<"amount" | "percent">("amount");
  // Qué línea tiene la nota abierta para editar, y su borrador.
  const [notaAbierta, setNotaAbierta] = useState<number | null>(null);
  const [borradorNota, setBorradorNota] = useState("");
  // Línea ya mandada que se está anulando, y si se está cancelando la mesa.
  const [anulando, setAnulando] = useState<OrderItem | null>(null);
  const [cancelando, setCancelando] = useState(false);
  // "Ahora no" a la pregunta de los comensales: no se vuelve a preguntar en
  // esta pantalla, y se cargan después desde el panel de cobro.
  const [sinContarComensales, setSinContarComensales] = useState(false);
  const [errorDialogo, setErrorDialogo] = useState("");

  const cerrada = orden.status === "pagada" || orden.status === "cancelada";
  // Lo anulado se sigue mostrando —tachado, con su motivo— pero no cuenta para
  // nada: ni para cobrar, ni para mandar, ni para la cuenta impresa.
  const vivos = items.filter((i) => i.voidedAt == null);
  const sinMandar = vivos.filter((i) => i.sentAt == null && i.saleId == null).length;
  const impagos = vivos.filter((i) => i.saleId == null);
  const pagados = vivos.filter((i) => i.saleId != null);
  const enCocina = impagos.filter((i) => i.sentAt != null).length;
  const totalImpago = impagos.reduce((a, i) => a + i.quantity * i.unitPrice, 0);
  // Sin selección se cobra todo lo impago; con selección, solo eso.
  const totalACobrar = seleccion.length
    ? impagos.filter((i) => seleccion.includes(i.id)).reduce((a, i) => a + i.quantity * i.unitPrice, 0)
    : totalImpago;

  // Lo que el servidor va a cobrar, con el descuento. Es una estimación: si un
  // precio cambió con la mesa abierta, el servidor rechaza el reparto y dice el
  // total real.
  const valorDescuento = Number(descuento.replace(",", ".")) || 0;
  const montoDescuento = valorDescuento <= 0 ? 0
    : tipoDescuento === "percent" ? totalACobrar * Math.min(valorDescuento, 100) / 100
    : Math.min(valorDescuento, totalACobrar);
  const aCobrar = Math.round((totalACobrar - montoDescuento) * 100) / 100;
  const metodosVisibles = METODOS.filter((m) => m.value !== "efectivo_usd" || usdRate != null);
  const leer = (m: Metodo) => Math.round((Number(montos[m].replace(",", ".")) || 0) * 100) / 100;
  // En dólares el campo son billetes; `amount` es su equivalente en pesos para
  // sumar acá. El servidor lo recalcula a la cotización de la venta.
  const pagosDivididos = metodosVisibles
    .map((m) => (m.value === "efectivo_usd"
      ? { method: m.value, usdAmount: leer(m.value), amount: pesosDeDolares(leer(m.value), usdRate ?? 0) }
      : { method: m.value, amount: leer(m.value) }))
    .filter((p) => ("usdAmount" in p ? (p.usdAmount ?? 0) > 0 : p.amount > 0));
  const conDolares = pagosDivididos.some((p) => p.method === "efectivo_usd");
  const restaBruta = Math.round((aCobrar - pagosDivididos.reduce((a, p) => a + p.amount, 0)) * 100) / 100;
  // El redondeo al centavo de dólar no es "falta": mismo criterio que el servidor.
  const resta = conDolares && usdRate != null && Math.abs(restaBruta) <= toleranciaConversion(usdRate) ? 0 : restaBruta;
  // Cobrar con billetes de dólar hace la venta en dólares (ver /vender).
  const usaDolares = dividido ? conDolares : metodo === "efectivo_usd";
  const enDolares = usdRate != null && (moneda === "USD" || usaDolares);
  const usaCuenta = dividido ? pagosDivididos.some((p) => p.method === "cuenta") : metodo === "cuenta";
  const nPersonas = Math.floor(Number(personas));

  useEffect(() => {
    const t = setTimeout(() => {
      if (term.trim().length < 2) {
        setResultados([]);
        return;
      }
      buscarParaComanda(term).then(setResultados).catch(() => setResultados([]));
    }, 300);
    return () => clearTimeout(t);
  }, [term]);

  function correr(fn: () => Promise<{ error?: string } | { ok: true }>, alOk?: () => void) {
    setError("");
    startTransition(async () => {
      const res = await fn();
      if ("error" in res && res.error) {
        setError(res.error);
        return;
      }
      alOk?.();
      router.refresh();
    });
  }

  function sumarABandeja(p: { variantId: number; nombre: string; precio: number }) {
    setBandeja((prev) => {
      const ya = prev.find((l) => l.variantId === p.variantId);
      return ya
        ? prev.map((l) => (l.variantId === p.variantId ? { ...l, cantidad: l.cantidad + 1 } : l))
        : [...prev, { ...p, cantidad: 1 }];
    });
  }

  function cambiarEnBandeja(variantId: number, cantidad: number) {
    setBandeja((prev) => cantidad <= 0
      ? prev.filter((l) => l.variantId !== variantId)
      : prev.map((l) => (l.variantId === variantId ? { ...l, cantidad } : l)));
  }

  function elegirDelBuscador(r: Resultado) {
    sumarABandeja({
      variantId: r.variantId,
      nombre: r.variantName ? `${r.productName} — ${r.variantName}` : r.productName,
      precio: r.price ?? r.basePrice,
    });
    setTerm("");
    setResultados([]);
  }

  function confirmarBandeja() {
    setError("");
    const lineas = bandeja.map((l) => ({ variantId: l.variantId, quantity: l.cantidad }));
    startTransition(async () => {
      const res = await agregarVariosALaComanda(orden.id, lineas);
      if ("error" in res && res.error) {
        setError(res.error);
        return;
      }
      setBandeja([]);
      setCategoria(null);
      if ("faltas" in res && res.faltas) {
        for (const f of res.faltas) {
          // No se bloquea: el stock cargado rara vez es el de la cava a mitad
          // de servicio. Pero el mozo tiene que saberlo antes de servir.
          toast.warning(
            `${f.nombre}: hay ${number(f.disponible)} cargadas y la mesa lleva ${number(f.pedido)}. Fijate si quedan antes de servir.`,
            { duration: 10_000 },
          );
        }
      }
      router.refresh();
    });
  }

  const categorias = [...new Set(carta.map((p) => p.categoria))];
  const enBandeja = bandeja.reduce((a, l) => a + l.cantidad, 0);

  const cambiar = (itemId: number, cantidad: number) =>
    correr(() => cambiarCantidadDeItem(orden.id, itemId, cantidad));

  function mandarACocina() {
    setError("");
    startTransition(async () => {
      const res = await mandarComandaACocina(orden.id);
      if ("error" in res && res.error) {
        setError(res.error);
        return;
      }
      if ("ok" in res) {
        toast.success(
          res.mandados === 1 ? "1 ítem a cocina." : `${res.mandados} ítems a cocina.`,
        );
        router.refresh();
      }
    });
  }

  const dividir = (itemId: number) =>
    correr(() => dividirLinea(orden.id, itemId, 1), () => setSeleccion([]));

  const guardarNota = (itemId: number) =>
    correr(() => ponerNota(orden.id, itemId, borradorNota), () => {
      setNotaAbierta(null);
      setBorradorNota("");
    });

  function cerrarDialogos() {
    setAnulando(null);
    setCancelando(false);
    setErrorDialogo("");
  }

  function confirmarAnulacion(item: OrderItem, r: ResultadoMotivo) {
    setErrorDialogo("");
    startTransition(async () => {
      const res = await anularLinea({
        orderId: orden.id, itemId: item.id, cantidad: r.cantidad, motivo: r.motivo, wasted: r.wasted,
      });
      if ("error" in res && res.error) {
        setErrorDialogo(res.error);
        return;
      }
      toast.success(`Anulado: ${r.cantidad} × ${item.nameSnapshot}. La cocina recibe el aviso.`);
      cerrarDialogos();
      setSeleccion((prev) => prev.filter((x) => x !== item.id));
      router.refresh();
    });
  }

  function confirmarCancelacion(r: ResultadoMotivo) {
    setErrorDialogo("");
    startTransition(async () => {
      const res = await cancelarComanda(orden.id, r.motivo || undefined, r.wasted);
      if ("error" in res && res.error) {
        setErrorDialogo(res.error);
        return;
      }
      cerrarDialogos();
      router.push("/salon");
    });
  }

  function cobrar() {
    if (usaCuenta && !clientId) {
      setError("Elegí un cliente para la parte a cuenta.");
      return;
    }
    if (dividido && resta !== 0) {
      setError(resta > 0 ? `Falta repartir ${money(resta)}.` : `Sobran ${money(-resta)}.`);
      return;
    }
    setError("");
    uidDelCobro.current ??= crypto.randomUUID();
    const uid = uidDelCobro.current;
    startTransition(async () => {
      let res: Awaited<ReturnType<typeof cobrarComanda>>;
      try {
        res = await cobrarComanda({
          orderId: orden.id,
          ...(dividido ? { pagos: pagosDivididos } : { paymentMethod: metodo }),
          clientId: usaCuenta ? Number(clientId) : undefined,
          itemIds: seleccion.length ? seleccion : undefined,
          saleDiscount: valorDescuento > 0 ? { kind: tipoDescuento, value: valorDescuento } : undefined,
          uid,
          moneda: enDolares ? "USD" : undefined,
        });
      } catch {
        // No se sabe si el cobro entró. La clave se conserva: tocar Cobrar de
        // nuevo devuelve el cobro original si ya estaba, y no cobra dos veces.
        setError("Se cortó la conexión. Tocá Cobrar de nuevo: no se cobra dos veces.");
        return;
      }
      // El servidor contestó, entró o no: el próximo intento es otro cobro.
      uidDelCobro.current = null;
      if ("error" in res && res.error) {
        setError(res.error);
        return;
      }
      if ("ok" in res && res.ok) {
        if (res.avisoDePrecio) {
          // El menú cambió con la mesa abierta. Se cobró el precio del
          // catálogo, pero el papel que vio el cliente decía otra cosa.
          toast.warning(
            `El precio del menú cambió: la cuenta decía ${money(res.avisoDePrecio.totalEnLaCuenta)} y se cobró ${money(res.avisoDePrecio.totalCobrado)}.`,
            { duration: 12_000 },
          );
        }
        toast.success(
          res.parcial
            ? `Cobrado ${money(res.total)}. Quedan ítems sin cobrar.`
            : `Venta #${res.saleId} registrada — ${money(res.total)}`,
        );
        setSeleccion([]);
        setDescuento("");
        setMontos(MONTOS_VACIOS);
        setDividido(false);
        setMoneda("ARS");
        if (!res.parcial) router.push("/salon");
        else router.refresh();
      }
    });
  }

  function elegirMozo(waiterId: string) {
    if (waiterId === orden.waiterId) return;
    const nombre = mozos.find((m) => m.id === waiterId)?.name ?? "";
    correr(() => cambiarMozo(orden.id, waiterId), () => toast.success(`La mesa pasó a ${nombre}.`));
  }

  function pasar(tableId: number) {
    const destino = mesasLibres.find((m) => m.id === tableId);
    correr(() => pasarAMesa(orden.id, tableId), () =>
      toast.success(`Se pasó a la mesa ${destino?.nombre ?? ""}${destino ? ` (${destino.sector})` : ""}.`));
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[1fr_360px]">
      {!cerrada && (
        // Quién atiende y dónde está sentada. Arriba y no en el panel de cobro:
        // se cambian en medio del servicio, no al cobrar.
        <div className="flex flex-wrap items-center gap-3 lg:col-span-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">Mozo</span>
            <select
              value={orden.waiterId}
              disabled={pending}
              onChange={(e) => elegirMozo(e.target.value)}
              aria-label="Mozo de la mesa"
              className="h-11 rounded-lg border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {/* El actual aunque esté dado de baja: si no, el select mostraría a otro. */}
              {!mozos.some((m) => m.id === orden.waiterId) && <option value={orden.waiterId}>—</option>}
              {mozos.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
          </label>
          {mesasLibres.length > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <span className="text-muted-foreground">Pasar a</span>
              <select
                value=""
                disabled={pending}
                onChange={(e) => e.target.value && pasar(Number(e.target.value))}
                aria-label="Pasar a otra mesa"
                className="h-11 rounded-lg border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <option value="">otra mesa…</option>
                {mesasLibres.map((m) => (
                  <option key={m.id} value={m.id}>{m.nombre} · {m.sector}</option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      {/* overflow-visible por el mismo motivo que en vender/sale-form.tsx: el
          dropdown del buscador es `absolute` y el overflow-hidden de Card lo
          recortaba en el borde. */}
      <Card className="overflow-visible">
        <CardHeader>
          <CardTitle className="text-base">Comanda</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {!cerrada && orden.guests == null && items.length === 0 && !sinContarComensales && (
            // Se pregunta al abrir, que es cuando el mozo lo sabe. Escondido en
            // el panel de cobro quedaba vacío casi siempre, y sin comensales no
            // hay cubiertos ni promedio por cubierto.
            <div className="rounded-lg border border-border bg-muted/30 p-3">
              <p className="mb-2 text-sm font-medium">¿Cuántos son?</p>
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
                {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <Button
                    key={n} type="button" variant="outline" className="h-11"
                    disabled={pending}
                    onClick={() => correr(() => ponerComensales(orden.id, n))}
                  >
                    {n}
                  </Button>
                ))}
              </div>
              <Button
                type="button" variant="ghost" size="sm" className="mt-1"
                onClick={() => setSinContarComensales(true)}
              >
                Ahora no
              </Button>
            </div>
          )}

          {!cerrada && (
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder="Buscar plato o producto…"
                value={term}
                onChange={(e) => setTerm(e.target.value)}
                className="pl-9"
                autoFocus
              />
              {resultados.length > 0 && (
                <ul className="absolute z-20 mt-1 max-h-[40dvh] w-full overflow-y-auto overscroll-contain rounded-lg border border-border bg-popover shadow-lg">
                  {resultados.map((r) => (
                    <li key={r.variantId} className="border-b border-border last:border-0">
                      <button
                        type="button"
                        disabled={pending || r.agotado}
                        className={cn(
                          "flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left text-sm transition-colors hover:bg-accent",
                          r.agotado && "cursor-not-allowed opacity-60 hover:bg-transparent",
                        )}
                        onClick={() => elegirDelBuscador(r)}
                      >
                        <span className={cn("min-w-0 truncate", r.agotado && "line-through")}>
                          {r.productName}{r.variantName ? ` — ${r.variantName}` : ""}
                        </span>
                        {r.agotado ? (
                          <span className="shrink-0 text-xs font-semibold text-destructive">Agotado</span>
                        ) : (
                          <span className="figure shrink-0 font-medium">
                            {money(r.price ?? r.basePrice)}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {!cerrada && categorias.length > 0 && (
            // La carta por categorías: el mozo con el teléfono en una mano toca
            // en vez de tipear. Cerrada por defecto, para que la comanda se vea.
            <div className="space-y-2">
              <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="tablist" aria-label="Categorías de la carta">
                {categorias.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="tab"
                    aria-selected={categoria === c}
                    onClick={() => setCategoria(categoria === c ? null : c)}
                    className={cn(
                      "min-h-11 shrink-0 rounded-full border px-4 text-sm transition-colors",
                      categoria === c
                        ? "border-brand bg-brand text-brand-foreground"
                        : "border-border hover:bg-accent",
                    )}
                  >
                    {c}
                  </button>
                ))}
              </div>
              {categoria && (
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="tabpanel" aria-label={categoria}>
                  {carta.filter((p) => p.categoria === categoria).map((p) => (
                    <button
                      key={p.variantId}
                      type="button"
                      disabled={p.agotado}
                      aria-label={p.agotado ? `${p.nombre} (agotado)` : `Elegir ${p.nombre}`}
                      onClick={() => sumarABandeja(p)}
                      className={cn(
                        "flex min-h-14 flex-col items-start justify-between rounded-lg border border-border px-3 py-2 text-left text-sm transition-colors hover:bg-accent",
                        p.agotado && "cursor-not-allowed opacity-50 hover:bg-transparent",
                      )}
                    >
                      <span className={cn("line-clamp-2 font-medium", p.agotado && "line-through")}>{p.nombre}</span>
                      <span className={cn("figure text-xs", p.agotado ? "font-semibold text-destructive" : "text-muted-foreground")}>
                        {p.agotado ? "Agotado" : money(p.precio)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {!cerrada && (
            <ItemLibreForm
              offline={false}
              onAgregar={({ nombre, precio, cantidad }) => {
                correr(() => agregarLibreALaComanda(orden.id, nombre, precio, cantidad));
              }}
            />
          )}

          {bandeja.length > 0 && (
            <div className="space-y-2 rounded-lg border border-brand/40 bg-brand/5 p-3" aria-label="Por agregar">
              <span className="ledger-label">Por agregar</span>
              <ul className="space-y-1">
                {bandeja.map((l) => (
                  <li key={l.variantId} className="flex items-center gap-2 text-sm">
                    <span className="min-w-0 flex-1 truncate">{l.nombre}</span>
                    <Button
                      type="button" variant="outline" size="icon" className="size-11 md:size-8"
                      aria-label={`Uno menos de ${l.nombre}`}
                      onClick={() => cambiarEnBandeja(l.variantId, l.cantidad - 1)}
                    >
                      <Minus className="size-3" />
                    </Button>
                    <span className="figure w-6 text-center">{l.cantidad}</span>
                    <Button
                      type="button" variant="outline" size="icon" className="size-11 md:size-8"
                      aria-label={`Uno más de ${l.nombre}`}
                      onClick={() => cambiarEnBandeja(l.variantId, l.cantidad + 1)}
                    >
                      <Plus className="size-3" />
                    </Button>
                  </li>
                ))}
              </ul>
              <div className="flex gap-2">
                <Button type="button" variant="ghost" onClick={() => setBandeja([])}>Vaciar</Button>
                <Button type="button" className="min-h-11 flex-1" disabled={pending} onClick={confirmarBandeja}>
                  {pending ? "Agregando…" : `Agregar a la comanda (${number(enBandeja)})`}
                </Button>
              </div>
            </div>
          )}

          {!cerrada && sinMandar > 0 && (
            <Button type="button" variant="outline" className="w-full" disabled={pending} onClick={mandarACocina}>
              <ChefHat className="mr-1 size-4" />
              Mandar a cocina ({number(sinMandar)})
            </Button>
          )}

          {items.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border bg-card/50 px-4 py-8 text-center text-sm text-muted-foreground">
              La comanda está vacía. Buscá algo arriba para agregarlo.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {items.map((i) => {
                const cobrado = i.saleId != null;
                const enviado = i.sentAt != null;
                const elegido = seleccion.includes(i.id);
                if (i.voidedAt != null) {
                  return (
                    <li key={i.id} className="flex items-center gap-3 py-2.5 opacity-55">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm line-through">{i.nameSnapshot}</div>
                        <div className="ledger-label text-destructive">
                          {number(i.quantity)} anulado · {i.voidReason}
                          {i.wasted && " · se tiró"}
                        </div>
                      </div>
                      <span className="figure w-20 text-right text-sm line-through">
                        {money(i.quantity * i.unitPrice)}
                      </span>
                    </li>
                  );
                }
                return (
                  <li key={i.id} className={cn("flex items-center gap-3 py-2.5", cobrado && "opacity-55")}>
                    {!cerrada && !cobrado && (
                      // Elegir ítems es cómo se divide la cuenta: lo tildado se
                      // cobra en esta tanda, el resto queda para la siguiente.
                      <input
                        type="checkbox"
                        checked={elegido}
                        aria-label={`Cobrar ${i.nameSnapshot}`}
                        onChange={(e) =>
                          setSeleccion((prev) =>
                            e.target.checked ? [...prev, i.id] : prev.filter((x) => x !== i.id),
                          )
                        }
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{i.nameSnapshot}</div>
                      <div className="ledger-label text-muted-foreground">
                        {number(i.quantity)} × {money(i.unitPrice)}
                        {enviado && !cobrado && i.readyAt == null && " · en cocina"}
                        {enviado && !cobrado && i.readyAt != null && (
                          <span className="font-semibold text-success"> · listo</span>
                        )}
                        {cobrado && " · cobrado"}
                        {i.notes && ` · ${i.notes}`}
                      </div>
                    </div>
                    {!cerrada && !cobrado && (
                      <div className="flex items-center gap-1">
                        <Button
                          type="button" variant="ghost" size="icon" className="size-11 md:size-7"
                          disabled={pending} aria-label="Nota para cocina"
                          onClick={() => {
                            setNotaAbierta(notaAbierta === i.id ? null : i.id);
                            setBorradorNota(i.notes ?? "");
                          }}
                        >
                          <StickyNote className={cn("size-3", i.notes && "text-brand")} />
                        </Button>
                        {!enviado && (
                          // Lo que todavía no salió se toca libremente. Lo que ya
                          // está en la cocina solo se anula, con motivo: para
                          // pedir otro igual, se agrega desde el buscador.
                          <>
                            <Button
                              type="button" variant="outline" size="icon" className="size-11 md:size-7"
                              disabled={pending} aria-label="Restar uno"
                              onClick={() => cambiar(i.id, i.quantity - 1)}
                            >
                              <Minus className="size-3" />
                            </Button>
                            <span className="figure w-6 text-center text-sm">{i.quantity}</span>
                            <Button
                              type="button" variant="outline" size="icon" className="size-11 md:size-7"
                              disabled={pending} aria-label="Sumar uno"
                              onClick={() => cambiar(i.id, i.quantity + 1)}
                            >
                              <Plus className="size-3" />
                            </Button>
                          </>
                        )}
                        {enviado && <span className="figure w-6 text-center text-sm">{i.quantity}</span>}
                        {i.quantity > 1 && (
                          // Partir una unidad en su propia línea: es lo que
                          // permite que cada comensal pague la suya cuando se
                          // pidieron dos iguales.
                          <Button
                            type="button" variant="ghost" size="icon" className="size-11 md:size-7"
                            disabled={pending} aria-label={`Separar una unidad de ${i.nameSnapshot}`}
                            title="Separar una unidad para cobrarla aparte"
                            onClick={() => dividir(i.id)}
                          >
                            <Scissors className="size-3" />
                          </Button>
                        )}
                        {enviado ? (
                          <Button
                            type="button" variant="ghost" size="icon" className="size-11 md:size-7 text-destructive"
                            disabled={pending} aria-label={`Anular ${i.nameSnapshot}`}
                            title="Anular (ya está en la cocina)"
                            onClick={() => { setErrorDialogo(""); setAnulando(i); }}
                          >
                            <Ban className="size-3" />
                          </Button>
                        ) : (
                          <Button
                            type="button" variant="ghost" size="icon" className="size-11 md:size-7"
                            disabled={pending} aria-label="Quitar"
                            onClick={() => cambiar(i.id, 0)}
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        )}
                      </div>
                    )}
                    <span className="figure w-20 text-right text-sm font-medium">
                      {money(i.quantity * i.unitPrice)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}

          {notaAbierta != null && (
            <div className="flex items-end gap-2 rounded-lg border border-border bg-muted/30 p-3">
              <div className="flex-1 space-y-1">
                <span className="ledger-label">Nota para cocina</span>
                <Input
                  className="h-8"
                  value={borradorNota}
                  autoFocus
                  placeholder="Sin sal, a punto, sin cebolla…"
                  onChange={(e) => setBorradorNota(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); guardarNota(notaAbierta); }
                    if (e.key === "Escape") setNotaAbierta(null);
                  }}
                />
              </div>
              <Button type="button" size="sm" disabled={pending} onClick={() => guardarNota(notaAbierta)}>
                Guardar
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{cerrada ? "Cerrada" : "Cobrar"}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {ventas.length > 0 && (
            // Con la cuenta dividida, el cajero necesita ver las tandas ya
            // cobradas: sumarlas de memoria es cómo se cobra dos veces o se
            // deja ir una mesa a medio pagar.
            <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-3">
              <span className="ledger-label">Ya cobrado</span>
              <ul className="space-y-0.5 text-sm">
                {ventas.map((v) => (
                  <li key={v.id} className="flex justify-between gap-2">
                    <span className="text-muted-foreground">
                      Venta #{v.id} · {METODOS.find((m) => m.value === v.paymentMethod)?.label ?? v.paymentMethod}
                    </span>
                    <span className="figure">{money(v.total)}</span>
                  </li>
                ))}
              </ul>
              <div className="flex justify-between border-t border-border pt-1 text-sm font-medium">
                <span>Total cobrado</span>
                <span className="figure">{money(ventas.reduce((a, v) => a + v.total, 0))}</span>
              </div>
            </div>
          )}

          {!cerrada && (
            <>
              <div className="flex items-end gap-2">
                <div className="flex-1 space-y-1">
                  <span className="ledger-label">Comensales</span>
                  <Input
                    className="h-8"
                    inputMode="numeric"
                    defaultValue={orden.guests ?? ""}
                    placeholder="—"
                    aria-label="Cantidad de comensales"
                    // onBlur y no onChange: guardar en cada tecla dispararía
                    // una acción de servidor por dígito.
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      const n = v === "" ? null : Number(v);
                      if (n === (orden.guests ?? null)) return;
                      correr(() => ponerComensales(orden.id, n));
                    }}
                  />
                </div>
                <Button
                  type="button" variant="outline" size="sm"
                  disabled={impagos.length === 0}
                  onClick={() => setMostrarCuenta(true)}
                >
                  {/* "Imprimir cuenta" y no "Cuenta" a secas: en esta misma
                      pantalla hay un método de pago que se llama "Cuenta"
                      (corriente). Dos botones con la misma palabra al lado uno
                      del otro es una confusión servida. */}
                  <Printer className="mr-1 size-3" /> Imprimir cuenta
                </Button>
              </div>

              <div className="space-y-1">
                <span className="ledger-label">Descuento (opcional)</span>
                <div className="flex gap-2">
                  <Input
                    className="h-8"
                    inputMode="decimal"
                    value={descuento}
                    placeholder="0"
                    aria-label="Descuento"
                    onChange={(e) => setDescuento(e.target.value)}
                  />
                  <div className="flex overflow-hidden rounded-lg border border-border">
                    {(["amount", "percent"] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setTipoDescuento(k)}
                        aria-pressed={tipoDescuento === k}
                        aria-label={k === "amount" ? "Descuento en pesos" : "Descuento en porcentaje"}
                        className={cn(
                          "size-8 text-sm transition-colors",
                          tipoDescuento === k
                            ? "bg-brand text-brand-foreground"
                            : "text-muted-foreground hover:bg-accent",
                        )}
                      >
                        {k === "amount" ? "$" : "%"}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="flex items-baseline justify-between">
                <span className="flex items-center gap-2 text-sm text-muted-foreground">
                  {seleccion.length ? `${seleccion.length} ítem(s) elegidos` : "Total de la mesa"}
                  {usdRate != null && (
                    <span role="group" aria-label="Moneda del cobro" className="inline-flex overflow-hidden rounded-md border text-xs">
                      {(["ARS", "USD"] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          aria-pressed={(enDolares ? "USD" : "ARS") === m}
                          onClick={() => setMoneda(m)}
                          className={cn(
                            "px-2 py-0.5 font-medium",
                            (enDolares ? "USD" : "ARS") === m ? "bg-foreground text-background" : "hover:bg-accent",
                          )}
                        >
                          {m === "ARS" ? "Pesos" : "Dólares"}
                        </button>
                      ))}
                    </span>
                  )}
                </span>
                <span className="figure text-xl font-semibold">
                  {enDolares ? money(aUsd(aCobrar, usdRate), "USD") : money(aCobrar)}
                </span>
              </div>
              {enDolares && (
                <p className="-mt-3 text-right text-xs text-muted-foreground">
                  {money(aCobrar)} · cotización {money(usdRate)}
                </p>
              )}
              {montoDescuento > 0 && (
                <p className="-mt-3 text-right text-xs text-muted-foreground">
                  {money(totalACobrar)} − {money(montoDescuento)} de descuento
                </p>
              )}

              {/* Cuánto le toca a cada uno. Solo informa: cada persona paga su
                  parte con el medio que quiera, y eso se carga en «Dividir el
                  pago». */}
              <div className="flex items-center gap-2 text-sm">
                <span className="text-muted-foreground">Entre</span>
                <Input
                  className="h-8 w-14 text-center"
                  inputMode="numeric"
                  value={personas}
                  placeholder="—"
                  aria-label="Dividir entre cuántas personas"
                  onChange={(e) => setPersonas(e.target.value.replace(/\D/g, ""))}
                />
                <span className="text-muted-foreground">personas</span>
                {nPersonas >= 2 && (
                  <span className="figure ml-auto font-medium">
                    {money(Math.ceil((aCobrar / nPersonas) * 100) / 100)} c/u
                  </span>
                )}
              </div>

              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={dividido}
                  onChange={(e) => setDividido(e.target.checked)}
                />
                Dividir el pago entre varios medios
              </label>

              {!dividido ? (
                <div className="grid grid-cols-2 gap-2">
                  {metodosVisibles.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      onClick={() => setMetodo(m.value)}
                      aria-pressed={metodo === m.value}
                      className={cn(
                        "min-h-11 rounded-lg border px-3 py-2 text-sm transition-colors",
                        metodo === m.value
                          ? "border-brand bg-brand text-brand-foreground"
                          : "border-border hover:bg-accent",
                      )}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="space-y-2">
                  {metodosVisibles.map((m) => (
                    <div key={m.value} className="flex items-center gap-2">
                      <span className="w-28 text-sm">{m.label}</span>
                      <Input
                        className="h-11 flex-1"
                        inputMode="decimal"
                        value={montos[m.value]}
                        placeholder="0"
                        aria-label={`Monto en ${m.label.toLowerCase()}`}
                        onChange={(e) => setMontos((prev) => ({ ...prev, [m.value]: e.target.value }))}
                      />
                      <Button
                        type="button" variant="outline" size="sm" className="h-11"
                        disabled={resta <= 0}
                        aria-label={`Poner lo que falta en ${m.label.toLowerCase()}`}
                        onClick={() => setMontos((prev) => {
                          const actual = Number(prev[m.value].replace(",", ".")) || 0;
                          // En dólares, lo que falta en billetes.
                          const suma = m.value === "efectivo_usd" && usdRate != null ? aUsd(resta, usdRate) : resta;
                          return { ...prev, [m.value]: String(Math.round((actual + suma) * 100) / 100) };
                        })}
                      >
                        Resto
                      </Button>
                    </div>
                  ))}
                  <p
                    className={cn(
                      "text-right text-sm font-medium",
                      resta === 0 ? "text-success" : "text-destructive",
                    )}
                    aria-live="polite"
                  >
                    {resta === 0 ? "Repartido completo" : resta > 0 ? `Falta ${money(resta)}` : `Sobran ${money(-resta)}`}
                  </p>
                </div>
              )}

              {usaCuenta && (
                <select
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  aria-label="Cliente"
                  className="h-9 w-full rounded-lg border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <option value="">Elegí cliente…</option>
                  {clientes.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              )}

              {error && <div role="alert"><Notice tone="danger">{error}</Notice></div>}

              <Button
                type="button" className="w-full" size="lg"
                disabled={pending || impagos.length === 0 || (dividido && resta !== 0)}
                onClick={cobrar}
              >
                {pending ? "Cobrando…" : seleccion.length ? "Cobrar lo elegido" : "Cobrar todo"}
              </Button>

              {pagados.length === 0 && (
                <Button
                  type="button" variant="ghost" size="sm" className="w-full"
                  disabled={pending}
                  onClick={() => { setErrorDialogo(""); setCancelando(true); }}
                >
                  Cancelar comanda
                </Button>
              )}
            </>
          )}

          {cerrada && (
            <Button type="button" variant="outline" className="w-full" onClick={() => router.push("/salon")}>
              Volver al salón
            </Button>
          )}
        </CardContent>
      </Card>

      {anulando && (
        <MotivoDialog
          titulo={`Anular ${anulando.nameSnapshot}`}
          descripcion="Ya está en la cocina. Queda registrado quién lo anuló y por qué, y la cocina recibe el aviso."
          maxCantidad={anulando.quantity}
          textoConfirmar="Anular"
          pending={pending}
          error={errorDialogo}
          onConfirmar={(r) => confirmarAnulacion(anulando, r)}
          onCerrar={cerrarDialogos}
        />
      )}

      {cancelando && (
        <MotivoDialog
          titulo={`Cancelar ${titulo}`}
          descripcion={
            enCocina > 0
              ? `Hay ${money(totalImpago)} sin cobrar y ${number(enCocina)} ítem(s) en la cocina. Se anulan y la cocina recibe el aviso.`
              : `La mesa se libera sin cobrar ${money(totalImpago)}.`
          }
          requiereMotivo={enCocina > 0}
          textoConfirmar="Cancelar la mesa"
          pending={pending}
          error={errorDialogo}
          onConfirmar={confirmarCancelacion}
          onCerrar={cerrarDialogos}
        />
      )}

      {mostrarCuenta && (
        <CuentaImprimible
          titulo={titulo}
          items={impagos}
          comensales={orden.guests}
          usdRate={enDolares ? usdRate : null}
          onClose={() => setMostrarCuenta(false)}
        />
      )}
    </div>
  );
}
