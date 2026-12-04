import { and, eq } from "drizzle-orm";
import { productVariants, products, variantExternalLinks } from "@/db/schema";
import type { Proveedor, PublicacionExterna } from "@/domain/sync-stock";
import type { PublicacionListada } from "@/domain/integraciones";

/**
 * Los dos catálogos lado a lado, para que el dueño alinee los SKU antes de
 * vincular. Solo lee: no vincula, no cambia SKUs, no toca stock.
 *
 * Lo que no cruza por SKU trae una sugerencia por nombre parecido. Es una
 * pista para quien corrige la planilla, nunca un vínculo: vincular por
 * nombre ataría el stock de una cosa a otra que se llama parecido.
 */

export type EstadoComparacion =
  /** Ya vinculada: comparte stock. */
  | "vinculada"
  /** Mismo SKU de los dos lados, falta apretar Vincular. */
  | "coincide"
  /** La publicación no tiene SKU. */
  | "sin_sku"
  /** Tiene SKU, pero acá ninguna variante lo tiene. */
  | "sku_no_existe"
  /** Dos publicaciones de allá con el mismo SKU. */
  | "sku_repetido";

export type VarianteAca = {
  variantId: number;
  nombre: string;
  sku: string | null;
  stock: number;
  activa: boolean;
};

export type FilaComparacion = {
  publicacion: PublicacionListada;
  estado: EstadoComparacion;
  /** La variante de acá que le corresponde (por vínculo o por SKU), si hay. */
  aca: VarianteAca | null;
  /** Si no cruza: la variante de acá con el nombre más parecido. */
  sugerencia: (VarianteAca & { parecido: number }) | null;
};

export type Comparacion = {
  filas: FilaComparacion[];
  /** Variantes de acá que no están en la plataforma (ni vinculadas ni con un SKU que exista allá). */
  soloAca: VarianteAca[];
};

/** Por debajo de esto, "parecido" es ruido: mejor ninguna sugerencia que una mala. */
export const PARECIDO_MINIMO = 0.5;

const normalizarSku = (s: string | null | undefined) => s?.trim() || null;
const clave = (p: PublicacionExterna) => `${p.externalProductId}|${p.externalVariantId ?? ""}`;

export async function compararCatalogos(
  db: any,
  input: { storeId: number; provider: Proveedor; publicaciones: PublicacionListada[] },
): Promise<Comparacion> {
  const [variantes, links] = await Promise.all([
    db.select({
      variantId: productVariants.id, sku: productVariants.sku, stock: productVariants.stock,
      nombreVariante: productVariants.name, nombreProducto: products.name,
      varianteActiva: productVariants.active, productoActivo: products.active,
      llevaStock: products.tracksStock,
    })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productVariants.storeId, input.storeId)),
    db.select({
      variantId: variantExternalLinks.variantId,
      externalProductId: variantExternalLinks.externalProductId,
      externalVariantId: variantExternalLinks.externalVariantId,
    })
      .from(variantExternalLinks)
      .where(and(eq(variantExternalLinks.storeId, input.storeId), eq(variantExternalLinks.provider, input.provider))),
  ]);

  // Las variantes que no llevan stock (un servicio, un ítem libre) no tienen
  // nada que sincronizar: no entran en la comparación.
  const aca: VarianteAca[] = (variantes as any[])
    .filter((v) => v.llevaStock !== false)
    .map((v) => ({
      variantId: v.variantId,
      nombre: v.nombreVariante ? `${v.nombreProducto} — ${v.nombreVariante}` : v.nombreProducto,
      sku: normalizarSku(v.sku),
      stock: v.stock,
      activa: v.varianteActiva && v.productoActivo,
    }));
  const porId = new Map(aca.map((v) => [v.variantId, v]));
  const porSku = new Map(aca.filter((v) => v.sku).map((v) => [v.sku!, v]));
  const vinculo = new Map((links as (PublicacionExterna & { variantId: number })[]).map((l) => [clave(l), l.variantId]));

  const skusAlla = new Map<string, number>();
  for (const p of input.publicaciones) {
    const sku = normalizarSku(p.sku);
    if (sku) skusAlla.set(sku, (skusAlla.get(sku) ?? 0) + 1);
  }

  // Primero lo que cruza seguro (vínculo o SKU): esas variantes no se
  // sugieren para otra publicación.
  const usadas = new Set<number>();
  const filas: FilaComparacion[] = input.publicaciones.map((publicacion) => {
    const sku = normalizarSku(publicacion.sku);
    const vinculada = vinculo.get(clave(publicacion));
    if (vinculada != null && porId.has(vinculada)) {
      usadas.add(vinculada);
      return { publicacion, estado: "vinculada", aca: porId.get(vinculada)!, sugerencia: null };
    }
    if (!sku) return { publicacion, estado: "sin_sku", aca: null, sugerencia: null };
    const porEseSku = porSku.get(sku) ?? null;
    if ((skusAlla.get(sku) ?? 0) > 1) return { publicacion, estado: "sku_repetido", aca: porEseSku, sugerencia: null };
    if (porEseSku) {
      usadas.add(porEseSku.variantId);
      return { publicacion, estado: "coincide", aca: porEseSku, sugerencia: null };
    }
    return { publicacion, estado: "sku_no_existe", aca: null, sugerencia: null };
  });

  // Después, sugerencias por nombre para lo que no cruzó, entre las
  // variantes que no quedaron tomadas.
  const libres = aca.filter((v) => !usadas.has(v.variantId)).map((v) => ({ v, firma: firma(v.nombre) }));
  for (const f of filas) {
    if (f.estado !== "sin_sku" && f.estado !== "sku_no_existe") continue;
    const buscada = firma(f.publicacion.titulo);
    let mejor: { v: VarianteAca; parecido: number } | null = null;
    for (const { v, firma: otra } of libres) {
      const parecido = similitud(buscada, otra);
      if (parecido >= PARECIDO_MINIMO && (!mejor || parecido > mejor.parecido)) mejor = { v, parecido };
    }
    f.sugerencia = mejor ? { ...mejor.v, parecido: mejor.parecido } : null;
  }

  const soloAca = aca.filter((v) => !usadas.has(v.variantId) && v.activa && !(v.sku && skusAlla.has(v.sku)));
  return { filas, soloAca };
}

