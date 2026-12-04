import { db } from "@/db";
import { desconectarPorCuentaExterna } from "@/domain/integraciones";
import { configTiendaNube, firmaValida } from "@/lib/tiendanube/api";

export const dynamic = "force-dynamic";

/**
 * Los tres webhooks de privacidad que Tienda Nube exige a toda app
 * (`store/redact`, `customers/redact`, `customers/data_request`). Se cargan en
 * el portal de partners apuntando acá.
 *
 * De Tienda Nube esta app guarda solo el id de la tienda, el token y qué
 * publicación es qué variante: ningún dato de clientes. Por eso los pedidos
 * sobre clientes se contestan sin hacer nada, y `store/redact` (llega después
 * de desinstalar) borra el token.
 */
export async function POST(req: Request) {
  const cfg = configTiendaNube();
  if (!cfg) return new Response("sin configurar", { status: 503 });
  const cuerpo = await req.text();
  if (!firmaValida(cuerpo, req.headers.get("x-linkedstore-hmac-sha256"), cfg.clientSecret)) {
    return new Response("firma inválida", { status: 401 });
  }
  let aviso: { store_id?: unknown; customer?: unknown };
  try {
    aviso = JSON.parse(cuerpo);
  } catch {
    return new Response("cuerpo inválido", { status: 400 });
  }
  // Sin `customer` es store/redact: la tienda desinstaló la app. Llega hasta
  // dos días tarde; si mientras tanto reconectaron, no se corta nada (la
  // desconexión real la hace `app/uninstalled`, que llega en el momento).
  if (aviso.store_id != null && aviso.customer == null) {
    await desconectarPorCuentaExterna(db, "tiendanube", String(aviso.store_id), { soloSiInactiva: true });
  }
  return new Response("ok");
}
