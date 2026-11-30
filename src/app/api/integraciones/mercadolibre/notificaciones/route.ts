import { db } from "@/db";
import { anotarOrdenExterna } from "@/domain/ordenes-externas";
import { configMercadoLibre, ordenDeNotificacion } from "@/lib/mercadolibre/api";
import { sincronizarDespues } from "@/lib/integraciones/sincronizar";

export const dynamic = "force-dynamic";

/**
 * Notificaciones de MercadoLibre (tópico orders_v2). Público y SIN firma:
 * MercadoLibre no las firma. De la notificación solo se usa qué orden mirar;
 * la orden se lee después con el token del vendedor, así que una
 * notificación inventada como mucho hace leer una orden real (que se aplica
 * una sola vez) o una que no es del vendedor (que se descarta).
 *
 * MercadoLibre exige un 200 en menos de 500 ms, o desactiva los tópicos. Por
 * eso solo se anota la orden y se contesta; leerla y mover stock pasa después
 * (`sincronizarDespues`). Si una notificación se pierde igual, el barrido
 * diario relee las órdenes de los últimos dos días.
 *
 * Todo lo que no se puede usar se contesta 200: un error haría que
 * MercadoLibre reintente durante una hora algo que no tiene arreglo.
 */
export async function POST(req: Request) {
  const cfg = configMercadoLibre();
  if (!cfg) return new Response("ok");
  let aviso: unknown;
  try {
    aviso = await req.json();
  } catch {
    return new Response("ok");
  }
  const orden = ordenDeNotificacion(aviso, cfg.appId);
  if (!orden) return new Response("ok");
  try {
    const anotada = await anotarOrdenExterna(db, {
      provider: "mercadolibre", externalStoreId: orden.userId, externalOrderId: orden.orderId,
    });
    if (anotada) sincronizarDespues(anotada.storeId);
  } catch (err) {
    // Acá sí conviene que reintente: la orden es nuestra y no se anotó.
    console.error("[mercadolibre] notificación:", err instanceof Error ? err.message : err);
    return new Response("error", { status: 500 });
  }
  return new Response("ok");
}
