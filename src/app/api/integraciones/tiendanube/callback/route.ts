import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { requireStoreOwner } from "@/lib/session";
import { safeEquals } from "@/lib/crypto/secret-box";
import { conectarIntegracion } from "@/domain/integraciones";
import { ClienteTiendaNube, canjearCodigo, configTiendaNube } from "@/lib/tiendanube/api";
import { sincronizarDespues } from "@/lib/integraciones/sincronizar";
import { COOKIE_ESTADO, RUTA_COOKIE } from "../estado-oauth";

export const dynamic = "force-dynamic";

/**
 * Vuelta de Tienda Nube después de autorizar. Esta URL es la que se carga como
 * "URL de redirección" en el portal de partners.
 *
 * Canjea el código por el token, lo guarda sellado y suscribe los webhooks a
 * este mismo dominio. Lo vinculado de antes (si se reconecta la misma cuenta)
 * se empuja apenas termina.
 */
export async function GET(req: NextRequest) {
  const volver = (q: string) => {
    const res = NextResponse.redirect(new URL(`/integraciones?${q}`, req.url));
    res.cookies.set(COOKIE_ESTADO, "", { path: RUTA_COOKIE, maxAge: 0 });
    return res;
  };

  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch {
    return NextResponse.redirect(new URL("/vender", req.url));
  }
  const cfg = configTiendaNube();
  if (!cfg) return volver("error=config");

  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state") ?? "";
  const cookie = req.cookies.get(COOKIE_ESTADO)?.value ?? "";
  if (!code || !state || !safeEquals(cookie, `${storeId}.${state}`)) return volver("error=estado");

  try {
    const { accessToken, externalStoreId } = await canjearCodigo(cfg, code);
    await conectarIntegracion(db, { storeId, provider: "tiendanube", externalStoreId, accessToken });
    const cliente = new ClienteTiendaNube(cfg, externalStoreId, accessToken);
    await cliente.registrarWebhooks(new URL("/api/integraciones/tiendanube/webhook", req.url).toString());
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    console.error("[tiendanube] conexión:", msg);
    return volver(msg === "CUENTA_DE_OTRA_TIENDA" ? "error=otra_tienda" : "error=conexion");
  }
  sincronizarDespues(storeId);
  return volver("conectada=1");
}
