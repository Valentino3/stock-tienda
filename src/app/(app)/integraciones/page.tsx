import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { db } from "@/db";
import { requireStoreOwner } from "@/lib/session";
import { estadoIntegracion } from "@/domain/integraciones";
import type { Proveedor } from "@/domain/sync-stock";
import { configTiendaNube } from "@/lib/tiendanube/api";
import { configMercadoLibre } from "@/lib/mercadolibre/api";
import { masterKeyStatus } from "@/lib/crypto/secret-box";
import { diaHora } from "@/lib/format";
import { Notice } from "@/components/ui/notice";
import { Panel } from "@/components/ui/panel";
import { Section } from "@/components/ui/section";
import { PageHeader } from "@/components/ui/page-header";
import { StatTile } from "@/components/ui/stat-tile";
import { Button } from "@/components/ui/button";
import { PlataformaPanel } from "./plataforma-panel";
import { ComoFunciona, NotaClave, PasosConfiguracion } from "./ayuda";

/**
 * Stock compartido con Tienda Nube y MercadoLibre.
 *
 * Esta app es la fuente de verdad: lo que se vende o se repone acá se publica
 * allá, y lo que se vende allá se descuenta acá. La pantalla responde tres
 * preguntas por plataforma: ¿está conectada?, ¿qué está vinculado?, ¿algo
 * falló? Y, si todavía no se puede conectar, qué falta para que se pueda.
 */

const NOMBRE: Record<Proveedor, string> = { tiendanube: "Tienda Nube", mercadolibre: "MercadoLibre" };

const ERRORES: Record<string, string> = {
  config: "Falta configurar la app en el servidor.",
  clave: "Falta la clave INTEGRACIONES_MASTER_KEY en el servidor: sin ella no se puede guardar la conexión.",
  estado: "La autorización venció o no salió de esta pantalla. Probá conectar de nuevo.",
  conexion: "La plataforma no aceptó la conexión. Probá de nuevo en un rato.",
  otra_tienda: "Esa cuenta ya está conectada a otro local.",
};

export default async function IntegracionesPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; conectada?: string; plataforma?: string; instalada?: string }>;
}) {
  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch (err) {
    unstable_rethrow(err);
    redirect("/vender");
  }
  const q = await searchParams;
  const h = await headers();
  const origen = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
  // Sin la clave de integraciones no se puede guardar el token: en vez de
  // dejar apretar Conectar para que falle a la vuelta, se dice qué falta.
  const hayClave = masterKeyStatus("integraciones").configured;
  const configuradas: Record<Proveedor, boolean> = {
    tiendanube: configTiendaNube() != null,
    mercadolibre: configMercadoLibre() != null,
  };
  const [tn, ml] = await Promise.all([
    estadoIntegracion(db, storeId, "tiendanube"),
    estadoIntegracion(db, storeId, "mercadolibre"),
  ]);
  const plataforma = q.plataforma === "mercadolibre" ? "MercadoLibre" : "Tienda Nube";

  return (
    <div className="space-y-6">
      <PageHeader
        title="Integraciones"
        description="Compartí el stock con tus otras tiendas para no vender allá lo que ya no tenés acá."
      />

      {q.error && (
        <Notice tone="danger" role="alert">
          {plataforma}: {ERRORES[q.error] ?? "No se pudo conectar."}
        </Notice>
      )}
      {q.instalada === "tiendanube" && !tn?.activa && (
        <Notice tone="info" role="status">
          La app ya está instalada en tu Tienda Nube. Para terminar, apretá{" "}
          <strong>Conectar Tienda Nube</strong> acá abajo: es lo que la une con este local. Como ya
          está instalada, Tienda Nube te devuelve enseguida.
        </Notice>
      )}
      {q.conectada && (
        <Notice tone="success" role="status">
          {plataforma} quedó conectada. Ahora vinculá tus productos por SKU.
        </Notice>
      )}

      <ComoFunciona />

      <Plataforma provider="tiendanube" estado={tn} configurada={configuradas.tiendanube} hayClave={hayClave} origen={origen} />
      <Plataforma provider="mercadolibre" estado={ml} configurada={configuradas.mercadolibre} hayClave={hayClave} origen={origen} />
    </div>
  );
}

