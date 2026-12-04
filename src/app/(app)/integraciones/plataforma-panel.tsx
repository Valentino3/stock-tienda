"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice } from "@/components/ui/notice";
import { Panel } from "@/components/ui/panel";
import { Section } from "@/components/ui/section";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import type { PropuestaVinculos } from "@/domain/integraciones";
import {
  buscarCoincidencias, desconectar, guardarColchonAction, sincronizarAhora, vincularCoincidencias,
} from "./actions";
import { VincularPorNombre } from "./vincular-por-nombre";

/**
 * Vincular → confirmar, como el recálculo de precios: vincular hace que la
 * plataforma pase a mostrar el stock de acá, y si un SKU cruzó mal, allá se
 * publica el stock de otra cosa. La lista con los dos números es la defensa.
 *
 * El mismo panel para las dos plataformas: cambia el nombre, no el flujo.
 */
export function PlataformaPanel({ provider, nombre, colchon, vinculadas }: {
  provider: "tiendanube" | "mercadolibre"; nombre: string; colchon: number; vinculadas: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [propuesta, setPropuesta] = useState<PropuestaVinculos | null>(null);
  const [colchonTxt, setColchonTxt] = useState(String(colchon));

  const correr = (fn: () => Promise<void>) => startTransition(fn);

  function buscar() {
    correr(async () => {
      const res = await buscarCoincidencias(provider);
      if ("error" in res) { toast.error(res.error); return; }
      setPropuesta(res.propuesta);
    });
  }

  function vincular() {
    correr(async () => {
      const res = await vincularCoincidencias(provider);
      if ("error" in res) { toast.error(res.error); return; }
      toast.success(`${res.vinculadas} variante(s) vinculadas. ${nombre} ya recibe el stock de acá.`);
      setPropuesta(null);
      router.refresh();
    });
  }

  function guardar(e: React.FormEvent) {
    e.preventDefault();
    correr(async () => {
      const res = await guardarColchonAction(provider, Number(colchonTxt));
      if ("error" in res) { toast.error(res.error); return; }
      toast.success("Colchón guardado.");
      router.refresh();
    });
  }

  function sincronizar() {
    correr(async () => {
      const res = await sincronizarAhora(provider);
      if ("error" in res) { toast.error(res.error); return; }
      if (res.fallidas > 0) toast.warning(`${res.empujadas} actualizadas, ${res.fallidas} con error (se reintentan).`);
      else toast.success(`${res.empujadas} variante(s) actualizadas en ${nombre}.`);
      router.refresh();
    });
  }

  function cortar() {
    correr(async () => {
      const res = await desconectar(provider);
      if ("error" in res) { toast.error(res.error); return; }
      toast.success(`${nombre} desconectada.`);
      router.refresh();
    });
  }

  return (
    <div className="space-y-6">
      <Section label="Vincular productos">
        <Panel className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Se cruzan por SKU: cada variante de {nombre} con la de acá que tenga el mismo SKU.
            Al vincular, {nombre} pasa a mostrar el stock de acá. Para alinear los SKU antes, la
            comparación en Excel muestra los dos catálogos lado a lado, con qué hacer en cada fila.
          </p>
          {!propuesta ? (
            <div className="flex flex-wrap gap-3">
              <Button onClick={buscar} disabled={pending}>
                {pending ? "Buscando…" : "Buscar coincidencias"}
              </Button>
              {/* Solo lee los dos catálogos: no vincula ni cambia nada. */}
              <Button asChild variant="outline">
                <a href={`/integraciones/comparacion/${provider}`} download>
                  Descargar comparación (Excel)
                </a>
              </Button>
            </div>
          ) : (
            <Propuesta nombre={nombre} propuesta={propuesta} pending={pending} onVincular={vincular} onCancelar={() => setPropuesta(null)} />
          )}
        </Panel>
      </Section>

      <Section label="Vincular por nombre">
        <Panel>
          <VincularPorNombre provider={provider} nombre={nombre} />
        </Panel>
      </Section>

      <Section label="Colchón">
        <Panel>
          <form onSubmit={guardar} className="flex flex-wrap items-end gap-3">
            <div className="space-y-1.5">
              <Label htmlFor={`colchon-${provider}`}>Unidades que se guardan para el local</Label>
              <Input id={`colchon-${provider}`} type="number" min={0} max={1000} step={1} inputMode="numeric"
                className="w-32" value={colchonTxt} onChange={(e) => setColchonTxt(e.target.value)} />
            </div>
            <Button type="submit" variant="outline" disabled={pending}>Guardar</Button>
            <p className="basis-full text-sm text-muted-foreground">
              A {nombre} se le publica el stock menos este número. Con 1, si quedan 3 acá, allá
              figuran 2: cubre la venta que entra en el mostrador justo antes de que {nombre} se entere.
            </p>
          </form>
        </Panel>
      </Section>

      <div className="flex flex-wrap gap-3">
        <Button variant="outline" onClick={sincronizar} disabled={pending || vinculadas === 0}>
          Sincronizar ahora
        </Button>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="destructive" disabled={pending}>Desconectar</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>¿Desconectar {nombre}?</AlertDialogTitle>
              <AlertDialogDescription>
                {nombre} deja de recibir el stock de acá y sus ventas dejan de descontarse acá.
                Allá el stock queda como está. Los vínculos se guardan por si volvés a conectar.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancelar</AlertDialogCancel>
              <AlertDialogAction onClick={cortar}>Desconectar</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  );
}

function Propuesta({ nombre, propuesta, pending, onVincular, onCancelar }: {
  nombre: string; propuesta: PropuestaVinculos; pending: boolean; onVincular: () => void; onCancelar: () => void;
}) {
  const { nuevas, yaVinculadas, sinSku, sinCoincidencia, skuRepetido } = propuesta;
  const sueltas = sinSku.length + sinCoincidencia.length + skuRepetido.length;
  return (
    <div className="space-y-4">
      {nuevas.length === 0 ? (
        <Notice>
          No hay nada nuevo para vincular{yaVinculadas > 0 ? ` (${yaVinculadas} ya vinculadas)` : ""}.
        </Notice>
      ) : (
        <>
          <p className="text-sm">
            <strong>{nuevas.length}</strong> coinciden por SKU
            {yaVinculadas > 0 ? `, ${yaVinculadas} ya estaban vinculadas` : ""}. Al vincular, el stock de
            {nombre} pasa a ser el de acá.
          </p>
          <div className="max-h-96 overflow-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>SKU</TableHead>
                  <TableHead>Acá</TableHead>
                  <TableHead>En {nombre}</TableHead>
                  <TableHead className="text-right">Stock acá</TableHead>
                  <TableHead className="text-right">Stock allá</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {nuevas.map((n) => (
                  <TableRow key={`${n.publicacion.externalProductId}-${n.publicacion.externalVariantId ?? ""}`}>
                    <TableCell className="font-mono text-xs">{n.publicacion.sku}</TableCell>
                    <TableCell>{n.nombre}</TableCell>
                    <TableCell>{n.publicacion.titulo}</TableCell>
                    <TableCell className="text-right tabular-nums">{n.stockAca}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {n.publicacion.stock ?? "Sin límite"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}
      {sueltas > 0 && (
        <Notice tone="warn">
          Quedan sin vincular {sueltas} de {nombre}
          {sinSku.length > 0 ? ` · ${sinSku.length} sin SKU` : ""}
          {sinCoincidencia.length > 0 ? ` · ${sinCoincidencia.length} con un SKU que acá no existe` : ""}
          {skuRepetido.length > 0 ? ` · ${skuRepetido.length} con SKU repetido allá` : ""}.
          Esas no se tocan; cargá el mismo SKU de los dos lados y volvé a buscar.
          <ListaSueltas items={[...sinCoincidencia, ...skuRepetido, ...sinSku]} />
        </Notice>
      )}
      <div className="flex gap-3">
        {nuevas.length > 0 && (
          <Button variant="brand" onClick={onVincular} disabled={pending}>
            {pending ? "Vinculando…" : `Vincular ${nuevas.length}`}
          </Button>
        )}
        <Button variant="ghost" onClick={onCancelar} disabled={pending}>Cerrar</Button>
      </div>
    </div>
  );
}

function ListaSueltas({ items }: { items: PropuestaVinculos["sinSku"] }) {
  if (items.length === 0) return null;
  const visibles = items.slice(0, 30);
  return (
    <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
      {visibles.map((p) => (
        <li key={`${p.externalProductId}-${p.externalVariantId ?? ""}`}>
          {p.titulo}{p.sku ? ` — ${p.sku}` : ""}
        </li>
      ))}
      {items.length > visibles.length && <li>y {items.length - visibles.length} más</li>}
    </ul>
  );
}
