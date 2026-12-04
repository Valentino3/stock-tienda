import type { Proveedor } from "@/domain/sync-stock";

/**
 * Ayuda de la pantalla Integraciones. Dos públicos:
 * - el dueño, que necesita saber qué va a pasar con su stock (ComoFunciona);
 * - quien administra el servidor, que tiene que crear la app en la
 *   plataforma y cargar las claves (PasosConfiguracion). Las URLs se arman
 *   con el dominio desde el que se mira la pantalla: son las que hay que
 *   copiar tal cual en la plataforma.
 *
 * La guía completa, con capturas de qué tocar en cada portal, está en
 * docs/integraciones.md.
 */

export function ComoFunciona() {
  return (
    <details className="rounded-xl border bg-card px-4 py-3 text-sm [&_p]:mt-2 [&_li]:mt-1">
      <summary className="cursor-pointer font-medium">¿Cómo funciona?</summary>
      <p>
        <strong>Esta app manda.</strong> El stock que vale es el de acá. Cada vez que algo mueve el
        stock (una venta en el mostrador, una anulación, una reposición, un ajuste, una planilla
        importada) las plataformas conectadas reciben el número nuevo en pocos segundos.
      </p>
      <p>
        <strong>Lo que se vende allá se descuenta acá.</strong> Cuando entra una venta en Tienda Nube o
        en MercadoLibre, se descuenta del stock de acá y queda en el historial de stock como
        &quot;venta externa&quot;. Si la venta se cancela, el stock vuelve. Una misma venta nunca se
        descuenta dos veces, aunque la plataforma avise varias veces.
      </p>
      <ul className="list-disc pl-5">
        <li>
          <strong>Vincular:</strong> cada producto de la plataforma se une al de acá que tiene el
          mismo SKU. Si los SKU no coinciden, <em>Buscar por nombre</em> propone pares por nombre
          parecido y vos elegís cuáles unir. Lo que no está vinculado no se toca: ni se publica ni
          se descuenta.
        </li>
        <li>
          <strong>Colchón:</strong> unidades que se guardan para el local. Con colchón 1, si acá quedan
          3, allá se publican 2.
        </li>
        <li>
          <strong>Producto desactivado acá:</strong> allá se publica en 0. MercadoLibre pausa una
          publicación sin stock y la reactiva sola cuando vuelve a haber.
        </li>
        <li>
          <strong>Si se vende algo que acá no alcanzaba</strong> (dos ventas casi al mismo tiempo), el
          stock queda negativo y aparece un aviso en Avisos para que lo corrijas con un ajuste.
        </li>
        <li>
          <strong>MercadoLibre Full</strong> no se vincula: ese stock está en un depósito de
          MercadoLibre y lo maneja MercadoLibre. Las ventas despachadas por Full no se descuentan acá.
        </li>
        <li>
          <strong>Si una plataforma no responde</strong>, se reintenta solo (al minuto, a los 5, a los
          30 y después cada 2 horas). Lo pendiente se ve en &quot;Por publicar&quot; y &quot;Con error&quot;.
        </li>
        <li>
          <strong>Las ventas anteriores a conectar</strong> no se descuentan: el stock de acá ya las
          tenía en cuenta.
        </li>
      </ul>
    </details>
  );
}

function Url({ children }: { children: string }) {
  return <code className="break-all rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{children}</code>;
}

export function PasosConfiguracion({ provider, origen }: { provider: Proveedor; origen: string }) {
  if (provider === "tiendanube") {
    return (
      <ol className="list-decimal space-y-2 pl-5 text-sm">
        <li>
          Entrá al portal de partners de Tienda Nube (partners.tiendanube.com) y creá una aplicación.
        </li>
        <li>
          En <em>URL de redirección</em> poné exactamente: <Url>{`${origen}/api/integraciones/tiendanube/callback`}</Url>
        </li>
        <li>Permisos: <em>Productos</em> lectura y escritura, <em>Órdenes</em> lectura.</li>
        <li>
          En los webhooks de privacidad (<em>store/redact</em>, <em>customers/redact</em>,{" "}
          <em>customers/data_request</em>) poné: <Url>{`${origen}/api/integraciones/tiendanube/privacidad`}</Url>
        </li>
        <li>
          En Vercel → <em>Settings</em> → <em>Environment Variables</em>, entorno <em>Production</em>,
          cargá <Url>TIENDANUBE_APP_ID</Url>, <Url>TIENDANUBE_CLIENT_SECRET</Url> y{" "}
          <Url>TIENDANUBE_CONTACTO</Url> (un mail de contacto). Si todavía no está, también{" "}
          <Url>INTEGRACIONES_MASTER_KEY</Url> (ver abajo). Después hacé <em>Redeploy</em>: las
          variables nuevas no se leen hasta el próximo deploy.
        </li>
        <li>Volvé a esta pantalla: va a aparecer el botón para conectar.</li>
      </ol>
    );
  }
  return (
    <ol className="list-decimal space-y-2 pl-5 text-sm">
      <li>
        Entrá a developers.mercadolibre.com.ar con la cuenta del negocio → <em>Mis aplicaciones</em> →{" "}
        <em>Crear aplicación</em>.
      </li>
      <li>
        En <em>URI de redirect</em> poné exactamente: <Url>{`${origen}/api/integraciones/mercadolibre/callback`}</Url>
      </li>
      <li>
        Permisos: lectura y escritura, con <em>offline_access</em> (sin eso la conexión se corta a las 6
        horas). Permisos funcionales: publicaciones e inventario, y ventas.
      </li>
      <li>
        En <em>Notificaciones</em>, URL de callback: <Url>{`${origen}/api/integraciones/mercadolibre/notificaciones`}</Url>{" "}
        y marcá el tópico <em>Orders</em> (orders_v2).
      </li>
      <li>
        En Vercel → <em>Settings</em> → <em>Environment Variables</em>, entorno <em>Production</em>,
        cargá <Url>MERCADOLIBRE_APP_ID</Url>, <Url>MERCADOLIBRE_CLIENT_SECRET</Url> y{" "}
        <Url>MERCADOLIBRE_REDIRECT_URI</Url> (la misma URL del paso 2, letra por letra). Si todavía
        no está, también <Url>INTEGRACIONES_MASTER_KEY</Url> (ver abajo). Después hacé{" "}
        <em>Redeploy</em>.
      </li>
      <li>Volvé a esta pantalla: va a aparecer el botón para conectar.</li>
    </ol>
  );
}

/**
 * La clave que cifra los tokens de las plataformas en la base. Una sola para
 * Tienda Nube y MercadoLibre; no es la de ARCA.
 */
export function NotaClave() {
  return (
    <p className="text-sm text-muted-foreground">
      <Url>INTEGRACIONES_MASTER_KEY</Url> cifra en la base los permisos que da cada plataforma al
      conectar: con la base sola no sirven. Se genera una vez (32 bytes al azar en base64,{" "}
      <code>openssl rand -base64 32</code>), se carga como variable sensible y{" "}
      <strong>se guarda también en un gestor de contraseñas</strong>: si se pierde, hay que volver a
      conectar las plataformas.
    </p>
  );
}
