"use server";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { requireStoreOwner } from "@/lib/session";
import {
  confirmarVinculos, desconectarIntegracion, guardarColchon, integracionDe, marcarTodoLoVinculado,
  proponerVinculos, tokenDe, type PropuestaVinculos,
} from "@/domain/integraciones";
import { ClienteTiendaNube, configTiendaNube } from "@/lib/tiendanube/api";
import { sincronizarTienda } from "@/lib/integraciones/sincronizar";

/**
 * Todo `requireStoreOwner`: conectar el stock del local a otra plataforma es
 * decisión del dueño, no del mostrador.
 */

const MENSAJES: Record<string, string> = {
  COLCHON_INVALIDO: "El colchón tiene que ser un número entero entre 0 y 1000.",
  INTEGRACION_NO_ENCONTRADA: "Tienda Nube no está conectada.",
  NO_CONECTADA: "Tienda Nube no está conectada.",
  SIN_CONFIG: "Falta configurar la app de Tienda Nube en el servidor.",
  VARIANT_NOT_FOUND: "Alguna variante ya no existe. Volvé a buscar coincidencias.",
};

function traducir(err: unknown) {
  const clave = err instanceof Error ? err.message : "";
  if (MENSAJES[clave]) return { error: MENSAJES[clave] };
  if (err instanceof Error && err.name === "ErrorTiendaNube") return { error: err.message };
  console.error("[integraciones]", err);
  return { error: "No se pudo completar la operación." };
}

async function cliente(storeId: number) {
  const cfg = configTiendaNube();
  if (!cfg) throw new Error("SIN_CONFIG");
  const integracion = await integracionDe(db, storeId, "tiendanube");
  const token = integracion ? tokenDe(integracion) : null;
  if (!integracion || !token) throw new Error("NO_CONECTADA");
  return new ClienteTiendaNube(cfg, integracion.externalStoreId, token);
}

/** Vista previa: cruza por SKU sin escribir nada. */
export async function buscarCoincidencias():
  Promise<{ ok: true; propuesta: PropuestaVinculos } | { error: string }> {
  const { storeId } = await requireStoreOwner();
  try {
    const publicaciones = await (await cliente(storeId)).listarPublicaciones();
    const propuesta = await proponerVinculos(db, { storeId, provider: "tiendanube", publicaciones });
    return { ok: true as const, propuesta };
  } catch (err) {
    return traducir(err);
  }
}

/**
 * Vincula lo que coincide. Vuelve a leer Tienda Nube y a cruzar en vez de
 * confiar en la lista que tiene el navegador: entre la vista previa y el
 * confirmar pudieron cambiar SKUs de los dos lados.
 */
export async function vincularCoincidencias(): Promise<{ ok: true; vinculadas: number } | { error: string }> {
  const { storeId } = await requireStoreOwner();
  try {
    const publicaciones = await (await cliente(storeId)).listarPublicaciones();
    const { nuevas } = await proponerVinculos(db, { storeId, provider: "tiendanube", publicaciones });
    const { vinculadas } = await confirmarVinculos(db, {
      storeId, provider: "tiendanube",
      vinculos: nuevas.map((n) => ({ variantId: n.variantId, ...n.publicacion })),
    });
    await sincronizarTienda(db, storeId);
    revalidatePath("/integraciones");
    return { ok: true as const, vinculadas };
  } catch (err) {
    return traducir(err);
  }
}

export async function guardarColchonAction(colchon: number) {
  const { storeId } = await requireStoreOwner();
  try {
    await guardarColchon(db, storeId, "tiendanube", colchon);
    await sincronizarTienda(db, storeId);
  } catch (err) {
    return traducir(err);
  }
  revalidatePath("/integraciones");
  return { ok: true as const };
}

/** "Sincronizar ahora": re-empuja todo lo vinculado y procesa lo pendiente. */
export async function sincronizarAhora() {
  const { storeId } = await requireStoreOwner();
  try {
    await db.transaction((tx: any) => marcarTodoLoVinculado(tx, storeId, "tiendanube"));
    const r = await sincronizarTienda(db, storeId);
    if (!r) return { error: MENSAJES.NO_CONECTADA };
    revalidatePath("/integraciones");
    return { ok: true as const, empujadas: r.empuje.empujadas, fallidas: r.empuje.fallidas };
  } catch (err) {
    return traducir(err);
  }
}

export async function desconectar() {
  const { storeId } = await requireStoreOwner();
  try {
    await desconectarIntegracion(db, storeId, "tiendanube");
  } catch (err) {
    return traducir(err);
  }
  revalidatePath("/integraciones");
  return { ok: true as const };
}