function Plataforma({ provider, estado, configurada, hayClave, origen }: {
  provider: Proveedor;
  estado: Awaited<ReturnType<typeof estadoIntegracion>>;
  configurada: boolean;
  hayClave: boolean;
  origen: string;
}) {
  const nombre = NOMBRE[provider];
  const conectada = estado?.activa === true;

  if (!configurada) {
    return (
      <Section label={nombre}>
        <Panel className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Todavía no está habilitada en este servidor. Hace falta crear una app en {nombre} y cargar
            sus claves. Lo hace una sola vez quien administra el sistema, siguiendo estos pasos:
          </p>
          <PasosConfiguracion provider={provider} origen={origen} />
          <NotaClave />
        </Panel>
      </Section>
    );
  }

  // La app de la plataforma está, pero no la clave que cifra lo que se guarda
  // al conectar. Nada de esto anda sin la clave (ni conectar ni sincronizar),
  // así que se muestra el aviso en vez del panel.
  if (!hayClave) {
    return (
      <Section label={nombre}>
        <Panel className="space-y-3">
          <Notice tone="warn">
            Falta cargar <code>INTEGRACIONES_MASTER_KEY</code> en el servidor. Sin esa clave no se
            puede guardar la conexión con {nombre}. Lo hace quien administra el sistema.
          </Notice>
          <NotaClave />
        </Panel>
      </Section>
    );
  }

  if (!conectada) {
    return (
      <Section label={nombre}>
        <Panel className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Al conectar, {nombre} te pide autorizar el acceso a tus publicaciones y ventas. Entrá con
            la cuenta principal del negocio (no con la de un colaborador). Después elegís qué productos
            se vinculan: nada cambia allá hasta que confirmes.
          </p>
          {provider === "tiendanube" && (
            <p className="text-sm text-muted-foreground">
              Si ya instalaste la app desde la tienda de aplicaciones de Tienda Nube, igual apretá
              Conectar: la instalación sola no la une con este local.
            </p>
          )}
          {estado && estado.vinculadas > 0 && (
            <p className="text-sm text-muted-foreground">
              Tenías {estado.vinculadas} variante(s) vinculadas. Si reconectás la misma cuenta, se
              conservan y se publica el stock de acá.
            </p>
          )}
          <Button asChild variant="brand">
            <a href={`/api/integraciones/${provider}/conectar`}>Conectar {nombre}</a>
          </Button>
        </Panel>
      </Section>
    );
  }

  return (
    <Section label={nombre}>
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-4">
          <StatTile label="Vinculadas" value={String(estado.vinculadas)} tone="brand"
            hint="Variantes que comparten stock" />
          <StatTile label="Por publicar" value={String(estado.pendientes)}
            hint={estado.ordenesPendientes > 0 ? `${estado.ordenesPendientes} venta(s) por leer` : `Cambios que ${nombre} todavía no recibió`} />
          <StatTile label="Con error" value={String(estado.conError)}
            tone={estado.conError > 0 ? "destructive" : "default"} hint="Se reintentan solas" />
          <StatTile label="Última sincronización"
            value={estado.ultimaSincronizacion ? diaHora(estado.ultimaSincronizacion) : "—"}
            hint={`Cuenta #${estado.externalStoreId}`} />
        </div>
        {estado.ultimoError && <Notice tone="warn">{estado.ultimoError}</Notice>}
        <PlataformaPanel provider={provider} nombre={nombre} colchon={estado.colchon} vinculadas={estado.vinculadas} />
      </div>
    </Section>
  );
}
