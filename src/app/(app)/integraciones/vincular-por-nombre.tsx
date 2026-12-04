"use client";
import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Notice } from "@/components/ui/notice";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ParPorNombre } from "@/domain/comparar-catalogos";
import { buscarPorNombre, vincularPorNombre } from "./actions";

/**
 * Vincular por nombre parecido, para cuando los SKU no se cargaron igual de
 * los dos lados. Nada se vincula solo: el dueño tilda cada par. Vienen
 * tildados únicamente los de parecido alto, y la lista muestra el stock de
 * los dos lados porque al vincular la plataforma pasa a mostrar el de acá.
 */

const clave = (p: ParPorNombre) => `${p.aca.variantId}|${p.publicacion.externalProductId}|${p.publicacion.externalVariantId ?? ""}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function VincularPorNombre({ provider, nombre }: { provider: "tiendanube" | "mercadolibre"; nombre: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [pares, setPares] = useState<ParPorNombre[] | null>(null);
  const [tildados, setTildados] = useState<Set<string>>(new Set());

  const elegidos = useMemo(() => (pares ?? []).filter((p) => tildados.has(clave(p))), [pares, tildados]);

  function buscar() {
    startTransition(async () => {
      const res = await buscarPorNombre(provider);
      if ("error" in res) { toast.error(res.error); return; }
      setPares(res.pares);
      setTildados(new Set(res.pares.filter((p) => p.sugerido).map(clave)));
    });
  }

  function alternar(p: ParPorNombre, si: boolean) {
    setTildados((prev) => {
      const nuevo = new Set(prev);
      if (si) nuevo.add(clave(p)); else nuevo.delete(clave(p));
      return nuevo;
    });
  }

  function vincular() {
    startTransition(async () => {
      const res = await vincularPorNombre(provider, elegidos.map((p) => ({
        variantId: p.aca.variantId,
        externalProductId: p.publicacion.externalProductId,
        externalVariantId: p.publicacion.externalVariantId,
      })));
      if ("error" in res) { toast.error(res.error); return; }
      if (res.descartadas > 0) {
        toast.warning(`${res.vinculadas} vinculadas. ${res.descartadas} ya no estaban disponibles (algo cambió mientras tanto): volvé a buscar.`);
      } else {
        toast.success(`${res.vinculadas} vinculadas. ${nombre} ya recibe el stock de acá.`);
      }
      setPares(null);
      router.refresh();
    });
  }

  if (!pares) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Si los SKU no coinciden, se pueden unir por nombre: para cada producto de acá que todavía no
          está vinculado, se busca el de {nombre} con el nombre más parecido. Vos elegís cuáles unir.
        </p>
        <Button variant="outline" onClick={buscar} disabled={pending}>
          {pending ? "Buscando…" : "Buscar por nombre"}
        </Button>
      </div>
    );
  }

  if (pares.length === 0) {
    return (
      <div className="space-y-3">
        <Notice>No hay productos de acá con un nombre parecido en {nombre} que falten vincular.</Notice>
        <Button variant="ghost" onClick={() => setPares(null)}>Cerrar</Button>
      </div>
    );
  }

  const todos = elegidos.length === pares.length;
  return (
    <div className="space-y-4">
      <p className="text-sm">
        <strong>{pares.length}</strong> producto(s) de acá con un nombre parecido en {nombre}. Vienen
        tildados los de parecido alto; revisá el resto. Al vincular, {nombre} pasa a mostrar el stock
        de acá.
      </p>
      <div className="max-h-[28rem] overflow-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10">
                <Checkbox
                  aria-label="Tildar todos"
                  checked={todos}
                  onCheckedChange={(v) => setTildados(v === true ? new Set(pares.map(clave)) : new Set())}
                />
              </TableHead>
              <TableHead>Acá</TableHead>
              <TableHead className="text-right">Stock acá</TableHead>
              <TableHead>En {nombre}</TableHead>
              <TableHead className="text-right">Stock allá</TableHead>
              <TableHead className="text-right">Parecido</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pares.map((p) => (
              <TableRow key={clave(p)}>
                <TableCell>
                  <Checkbox
                    aria-label={`Vincular ${p.aca.nombre}`}
                    checked={tildados.has(clave(p))}
                    onCheckedChange={(v) => alternar(p, v === true)}
                  />
                </TableCell>
                <TableCell>
                  {p.aca.nombre}
                  {p.aca.sku && <span className="block font-mono text-xs text-muted-foreground">{p.aca.sku}</span>}
                </TableCell>
                <TableCell className="text-right tabular-nums">{p.aca.stock}</TableCell>
                <TableCell>
                  {p.publicacion.titulo}
                  {p.publicacion.sku && <span className="block font-mono text-xs text-muted-foreground">{p.publicacion.sku}</span>}
                </TableCell>
                <TableCell className="text-right tabular-nums">{p.publicacion.stock ?? "Sin límite"}</TableCell>
                <TableCell className={`text-right tabular-nums ${p.sugerido ? "" : "font-medium text-warning"}`}>
                  {pct(p.parecido)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="flex gap-3">
        <Button variant="brand" onClick={vincular} disabled={pending || elegidos.length === 0}>
          {pending ? "Vinculando…" : `Vincular ${elegidos.length}`}
        </Button>
        <Button variant="ghost" onClick={() => setPares(null)} disabled={pending}>Cerrar</Button>
      </div>
    </div>
  );
}
