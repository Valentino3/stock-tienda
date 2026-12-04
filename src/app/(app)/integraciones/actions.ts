"use server";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { requireStoreOwner } from "@/lib/session";
import {
  confirmarVinculos, desconectarIntegracion, guardarColchon, marcarTodoLoVinculado, proponerVinculos,
  type PropuestaVinculos,
} from "@/domain/integraciones";
import { esProveedor, type Proveedor } from "@/domain/sync-stock";
import { proponerVinculosPorNombre, type ParPorNombre } from "@/domain/comparar-catalogos";
import { conexion, sincronizarPlataforma } from "@/lib/integraciones/sincronizar";

/**
 * Todo `requireStoreOwner`: conectar el stock del local a otra plataforma es
 * decisión del dueño, no del mostrador.
 */

const MENSAJES: Record<string, string> = {
  COLCHON_INVALIDO: "El colchón tiene que ser un número entero entre 0 y 1000.",
  INTEGRACION_NO_ENCONTRADA: "La plataforma no está conectada.",
  NO_CONECTADA: "La plataforma no está conectada, o falta configurarla en el servidor.",
  PROVEEDOR_INVALIDO: "Plataforma inválida.",
  VARIANT_NOT_FOUND: "Alguna variante ya no existe. Volvé a buscar coincidencias.",
  TOKEN_VENCIDO: "La conexión venció. Desconectá y volvé a conectar la cuenta.",
  DEMASIADOS: "Son demasiados de una vez. Vinculá de a partes.",
};

function traducir(err: unknown) {
  const clave = err instanceof Error ? err.message : "";
  if (MENSAJES[clave]) return { error: MENSAJES[clave] };
  if (err instanceof Error && (err.name === "ErrorTiendaNube" || err.name === "ErrorMercadoLibre")) {
    return { error: err.message };
  }
  console.error("[integraciones]", err);
  return { error: "No se pudo completar la operación." };
}

function validar(provider: string): Proveedor {
  if (!esProveedor(provider)) throw new Error("PROVEEDOR_INVALIDO");
  return provider;
}

async function conectada(storeId: number, provider: Proveedor) {
  const c = await conexion(db, storeId, provider);
  if (!c) throw new Error("NO_CONECTADA");
  return c;
}

/** Vista previa: cruza por SKU sin escribir nada. */
export async function buscarCoincidencias(proveedor: string):
  Promise<{ ok: true; propuesta: PropuestaVinculos } | { error: string }> {
  const { storeId } = await requireStoreOwner();
  try {
    const provider = validar(proveedor);
    const publicaciones = await (await conectada(storeId, provider)).listarPublicaciones();
    const propuesta = await proponerVinculos(db, { storeId, provider, publicaciones });
    return { ok: true as const, propuesta };
  } catch (err) {
    return traducir(err);
  }
}

/**
 * Vincula lo que coincide. Vuelve a leer la plataforma y a cruzar en vez de
 * confiar en la lista que tiene el navegador: entre la vista previa y el
 * confirmar pudieron cambiar SKUs de los dos lados.
 */
export async function vincularCoincidencias(proveedor: string):
  Promise<{ ok: true; vinculadas: number } | { error: string }> {
  const { storeId } = await requireStoreOwner();
  try {
    const provider = validar(proveedor);
    const publicaciones = await (await conectada(storeId, provider)).listarPublicaciones();
    const { nuevas } = await proponerVinculos(db, { storeId, provider, publicaciones });
    const { vinculadas } = await confirmarVinculos(db, {
      storeId, provider, vinculos: nuevas.map((n) => ({ variantId: n.variantId, ...n.publicacion })),
    });
    await sincronizarPlataforma(db, storeId, provider);
    revalidatePath("/integraciones");
    return { ok: true as const, vinculadas };
  } catch (err) {
    return traducir(err);
  }
}

/** Vista previa por nombre parecido: no escribe nada. */
export async function buscarPorNombre(proveedor: string):
  Promise<{ ok: true; pares: ParPorNombre[] } | { error: string }> {
  const { storeId } = await requireStoreOwner();
  try {
    const provider = validar(proveedor);
    const publicaciones = await (await conectada(storeId, provider)).listarPublicaciones();
    return { ok: true as const, pares: await proponerVinculosPorNombre(db, { storeId, provider, publicaciones }) };
  } catch (err) {
    return traducir(err);
  }
}

const clavePar = (p: { variantId: number; externalProductId: string; externalVariantId: string | null }) =>
  `${p.variantId}|${p.externalProductId}|${p.externalVariantId ?? ""}`;

/**
 * Vincula los pares por nombre que el dueño tildó.
 *
 * El navegador manda qué pares eligió, pero solo se vinculan los que el
 * servidor vuelve a proponer ahora: una lista armada a mano (o vieja, si
 * entre la vista previa y el confirmar cambió algo) no puede atar una
 * variante a una publicación cualquiera.
 */
export async function vincularPorNombre(
  proveedor: string,
  elegidos: { variantId: number; externalProductId: string; externalVariantId: string | null }[],
): Promise<{ ok: true; vinculadas: number; descartadas: number } | { error: string }> {
  const { storeId } = await requireStoreOwner();
  try {
    const provider = validar(proveedor);
    if (!Array.isArray(elegidos) || elegidos.length === 0) return { ok: true as const, vinculadas: 0, descartadas: 0 };
    if (elegidos.length > 5000) throw new Error("DEMASIADOS");
    const publicaciones = await (await conectada(storeId, provider)).listarPublicaciones();
    const propuestos = new Map(
      (await proponerVinculosPorNombre(db, { storeId, provider, publicaciones }))
        .map((p) => [clavePar({ variantId: p.aca.variantId, ...p.publicacion }), p]),
    );
    const validos = elegidos.filter((e) => propuestos.has(clavePar(e)));
    const { vinculadas } = await confirmarVinculos(db, {
      storeId, provider,
      vinculos: validos.map((e) => ({
        variantId: e.variantId, externalProductId: e.externalProductId, externalVariantId: e.externalVariantId,
      })),
    });
    await sincronizarPlataforma(db, storeId, provider);
    revalidatePath("/integraciones");
    return { ok: true as const, vinculadas, descartadas: elegidos.length - validos.length };
  } catch (err) {
    return traducir(err);
  }
}

export async function guardarColchonAction(proveedor: string, colchon: number) {
  const { storeId } = await requireStoreOwner();
  try {
    const provider = validar(proveedor);
    await guardarColchon(db, storeId, provider, colchon);
    await sincronizarPlataforma(db, storeId, provider);
  } catch (err) {
    return traducir(err);
  }
  revalidatePath("/integraciones");
  return { ok: true as const };
}

/** "Sincronizar ahora": re-empuja todo lo vinculado y procesa lo pendiente. */
export async function sincronizarAhora(proveedor: string) {
  const { storeId } = await requireStoreOwner();
  try {
    const provider = validar(proveedor);
    await db.transaction((tx: any) => marcarTodoLoVinculado(tx, storeId, provider));
    const r = await sincronizarPlataforma(db, storeId, provider);
    if (!r) return { error: MENSAJES.NO_CONECTADA };
    revalidatePath("/integraciones");
    return { ok: true as const, empujadas: r.empuje.empujadas, fallidas: r.empuje.fallidas };
  } catch (err) {
    return traducir(err);
  }
}

export async function desconectar(proveedor: string) {
  const { storeId } = await requireStoreOwner();
  try {
    await desconectarIntegracion(db, storeId, validar(proveedor));
  } catch (err) {
    return traducir(err);
  }
  revalidatePath("/integraciones");
  return { ok: true as const };
}
