import { and, eq, inArray, sql } from "drizzle-orm";
import {
  ordenesExternasPendientes, productVariants, products, stockSyncPendiente, storeIntegrations,
  variantExternalLinks,
} from "@/db/schema";
import { openSecret, sealSecret } from "@/lib/crypto/secret-box";
import { esProveedor, type Proveedor, type PublicacionExterna } from "@/domain/sync-stock";
import { marcarParaSincronizar } from "@/domain/sync-pendiente";

/**
 * Conexión de una tienda de acá con su cuenta en una plataforma, y el
 * vínculo entre sus variantes y las publicaciones de allá.
 *
 * El token se guarda sellado (AES-GCM, src/lib/crypto/secret-box.ts) con AAD
 * `${storeId}:${provider}.token`: copiado a la fila de otra tienda no abre.
 */

/**
 * Los tokens de las plataformas se cifran con su propia clave maestra
 * (`INTEGRACIONES_MASTER_KEY`), no con la de ARCA: conectar Tienda Nube no
 * depende de que la facturación esté configurada, y al revés.
 */
const LLAVERO = "integraciones" as const;

const aadToken = (storeId: number, provider: Proveedor) => `${storeId}:${provider}.token`;
const aadRefresh = (storeId: number, provider: Proveedor) => `${storeId}:${provider}.refresh`;

export type Integracion = typeof storeIntegrations.$inferSelect;

export async function integracionDe(db: any, storeId: number, provider: Proveedor): Promise<Integracion | null> {
  const [row] = await db.select().from(storeIntegrations)
    .where(and(eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.provider, provider)));
  return row ?? null;
}

/** El token en claro, o null si la integración está desconectada. */
export function tokenDe(integracion: Integracion): string | null {
  if (!integracion.activa || !integracion.accessTokenSealed) return null;
  return openSecret(integracion.accessTokenSealed, aadToken(integracion.storeId, integracion.provider as Proveedor), LLAVERO);
}

/** Desde cuándo cuentan las órdenes de la plataforma: ver `conectadaEn`. */
export const ordenesDesde = (i: Integracion): Date => i.conectadaEn ?? i.createdAt;

export type TokensNuevos = { accessToken: string; refreshToken: string; expiresIn: number };

/** Margen antes del vencimiento: un token que vence en 2 minutos no se usa para una tanda de 50 empujes. */
const MARGEN_VENCIMIENTO_MS = 5 * 60_000;

/**
 * El token de acceso vigente, renovándolo si está por vencer.
 *
 * El refresh token de MercadoLibre es de UN uso: si dos procesos lo canjean a
 * la vez, el segundo recibe `invalid_grant` y, peor, el que guarda último
 * puede pisar el refresh nuevo con uno ya gastado. Eso deja la cuenta
 * desconectada hasta que el dueño vuelva a autorizar. Por eso la renovación
 * va con la fila bloqueada (`FOR UPDATE`): el segundo espera, vuelve a leer,
 * ve el token nuevo y no canjea nada.
 *
 * La llamada HTTP queda dentro de esa transacción a propósito. Solo bloquea a
 * otros que quieran renovar el mismo token, no a ventas ni a stock.
 */
export async function tokenVigente(
  db: any,
  storeId: number,
  provider: Proveedor,
  renovar: (refreshToken: string) => Promise<TokensNuevos>,
  ahora: () => Date = () => new Date(),
): Promise<string | null> {
  const vigente = (i: Integracion | undefined) =>
    i?.activa && i.accessTokenSealed &&
    (!i.tokenExpiresAt || i.tokenExpiresAt.getTime() - ahora().getTime() > MARGEN_VENCIMIENTO_MS);

  const integracion = await integracionDe(db, storeId, provider);
  if (!integracion?.activa || !integracion.accessTokenSealed) return null;
  if (vigente(integracion)) return tokenDe(integracion);

  return db.transaction(async (tx: any) => {
    const [fila] = await tx.select().from(storeIntegrations)
      .where(and(eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.provider, provider)))
      .for("update");
    if (!fila?.activa || !fila.accessTokenSealed) return null;
    // Otro proceso lo renovó mientras esperábamos el lock.
    if (vigente(fila)) return tokenDe(fila);
    if (!fila.refreshTokenSealed) throw new Error("TOKEN_VENCIDO");

    const refresh = openSecret(fila.refreshTokenSealed, aadRefresh(storeId, provider), LLAVERO);
    const nuevos = await renovar(refresh);
    await tx.update(storeIntegrations).set({
      accessTokenSealed: sealSecret(nuevos.accessToken, aadToken(storeId, provider), LLAVERO),
      refreshTokenSealed: sealSecret(nuevos.refreshToken, aadRefresh(storeId, provider), LLAVERO),
      tokenExpiresAt: new Date(ahora().getTime() + nuevos.expiresIn * 1000),
    }).where(eq(storeIntegrations.id, fila.id));
    return nuevos.accessToken;
  });
}

