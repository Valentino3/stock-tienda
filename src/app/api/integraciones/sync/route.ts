import { db } from "@/db";
import { safeEquals } from "@/lib/crypto/secret-box";
import { sincronizarTodas } from "@/lib/integraciones/sincronizar";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Pasada diaria (vercel.json): levanta las órdenes y empujes que quedaron
 * esperando un reintento en tiendas que no volvieron a mover stock. Vercel la
 * llama con `Authorization: Bearer $CRON_SECRET`; sin ese secret configurado
 * no corre para nadie.
 */
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  const auth = req.headers.get("authorization") ?? "";
  if (!secret || !safeEquals(auth, `Bearer ${secret}`)) {
    return new Response("no autorizado", { status: 401 });
  }
  return Response.json(await sincronizarTodas(db));
}