// ---------------------------------------------------------------------------
// Parecido de nombres

type Firma = { palabras: Set<string>; bigramas: Set<string> };

/** Minúsculas, sin tildes ni signos: "Remera Básica (M)" y "remera basica m" son lo mismo. */
export function normalizarNombre(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9ñ]+/g, " ").trim();
}

function firma(nombre: string): Firma {
  const n = normalizarNombre(nombre);
  const palabras = new Set(n.split(" ").filter(Boolean));
  const junto = n.replace(/ /g, "");
  const bigramas = new Set<string>();
  for (let i = 0; i < junto.length - 1; i++) bigramas.add(junto.slice(i, i + 2));
  return { palabras, bigramas };
}

/**
 * Entre 0 y 1. Lo mejor de dos medidas: palabras en común (aguanta el orden
 * cambiado: "Mazo Pikachu" / "Pikachu Mazo") y pares de letras en común
 * (aguanta un error de tipeo: "Pikachu" / "Pickachu").
 */
export function similitud(a: Firma | string, b: Firma | string): number {
  const fa = typeof a === "string" ? firma(a) : a;
  const fb = typeof b === "string" ? firma(b) : b;
  return Math.max(jaccard(fa.palabras, fb.palabras), dice(fa.bigramas, fb.bigramas));
}

function jaccard(a: Set<string>, b: Set<string>) {
  if (a.size === 0 || b.size === 0) return 0;
  let comunes = 0;
  for (const x of a) if (b.has(x)) comunes++;
  return comunes / (a.size + b.size - comunes);
}

function dice(a: Set<string>, b: Set<string>) {
  if (a.size === 0 || b.size === 0) return 0;
  let comunes = 0;
  for (const x of a) if (b.has(x)) comunes++;
  return (2 * comunes) / (a.size + b.size);
}

// ---------------------------------------------------------------------------
// Qué hacer con cada fila

/** La instrucción concreta para cada fila de la comparación. */
export function queHacer(f: FilaComparacion, nombre: string): string {
  const sug = f.sugerencia;
  switch (f.estado) {
    case "vinculada":
      return f.aca && f.publicacion.stock != null && f.aca.stock !== f.publicacion.stock
        ? "Nada: la diferencia de stock se corrige sola en la próxima sincronización."
        : "Nada.";
    case "coincide":
      return "Apretar Vincular en Integraciones.";
    case "sku_repetido":
      return `Dejar una sola publicación de ${nombre} con este SKU (o cambiarle el SKU a las otras).`;
    case "sin_sku":
      if (sug?.sku) return `Cargarle el SKU ${sug.sku} en ${nombre} (si es "${sug.nombre}").`;
      if (sug) return `Cargarle el mismo SKU en ${nombre} y acá en "${sug.nombre}".`;
      return `Cargarle un SKU en ${nombre} y el mismo acá. Si acá no existe, darlo de alta.`;
    case "sku_no_existe":
      if (sug?.sku) return `Acá "${sug.nombre}" tiene SKU ${sug.sku}: usar el mismo de los dos lados.`;
      if (sug) return `Cargarle el SKU ${f.publicacion.sku} acá a "${sug.nombre}".`;
      return `Dar de alta el producto acá con SKU ${f.publicacion.sku}, o corregir el SKU en ${nombre}.`;
  }
}

