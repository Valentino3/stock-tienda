import { db } from "@/db";
import { anotarOrdenExterna } from "@/domain/ordenes-externas";
import { desconectarPorCuentaExterna } from "@/domain/integraciones";
import { configTiendaNube, firmaValida } from "@/lib/tiendanube/api";
import { sincronizarDespues } from "@/lib/integraciones/sincronizar";

export const dynamic = "force-dynamic";

/**
 * Avisos de Tienda Nube. Público (no hay sesión): lo que lo protege es la
 * firma HMAC con el secret de la app.
 *
 * Contesta rápido a propósito: Tienda Nube corta a los 3 segundos y
 * reintenta. Solo anota la orden; leerla y mover stock pasa después de
 * responder (`sincronizarDespues`), y si eso falla la orden queda anotada
 * para la próxima pasada.
 *
 * A una tienda que no está conectada se le contesta 200 igual: con un error
 * Tienda Nube reintentaría 16 veces durante dos días algo que no tiene arreglo.
 */
export async function POST(req: Request) {
  const cfg = configTiendaNube();
  if (!cfg) return new Response("sin configurar", { status: 503 });

  const cuerpo = await req.text();
  if (!firmaValida(cuerpo, req.headers.get("x-linkedstore-hmac-sha256"), cfg.clientSecret)) {
    return new Response("firma inválida", { status: 401 });
  }
  let aviso: { store_id?: unknown; event?: unknown; id?: unknown };
  try {
    aviso = JSON.parse(cuerpo);
  } catch {
    return new Response("cuerpo inválido", { status: 400 });
  }
  const externalStoreId = aviso.store_id != null ? String(aviso.store_id) : "";
  const evento = typeof aviso.event === "string" ? aviso.event : "";
  if (!externalStoreId) return new Response("sin tienda", { status: 400 });

  if (evento === "app/uninstalled") {
    await desconectarPorCuentaExterna(db, "tiendanube", externalStoreId);
    return new Response("ok");
  }
  if (evento.startsWith("order/") && aviso.id != null) {
    const anotada = await anotarOrdenExterna(db, {
      provider: "tiendanube", externalStoreId, externalOrderId: String(aviso.id),
    });
    if (anotada) sincronizarDespues(anotada.storeId);
  }
  return new Response("ok");
}
