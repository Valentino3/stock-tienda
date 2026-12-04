import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { requireStoreOwner } from "@/lib/session";
import { masterKeyStatus } from "@/lib/crypto/secret-box";
import { configMercadoLibre, nuevoPkce, urlAutorizacion } from "@/lib/mercadolibre/api";
import { COOKIE_ESTADO_ML, RUTA_COOKIE_ML } from "../estado-oauth";

export const dynamic = "force-dynamic";

/**
 * Primer paso de la conexión: manda al dueño a MercadoLibre a autorizar la app.
 *
 * La cookie guarda el `state` (ata la vuelta a quien la pidió, ver la ruta de
 * Tienda Nube) y el `code_verifier` de PKCE, que nunca sale del servidor y del
 * navegador del dueño: un código robado en la redirección no sirve sin él.
 */
export async function GET(req: Request) {
  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch {
    return NextResponse.redirect(new URL("/vender", req.url));
  }
  const cfg = configMercadoLibre();
  if (!cfg) return NextResponse.redirect(new URL("/integraciones?plataforma=mercadolibre&error=config", req.url));
  // Sin la clave no se puede guardar el token: mejor avisar ahora que
  // después de hacerle autorizar en la plataforma.
  if (!masterKeyStatus("integraciones").configured) {
    return NextResponse.redirect(new URL("/integraciones?plataforma=mercadolibre&error=clave", req.url));
  }

  const state = randomBytes(24).toString("base64url");
  const { verifier, challenge } = nuevoPkce();
  const res = NextResponse.redirect(urlAutorizacion(cfg, state, challenge));
  res.cookies.set(COOKIE_ESTADO_ML, `${storeId}.${state}.${verifier}`, {
    httpOnly: true, secure: true, sameSite: "lax", path: RUTA_COOKIE_ML, maxAge: 600,
  });
  return res;
}