/**
 * Conecta (o reconecta) la tienda con su cuenta en la plataforma.
 *
 * Si se reconecta OTRA cuenta de la plataforma, los vínculos viejos apuntan a
 * publicaciones que ya no son de esta tienda: se borran, junto con lo que
 * quedaba por empujar. Reconectar la misma cuenta los conserva.
 */
export async function conectarIntegracion(
  db: any,
  input: {
    storeId: number; provider: Proveedor; externalStoreId: string; accessToken: string;
    /** Solo las plataformas cuyo token vence (MercadoLibre: 6 horas). */
    refreshToken?: string | null; tokenExpiresAt?: Date | null;
  },
): Promise<Integracion> {
  if (!esProveedor(input.provider)) throw new Error("PROVEEDOR_INVALIDO");
  const externalStoreId = input.externalStoreId?.trim();
  if (!externalStoreId || !input.accessToken) throw new Error("CONEXION_INCOMPLETA");

  return db.transaction(async (tx: any) => {
    const [deOtra] = await tx.select({ storeId: storeIntegrations.storeId }).from(storeIntegrations)
      .where(and(
        eq(storeIntegrations.provider, input.provider),
        eq(storeIntegrations.externalStoreId, externalStoreId),
      ));
    if (deOtra && deOtra.storeId !== input.storeId) throw new Error("CUENTA_DE_OTRA_TIENDA");

    const [previa] = await tx.select().from(storeIntegrations)
      .where(and(eq(storeIntegrations.storeId, input.storeId), eq(storeIntegrations.provider, input.provider)));
    const mismaCuenta = previa != null && previa.externalStoreId === externalStoreId;
    if (previa && !mismaCuenta) {
      await borrarVinculosYPendientes(tx, input.storeId, input.provider);
    }

    const valores = {
      externalStoreId,
      accessTokenSealed: sealSecret(input.accessToken, aadToken(input.storeId, input.provider), LLAVERO),
      refreshTokenSealed: input.refreshToken
        ? sealSecret(input.refreshToken, aadRefresh(input.storeId, input.provider), LLAVERO)
        : null,
      tokenExpiresAt: input.tokenExpiresAt ?? null,
      activa: true,
      ultimoError: null,
      // Reconectar la MISMA cuenta (un token vencido, una desconexión por
      // error) no cambia desde cuándo cuentan sus órdenes: las ventas hechas
      // mientras estuvo cortada siguen siendo ventas, y una cancelación de
      // una orden ya descontada tiene que volver. Solo una cuenta nueva
      // arranca de cero.
      conectadaEn: mismaCuenta ? (previa.conectadaEn ?? previa.createdAt) : new Date(),
    };
    const [row] = await tx.insert(storeIntegrations)
      .values({ storeId: input.storeId, provider: input.provider, ...valores })
      .onConflictDoUpdate({ target: [storeIntegrations.storeId, storeIntegrations.provider], set: valores })
      .returning();
    // Lo vinculado que quedó: la plataforma recibe el stock de acá apenas
    // vuelve a estar conectada.
    await marcarTodoLoVinculado(tx, input.storeId, input.provider);
    return row;
  });
}

/**
 * Corta la conexión: borra el token y deja de empujar. Los vínculos quedan,
 * para que reconectar la misma cuenta no obligue a vincular todo de nuevo.
 *
 * Las órdenes que estaban por procesarse también quedan: son ventas reales
 * de allá. Desconectada no se procesan; si se reconecta la misma cuenta, se
 * procesan; si se conecta otra, se borran (`borrarVinculosYPendientes`).
 */
export async function desconectarIntegracion(db: any, storeId: number, provider: Proveedor) {
  await db.transaction(async (tx: any) => {
    await tx.update(storeIntegrations)
      .set({ activa: false, accessTokenSealed: null, refreshTokenSealed: null, tokenExpiresAt: null })
      .where(and(eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.provider, provider)));
    await tx.delete(stockSyncPendiente)
      .where(and(eq(stockSyncPendiente.storeId, storeId), eq(stockSyncPendiente.provider, provider)));
  });
}

/**
 * La plataforma avisa que desinstalaron la app: lo mismo que desconectar.
 *
 * `soloSiInactiva`: para los avisos que llegan tarde. `store/redact` de
 * Tienda Nube llega hasta dos días después de desinstalar; si en el medio el
 * dueño reinstaló y reconectó, ese aviso viejo no puede cortar la conexión
 * nueva.
 */
