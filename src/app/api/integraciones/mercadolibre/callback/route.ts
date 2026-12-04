import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { requireStoreOwner } from "@/lib/session";
import { safeEquals } from "@/lib/crypto/secret-box";
import { conectarIntegracion } from "@/domain/integraciones";
import { canjearCodigo, configMercadoLibre } from "@/lib/mercadolibre/api";
import { sincronizarDespues } from "@/lib/integraciones/sincronizar";
import { COOKIE_ESTADO_ML, RUTA_COOKIE_ML } from "../estado-oauth";

export const dynamic = "force-dynamic";

/**
 * Vuelta de MercadoLibre después de autorizar. Es la "URI de redirect" de la
 * app y tiene que coincidir letra por letra con MERCADOLIBRE_REDIRECT_URI.
 *
 * Las notificaciones de órdenes no se suscriben desde acá (MercadoLibre no lo
 * permite por API): se configuran una vez en la app, en el DevCenter.
 */
export async function GET(req: NextRequest) {
  const volver = (q: string) => {
    const res = NextResponse.redirect(new URL(`/integraciones?plataforma=mercadolibre&${q}`, req.url));
    res.cookies.set(COOKIE_ESTADO_ML, "", { path: RUTA_COOKIE_ML, maxAge: 0 });
    return res;
  };

  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch {
    return NextResponse.redirect(new URL("/vender", req.url));
  }
  const cfg = configMercadoLibre();
  if (!cfg) return volver("error=config");

  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state") ?? "";
  const [cookieStore, cookieState, verifier] = (req.cookies.get(COOKIE_ESTADO_ML)?.value ?? "").split(".");
  if (!code || !state || !verifier || !safeEquals(`${cookieStore}.${cookieState}`, `${storeId}.${state}`)) {
    return volver("error=estado");
  }

  try {
    const t = await canjearCodigo(cfg, code, verifier);
    await conectarIntegracion(db, {
      storeId, provider: "mercadolibre", externalStoreId: t.userId,
      accessToken: t.accessToken, refreshToken: t.refreshToken || null,
      tokenExpiresAt: new Date(Date.now() + t.expiresIn * 1000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    console.error("[mercadolibre] conexión:", msg);
    return volver(
      msg === "CUENTA_DE_OTRA_TIENDA" ? "error=otra_tienda"
        : msg === "MASTER_KEY_FALTANTE" ? "error=clave"
        : "error=conexion",
    );
  }
  sincronizarDespues(storeId);
  return volver("conectada=1");
}
