import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { clients } from "@/db/schema";
import { requireStore } from "@/lib/session";
import { cartaDelSalon, getOrden, listarMesas, mozosDisponibles, ventasDeOrden } from "@/domain/orders";
import { PageHeader } from "@/components/ui/page-header";
import { OrdenClient } from "./orden-client";
import { cotizacionVigente } from "@/domain/cotizacion";

export default async function OrdenPage({ params }: { params: Promise<{ ordenId: string }> }) {
  const { storeId } = await requireStore();
  const ordenId = Number((await params).ordenId);
  if (!Number.isInteger(ordenId)) notFound();

  const detalle = await getOrden(db, storeId, ordenId);
  if (!detalle) notFound();

  const [listaClientes, ventas, mozos, mesas, carta, cotizacion] = await Promise.all([
    db.select({ id: clients.id, name: clients.name })
      .from(clients)
      .where(and(eq(clients.storeId, storeId), eq(clients.active, true)))
      .orderBy(clients.name),
    ventasDeOrden(db, storeId, ordenId),
    mozosDisponibles(db, storeId),
    listarMesas(db, storeId),
    cartaDelSalon(db, storeId),
    cotizacionVigente(db, storeId),
  ]);
  // A dónde se puede pasar: solo mesas libres. Una ocupada sería unir mesas.
  const mesasLibres = mesas
    .filter((m) => m.orden == null)
    .map((m) => ({ id: m.mesa.id, nombre: m.mesa.name, sector: m.mesa.sector }));

  const titulo = detalle.mesa ? `Mesa ${detalle.mesa.name}` : `Pedido #${detalle.orden.id}`;

  return (
    <div className="space-y-6">
      <PageHeader
        title={titulo}
        description={detalle.mesa?.sector ?? "Mostrador / para llevar"}
      />
      <OrdenClient
        orden={detalle.orden}
        items={detalle.items}
        clientes={listaClientes}
        ventas={ventas}
        titulo={titulo}
        mozos={mozos}
        mesasLibres={mesasLibres}
        carta={carta}
        usdRate={cotizacion.efectiva}
      />
    </div>
  );
}