export async function desconectarPorCuentaExterna(
  db: any, provider: Proveedor, externalStoreId: string, opts: { soloSiInactiva?: boolean } = {},
) {
  const [row] = await db.select({ storeId: storeIntegrations.storeId, activa: storeIntegrations.activa })
    .from(storeIntegrations)
    .where(and(eq(storeIntegrations.provider, provider), eq(storeIntegrations.externalStoreId, externalStoreId)));
  if (!row) return null;
  if (opts.soloSiInactiva && row.activa) return null;
  await desconectarIntegracion(db, row.storeId, provider);
  return { storeId: row.storeId as number };
}

export const COLCHON_MAXIMO = 1000;

/** Cambia el colchón y re-empuja todo: lo publicado depende de él. */
export async function guardarColchon(db: any, storeId: number, provider: Proveedor, colchon: number) {
  if (!Number.isInteger(colchon) || colchon < 0 || colchon > COLCHON_MAXIMO) throw new Error("COLCHON_INVALIDO");
  await db.transaction(async (tx: any) => {
    const [row] = await tx.update(storeIntegrations).set({ colchon })
      .where(and(eq(storeIntegrations.storeId, storeId), eq(storeIntegrations.provider, provider)))
      .returning({ id: storeIntegrations.id });
    if (!row) throw new Error("INTEGRACION_NO_ENCONTRADA");
    await marcarTodoLoVinculado(tx, storeId, provider);
  });
}

/** Re-empuja todo lo vinculado: para "Sincronizar todo" y al reconectar. */
export async function marcarTodoLoVinculado(tx: any, storeId: number, provider: Proveedor) {
  const vinculadas = await tx.selectDistinct({ variantId: variantExternalLinks.variantId })
    .from(variantExternalLinks)
    .where(and(eq(variantExternalLinks.storeId, storeId), eq(variantExternalLinks.provider, provider)));
  await marcarParaSincronizar(tx, storeId, vinculadas.map((v: { variantId: number }) => v.variantId));
}

async function borrarVinculosYPendientes(tx: any, storeId: number, provider: Proveedor) {
  await tx.delete(stockSyncPendiente)
    .where(and(eq(stockSyncPendiente.storeId, storeId), eq(stockSyncPendiente.provider, provider)));
  await tx.delete(ordenesExternasPendientes)
    .where(and(eq(ordenesExternasPendientes.storeId, storeId), eq(ordenesExternasPendientes.provider, provider)));
  await tx.delete(variantExternalLinks)
    .where(and(eq(variantExternalLinks.storeId, storeId), eq(variantExternalLinks.provider, provider)));
}

// ---------------------------------------------------------------------------
// Vinculación por SKU

/** Una publicación tal como la lista la plataforma. */
export type PublicacionListada = PublicacionExterna & {
  sku: string | null;
  titulo: string;
  /** Null: la plataforma no lleva stock de esto (stock infinito). */
  stock: number | null;
};

export type Propuesta = {
  publicacion: PublicacionListada;
  variantId: number;
  nombre: string;
  stockAca: number;
};

export type PropuestaVinculos = {
  /** Coinciden por SKU y todavía no están vinculadas. */
  nuevas: Propuesta[];
  yaVinculadas: number;
  /** Publicaciones sin SKU: no hay con qué cruzarlas. */
  sinSku: PublicacionListada[];
  /** Tienen SKU, pero acá no hay ninguna variante con ese SKU. */
  sinCoincidencia: PublicacionListada[];
  /** Dos publicaciones de allá con el mismo SKU: no se adivina cuál es. */
  skuRepetido: PublicacionListada[];
};

const normalizarSku = (s: string | null | undefined) => s?.trim() || null;

/**
 * Cruza las publicaciones de la plataforma con las variantes de acá por SKU,
 * sin escribir nada. Es la vista previa: el dueño ve qué se va a vincular, con
 * el stock de los dos lados, antes de que la plataforma reciba un número.
 */