// ---------------------------------------------------------------------------
// Vincular por nombre

/** Desde acá se proponen; por debajo, el parecido es demasiado flojo para ofrecerlo. */
export const PARECIDO_PROPUESTA = 0.6;
/** Desde acá la propuesta viene tildada; el resto lo tiene que tildar el dueño a mano. */
export const PARECIDO_SEGURO = 0.85;

export type ParPorNombre = {
  aca: VarianteAca;
  publicacion: PublicacionListada;
  parecido: number;
  /** Viene tildado en la pantalla: el parecido es alto. */
  sugerido: boolean;
};

/**
 * Para los productos de acá que todavía no comparten stock, la publicación
 * de la plataforma con el nombre más parecido. Para cuando los SKU de los dos
 * lados no se cargaron igual: el dueño revisa la lista y elige.
 *
 * Uno a uno: cada variante de acá y cada publicación aparecen a lo sumo una
 * vez. Se asignan de mayor a menor parecido, así "Remera M" se queda con
 * "Remera M" y no con "Remera L" solo porque se revisó primero.
 *
 * Quedan afuera los dos lados de lo que ya está vinculado y de lo que cruza
 * por SKU: eso se vincula por el camino del SKU, que es exacto.
 */
export async function proponerVinculosPorNombre(
  db: any,
  input: { storeId: number; provider: Proveedor; publicaciones: PublicacionListada[] },
): Promise<ParPorNombre[]> {
  const { filas, soloAca } = await compararCatalogos(db, input);

  // Publicaciones libres: ni vinculadas ni con un SKU que cruce (ni repetido).
  const libres = filas
    .filter((f) => f.estado === "sin_sku" || f.estado === "sku_no_existe")
    .map((f) => ({ publicacion: f.publicacion, firma: firma(f.publicacion.titulo) }));
  if (libres.length === 0 || soloAca.length === 0) return [];

  // Un catálogo chico se compara todo contra todo (agarra errores de tipeo:
  // "Pikachu" / "Pickachu"). Uno grande, solo contra las publicaciones que
  // comparten alguna palabra, para que la pantalla no tarde minutos.
  const todoContraTodo = libres.length * soloAca.length <= 2_000_000;
  const porPalabra = new Map<string, number[]>();
  libres.forEach((l, i) => {
    for (const p of l.firma.palabras) {
      if (p.length < 3) continue;
      porPalabra.set(p, [...(porPalabra.get(p) ?? []), i]);
    }
  });

  const candidatos: { aca: VarianteAca; i: number; parecido: number }[] = [];
  for (const v of soloAca) {
    const f = firma(v.nombre);
    const posibles = new Set<number>();
    if (todoContraTodo) libres.forEach((_, i) => posibles.add(i));
    else for (const p of f.palabras) for (const i of porPalabra.get(p) ?? []) posibles.add(i);
    for (const i of posibles) {
      const parecido = similitud(f, libres[i].firma);
      if (parecido >= PARECIDO_PROPUESTA) candidatos.push({ aca: v, i, parecido });
    }
  }

  candidatos.sort((a, b) => b.parecido - a.parecido);
  const tomadasAca = new Set<number>();
  const tomadasAlla = new Set<number>();
  const pares: ParPorNombre[] = [];
  for (const c of candidatos) {
    if (tomadasAca.has(c.aca.variantId) || tomadasAlla.has(c.i)) continue;
    tomadasAca.add(c.aca.variantId);
    tomadasAlla.add(c.i);
    pares.push({
      aca: c.aca, publicacion: libres[c.i].publicacion, parecido: c.parecido,
      sugerido: c.parecido >= PARECIDO_SEGURO,
    });
  }
  return pares.sort((a, b) => b.parecido - a.parecido || a.aca.nombre.localeCompare(b.aca.nombre, "es"));
}
