import { redirect, unstable_rethrow } from "next/navigation";
import { db } from "@/db";
import { requireStoreOwner } from "@/lib/session";
import { estadoIntegracion } from "@/domain/integraciones";
import { configTiendaNube } from "@/lib/tiendanube/api";
import { diaHora } from "@/lib/format";
import { Notice } from "@/components/ui/notice";
import { Panel } from "@/components/ui/panel";
import { Section } from "@/components/ui/section";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { Button } from "@/components/ui/button";
import { TiendaNubePanel } from "./tiendanube-panel";

/**
 * Stock compartido con Tienda Nube.
 *
 * Esta app es la fuente de verdad: lo que se vende o se repone acá se publica
 * allá, y lo que se vende allá se descuenta acá. La pantalla responde tres
 * preguntas: ¿está conectada?, ¿qué está vinculado?, ¿algo falló?
 */

const ERRORES: Record<string, string> = {
  config: "Falta configurar la app de Tienda Nube en el servidor.",
  estado: "La autorización venció o no salió de esta pantalla. Probá conectar de nuevo.",
  conexion: "Tienda Nube no aceptó la conexión. Probá de nuevo en un rato.",
  otra_tienda: "Esa cuenta de Tienda Nube ya está conectada a otro local.",
};

export default async function IntegracionesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; conectada?: string }>;
}) {
  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch (err) {
    unstable_rethrow(err);
    redirect("/vender");
  }
  const q = await searchParams;
  const configurada = configTiendaNube() != null;
  const estado = await estadoIntegracion(db, storeId, "tiendanube");
  const conectada = estado?.activa === true;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Integraciones"
        description="Compartí el stock con tu Tienda Nube para no vender allá lo que ya no tenés acá."
      />

      {q.error && (
        <Notice tone="danger" role="alert">{ERRORES[q.error] ?? "No se pudo conectar."}</Notice>
      )}
      {q.conectada && conectada && (
        <Notice tone="success" role="status">
          Tienda Nube quedó conectada. Ahora vinculá tus productos por SKU.
        </Notice>
      )}

      {!configurada ? (
        <Notice tone="warn">
          La conexión con Tienda Nube todavía no está habilitada en este servidor. Hace falta crear
          la app en el portal de partners de Tienda Nube y cargar sus credenciales.
        </Notice>
      ) : !conectada ? (
        <Section label="Tienda Nube">
          <Panel className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Al conectar, Tienda Nube te pide autorizar el acceso a tus productos y órdenes. Después
              elegís qué productos se vinculan: nada cambia allá hasta que confirmes.
            </p>
            {estado && estado.vinculadas > 0 && (
              <p className="text-sm text-muted-foreground">
                Tenías {estado.vinculadas} variante(s) vinculadas. Si reconectás la misma cuenta, se
                conservan y se publica el stock de acá.
              </p>
            )}
            <Button asChild variant="brand">
              <a href="/api/integraciones/tiendanube/conectar">Conectar Tienda Nube</a>
            </Button>
          </Panel>
        </Section>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-4">
            <StatTile label="Vinculadas" value={String(estado.vinculadas)} tone="brand"
              hint="Variantes que comparten stock" />
            <StatTile label="Por publicar" value={String(estado.pendientes)}
              hint={estado.ordenesPendientes > 0 ? `${estado.ordenesPendientes} orden(es) por leer` : "Cambios que Tienda Nube todavía no recibió"} />
            <StatTile label="Con error" value={String(estado.conError)}
              tone={estado.conError > 0 ? "destructive" : "default"} hint="Se reintentan solas" />
            <StatTile label="Última sincronización"
              value={estado.ultimaSincronizacion ? diaHora(estado.ultimaSincronizacion) : "—"}
              hint={`Tienda #${estado.externalStoreId}`} />
          </div>
          {estado.ultimoError && <Notice tone="warn">{estado.ultimoError}</Notice>}
          <TiendaNubePanel colchon={estado.colchon} vinculadas={estado.vinculadas} />
        </>
      )}
    </div>
  );
}