export async function proponerVinculos(
  db: any,
  input: { storeId: number; provider: Proveedor; publicaciones: PublicacionListada[] },
): Promise<PropuestaVinculos> {
  const out: PropuestaVinculos = { nuevas: [], yaVinculadas: 0, sinSku: [], sinCoincidencia: [], skuRepetido: [] };

  const links = await db.select({
    externalProductId: variantExternalLinks.externalProductId,
    externalVariantId: variantExternalLinks.externalVariantId,
  }).from(variantExternalLinks)
    .where(and(eq(variantExternalLinks.storeId, input.storeId), eq(variantExternalLinks.provider, input.provider)));
  const claveLink = (p: PublicacionExterna) => `${p.externalProductId}|${p.externalVariantId ?? ""}`;
  const vinculadas = new Set((links as PublicacionExterna[]).map(claveLink));

  const porSku = new Map<string, PublicacionListada[]>();
  for (const p of input.publicaciones) {
    if (vinculadas.has(claveLink(p))) { out.yaVinculadas++; continue; }
    const sku = normalizarSku(p.sku);
    if (!sku) { out.sinSku.push(p); continue; }
    porSku.set(sku, [...(porSku.get(sku) ?? []), p]);
  }
  if (porSku.size === 0) return out;

  const skus = [...porSku.keys()];
  const variantes = await db.select({
    id: productVariants.id, sku: productVariants.sku, stock: productVariants.stock,
    nombreVariante: productVariants.name, nombreProducto: products.name,
  })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(eq(productVariants.storeId, input.storeId), inArray(productVariants.sku, skus)));
  const varPorSku = new Map((variantes as any[]).map((v) => [normalizarSku(v.sku)!, v]));

  for (const [sku, pubs] of porSku) {
    if (pubs.length > 1) { out.skuRepetido.push(...pubs); continue; }
    const v = varPorSku.get(sku);
    if (!v) { out.sinCoincidencia.push(pubs[0]); continue; }
    out.nuevas.push({
      publicacion: pubs[0], variantId: v.id, stockAca: v.stock,
      nombre: v.nombreVariante ? `${v.nombreProducto} — ${v.nombreVariante}` : v.nombreProducto,
    });
  }
  return out;
}

/**
 * Vincula lo propuesto y deja todo pendiente de empuje: lo primero que recibe
 * la plataforma es el stock de acá. Lo que ya estaba vinculado (otra pestaña,
 * otro dueño) se saltea sin error.
 */
export async function confirmarVinculos(
  db: any,
  input: { storeId: number; provider: Proveedor; vinculos: ({ variantId: number } & PublicacionExterna)[] },
): Promise<{ vinculadas: number }> {
  if (input.vinculos.length === 0) return { vinculadas: 0 };
  return db.transaction(async (tx: any) => {
    const ids = [...new Set(input.vinculos.map((v) => v.variantId))];
    const propias = await tx.select({ id: productVariants.id }).from(productVariants)
      .where(and(eq(productVariants.storeId, input.storeId), inArray(productVariants.id, ids)));
    if (propias.length !== ids.length) throw new Error("VARIANT_NOT_FOUND");

    const insertadas = await tx.insert(variantExternalLinks)
      .values(input.vinculos.map((v) => ({
        storeId: input.storeId, provider: input.provider, variantId: v.variantId,
        externalProductId: v.externalProductId, externalVariantId: v.externalVariantId,
      })))
      .onConflictDoNothing()
      .returning({ variantId: variantExternalLinks.variantId });
    await marcarParaSincronizar(tx, input.storeId, insertadas.map((r: { variantId: number }) => r.variantId));
    return { vinculadas: insertadas.length };
  });
}

/** Desvincula una variante: deja de empujarse y la plataforma queda como esté. */
export async function desvincularVariante(db: any, storeId: number, provider: Proveedor, variantId: number) {
  await db.transaction(async (tx: any) => {
    await tx.delete(variantExternalLinks).where(and(
      eq(variantExternalLinks.storeId, storeId), eq(variantExternalLinks.provider, provider),
      eq(variantExternalLinks.variantId, variantId),
    ));
    await tx.delete(stockSyncPendiente).where(and(
      eq(stockSyncPendiente.storeId, storeId), eq(stockSyncPendiente.provider, provider),
      eq(stockSyncPendiente.variantId, variantId),
    ));
  });
}

// ---------------------------------------------------------------------------
// Estado para la pantalla

export async function estadoIntegracion(db: any, storeId: number, provider: Proveedor) {
  const integracion = await integracionDe(db, storeId, provider);
  if (!integracion) return null;
  const contar = async (tabla: any, extra?: any) => {
    const [r] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(tabla)
      .where(and(eq(tabla.storeId, storeId), eq(tabla.provider, provider), extra));
    return r?.n ?? 0;
  };
  const [vinculadas, pendientes, conError, ordenesPendientes] = await Promise.all([
    contar(variantExternalLinks),
    contar(stockSyncPendiente),
    contar(stockSyncPendiente, sql`${stockSyncPendiente.intentos} > 0`),
    contar(ordenesExternasPendientes),
  ]);
  return {
    activa: integracion.activa,
    externalStoreId: integracion.externalStoreId,
    colchon: integracion.colchon,
    ultimaSincronizacion: integracion.ultimaSincronizacion,
    ultimoError: integracion.ultimoError,
    vinculadas, pendientes, conError, ordenesPendientes,
  };
}
