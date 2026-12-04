import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { requireStoreOwner } from "@/lib/session";
import { masterKeyStatus } from "@/lib/crypto/secret-box";
import { configTiendaNube, urlAutorizacion } from "@/lib/tiendanube/api";
import { COOKIE_ESTADO, RUTA_COOKIE } from "../estado-oauth";

export const dynamic = "force-dynamic";

/**
 * Primer paso de la conexión: manda al dueño a Tienda Nube a autorizar la app.
 *
 * El `state` va en una cookie atada a esta tienda y vuelve en la redirección:
 * sin eso, cualquiera podría hacer que el navegador del dueño termine una
 * autorización ajena y conectar el stock del local a una cuenta que no es suya.
 */
export async function GET(req: Request) {
  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch {
    return NextResponse.redirect(new URL("/vender", req.url));
  }
  const cfg = configTiendaNube();
  if (!cfg) return NextResponse.redirect(new URL("/integraciones?error=config", req.url));
  // Sin la clave no se puede guardar el token: mejor avisar ahora que
  // después de hacerle autorizar en la plataforma.
  if (!masterKeyStatus("integraciones").configured) {
    return NextResponse.redirect(new URL("/integraciones?error=clave", req.url));
  }

  const state = randomBytes(24).toString("base64url");
  const res = NextResponse.redirect(urlAutorizacion(cfg, state));
  res.cookies.set(COOKIE_ESTADO, `${storeId}.${state}`, {
    httpOnly: true, secure: true, sameSite: "lax", path: RUTA_COOKIE, maxAge: 600,
  });
  return res;
}
