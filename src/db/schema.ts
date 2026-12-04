import {
  pgTable, text, timestamp, boolean, integer, smallint, numeric, jsonb, date, pgEnum, index,
  uniqueIndex, primaryKey, check, pgSequence, type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";
// Type-only: se borra al compilar, así que no crea ciclo con domain/import.ts
// (que sí importa valores de este archivo).
import type { ValidatedRow } from "@/domain/import";

// ---- multi-tienda (tenancy) ----
// Cada tienda es un tenant aislado. Los usuarios pertenecen a una tienda
// (user.storeId); el super-admin de plataforma tiene storeId null. Toda tabla
// de dominio raíz lleva storeId; las hijas lo heredan por su parent.
export const stores = pgTable("stores", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  // Rubro del comercio. Decide qué muestra la app: navegación, etiquetas y qué
  // atributos de catálogo existen. NUNCA decide cómo se cobra — ver la nota en
  // src/lib/verticals/index.ts.
  //
  // Va acá y no en una tabla aparte como store_fiscal_config: resolveActiveStore
  // ya hace un SELECT sobre stores en CADA request, y el rubro se necesita en
  // el 100% de ellos para armar el shell. La config fiscal se necesita en el 1%.
  //
  // `text` y no pgEnum: agregar un rubro tiene que ser un deploy, no una
  // migración con ALTER TYPE. El conjunto válido lo valida el registro, que
  // ante un valor desconocido cae a 'retail' en vez de romper la pantalla.
  businessType: text("business_type").notNull().default("retail"),
  /**
   * Ultimo numero de remito entregado. El proximo es este mas uno.
   *
   * Vive en `stores` y no en `store_fiscal_config` porque el remito NO es
   * fiscal: un comercio que nunca facturo igual entrega remitos.
   *
   * Se incrementa con `UPDATE ... RETURNING` adentro de la transaccion de la
   * venta. Esa forma toma un lock de fila sobre la tienda, que es lo que
   * serializa dos ventas simultaneas sin depender de ningun otro lock — y sin
   * el cual dos cajeros podrian entregar el mismo numero.
   */
  remitoUltimoNumero: integer("remito_ultimo_numero").notNull().default(0),
  /**
   * Tienda de prueba: existe en la MISMA base que las reales, para poder
   * verificar un deploy contra la infraestructura de verdad —Neon, el navegador
   * del mostrador, la impresora— sin ensuciar los datos de un local que vende.
   *
   * No es cosmetico. Prende dos cosas:
   *   1. La app muestra una banda permanente, para que nadie confunda esta
   *      tienda con la suya.
   *   2. `requireFiscalConfig` RECHAZA emitir en ambiente produccion. El kill
   *      switch ARCA_ALLOW_PRODUCCION es global al servidor, asi que en
   *      produccion esta en true y sin esta guarda una prueba emitiria una
   *      factura REAL ante ARCA. Homologacion si: es justamente donde se
   *      prueba el camino fiscal entero sin consecuencias.
   */
  esPrueba: boolean("es_prueba").notNull().default(false),
});

// ---- better-auth ----
// Reconciliado contra `npx @better-auth/cli generate` corrido con la config
// real de Task 3 (src/lib/auth.ts: drizzleAdapter + admin plugin). El
// generador no aplica NOT NULL/DEFAULT a nivel de DB en `role`/`banned`
// (better-auth los resuelve en la capa de aplicación vía `defaultRole`) y
// agrega `$onUpdate` en `updatedAt` + índices; se mantuvo tal cual generó.
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
  role: text("role"), // 'superadmin' | 'owner' | 'employee' (default "employee" por better-auth)
  // Tienda a la que pertenece el usuario. null = super-admin de plataforma.
  storeId: integer("store_id").references(() => stores.id),
  banned: boolean("banned").default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires"),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .$onUpdate(() => new Date()),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  impersonatedBy: text("impersonated_by"),
}, (table) => [index("session_userId_idx").on(table.userId)]);

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .$onUpdate(() => new Date()),
}, (table) => [index("account_userId_idx").on(table.userId)]);

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
}, (table) => [index("verification_identifier_idx").on(table.identifier)]);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.userId], references: [user.id] }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.userId], references: [user.id] }),
}));

// ---- dominio ----
// `efectivo_usd`: billetes de dólar. Va al final y como valor nuevo, no como
// "efectivo con moneda": todo lo que hoy suma `method = 'efectivo'` (el arqueo
// en pesos, ante todo) tiene que seguir sin ver los dólares, y así no hay que
// tocar ninguna de esas consultas.
export const paymentMethodEnum = pgEnum("payment_method", ["efectivo", "transferencia", "tarjeta", "cuenta", "efectivo_usd"]);
// Movimientos de cuenta corriente de un cliente.
//   cargo     — suma deuda. Con `saleId`, es una venta a cuenta. Sin `saleId`,
//               un cargo manual (una deuda de la libreta, algo que se llevó sin
//               pasar por la caja) y `note` es el motivo.
//   pago      — el cliente cancela: resta deuda.
//   anulacion — se anuló la venta que originó un cargo: lo revierte. Es un
//               movimiento propio y no un pago, para que el historial muestre
//               por qué bajó la deuda sin inventar plata que nunca entró.
//   credito   — el cliente deja plata a cuenta por adelantado (la inscripción a
//               un torneo, una seña). Resta del saldo igual que un pago, pero
//               NO cancela una deuda: por eso es un tipo propio. Con `pago`,
//               "Total pagado" diría que canceló algo que nunca debió, y no
//               habría forma de reportar cuánto se cobró por adelantado.
//   ajuste    — baja deuda SIN que entre plata: un descuento, una deuda que se
//               perdona, un error de carga. Nunca tiene medio ni caja, y `note`
//               es el motivo. Es un tipo propio y no un `pago` por la misma
//               razón que `credito`: "Total pagado" no puede incluir plata que
//               nunca entró.
//
// Un movimiento mal cargado no se borra ni se edita: se ANULA (`voided`) y
// deja de contar, pero queda en el historial con quién, cuándo y por qué.
export const clientMovementTypeEnum = pgEnum("client_movement_type", ["cargo", "pago", "anulacion", "credito", "ajuste"]);
// `venta_externa`: lo que se vendió en otra plataforma (Tienda Nube,
// MercadoLibre) y se descuenta acá. Ver src/domain/sync-stock.ts.
export const movementTypeEnum = pgEnum("movement_type", ["venta", "reposicion", "ajuste", "anulacion", "venta_externa"]);
// Movimientos de efectivo que SALEN de la caja (restan del esperado al cerrar):
// gasto = compra/pago operativo (empleado); egreso = retiro de efectivo (dueño).
export const cashMovementKindEnum = pgEnum("cash_movement_kind", ["gasto", "egreso"]);

/**
 * Lista de precios con la que se cobró una línea.
 *
 * `venta` resuelve `price ?? basePrice`, que es lo que la app cobró siempre;
 * las otras dos leen `priceCash` y `priceWholesale`, que hasta ahora eran
 * informativas.
 *
 * pgEnum y no `text` porque es un conjunto cerrado nuestro, igual que
 * `paymentMethodEnum`. Agregar una cuarta lista exige de todas formas una
 * columna nueva en `product_variants`, o sea una migración: el `ALTER TYPE`
 * viaja gratis con ella.
 */
export const priceListEnum = pgEnum("price_list", ["venta", "efectivo", "mayorista"]);

// ---- gastronomía ----
// Conjuntos cerrados nuestros, no códigos de un tercero: van como pgEnum y en
// castellano, igual que paymentMethod y movementType. (Los códigos de ARCA sí
// son smallint, porque los define el organismo.)
export const tableShapeEnum = pgEnum("table_shape", ["rect", "circle"]);
export const orderStatusEnum = pgEnum("order_status", ["abierta", "a_cobrar", "pagada", "cancelada"]);
export const floorMarkerTypeEnum = pgEnum("floor_marker_type", ["puerta", "pared", "ventana", "barra"]);

export const products = pgTable("products", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  // Identidad de un producto dado de alta sin conexión (típicamente en una
  // feria, con mercadería que no estaba en el catálogo). Mismo criterio que
  // sales.uid y clients.uid.
  uid: text("uid"),
  storeId: integer("store_id").notNull().references(() => stores.id),
  name: text("name").notNull(),
  category: text("category"), // texto libre, opcional (agrupar/filtrar catálogo)
  /**
   * Estación de la cocina que prepara este plato: "cocina", "barra",
   * "plancha", "postres". Texto libre y no enum: cada local arma sus
   * estaciones, y agregar una no puede ser una migración.
   *
   * null = no se manda a ninguna estación. Es lo correcto para un comercio de
   * retail, donde nada se "prepara", y también para una gaseosa que el mozo
   * saca de la heladera.
   */
  station: text("station"),
  /**
   * Día operativo (ver diaOperativo en src/lib/dates.ts) en que la cocina lo
   * marcó agotado. Es una fecha y no un booleano para que se apague solo al
   * día siguiente, sin cron y sin que nadie se acuerde de destildarlo: el
   * salmón que se acabó el viernes no puede seguir agotado el sábado.
   */
  soldOutOn: date("sold_out_on", { mode: "string" }),
  basePrice: numeric("base_price", { precision: 12, scale: 2, mode: "number" }).notNull(),
  /**
   * Precio de VENTA en dólares. null = este producto no se ata a la cotización
   * y el recálculo no lo toca.
   *
   * ⚠️ No confundir con `product_variants.costUsd`, que es historia de compra y
   * NUNCA se recalcula. Éste es una decisión comercial y existe justamente para
   * ser recalculado: `base_price = redondear(base_price_usd × cotización)`.
   *
   * Vive también acá y no solo en la variante porque la variante default de un
   * producto cargado a mano tiene `price = null` y el precio real está en
   * `basePrice`. Con el USD solo en la variante, ese producto —que es la mayor
   * parte de un catálogo cargado a mano— quedaría afuera del recálculo.
   */
  basePriceUsd: numeric("base_price_usd", { precision: 12, scale: 2, mode: "number" }),
  /**
   * Si es false, vender este producto NO mueve stock: no descuenta, no lo
   * frena el guard de existencias y no aparece en los avisos de stock bajo.
   *
   * Es lo que permite vender algo que no se cuenta por unidades: un plato, una
   * hora de trabajo, un recargo por delivery, el cubierto. La alternativa
   * —hacer `sale_items.variantId` nullable— convertía seis innerJoin en
   * leftJoin y volvía normal el descarte silencioso de líneas que hoy es
   * imposible. Un menú ES un catálogo: el plato necesita precio, búsqueda,
   * reportes y descripción en la factura.
   *
   * `stock` y `lowStockThreshold` siguen existiendo en la fila con sus
   * defaults; simplemente nadie los mira.
   */
  tracksStock: boolean("tracks_stock").notNull().default(true),
  lowStockThreshold: integer("low_stock_threshold").notNull().default(3),
  /**
   * En promoción. Lo único que hace es que sus ventas comisionen a un
   * porcentaje distinto: se copia a `sale_items.isPromo` al vender y NUNCA se
   * lee para calcular un período pasado. No toca el precio — para eso están
   * las listas y el descuento.
   *
   * Sin vigencia (`desde`/`hasta`) a propósito: eso es un modelo temporal
   * entero, con su tabla y sus períodos superpuestos, y el snapshot en la línea
   * ya resuelve el problema real de que la promo termine.
   */
  isPromo: boolean("is_promo").notNull().default(false),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("products_store_idx").on(t.storeId),
  // Filtro por categoría en el inventario.
  index("products_store_category_idx").on(t.storeId, t.category),
  // Reenviar el mismo lote de sincronización no puede crear el producto dos veces.
  uniqueIndex("products_store_uid_idx").on(t.storeId, t.uid),
]);

export const productVariants = pgTable("product_variants", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  // Ver products.uid. Las ventas offline de un producto nuevo referencian la
  // variante por acá, porque su id lo asigna el servidor al sincronizar.
  uid: text("uid"),
  storeId: integer("store_id").notNull().references(() => stores.id),
  productId: integer("product_id").notNull().references(() => products.id),
  // '' para la variante default de productos sin variantes reales (UI la oculta)
  name: text("name").notNull().default(""),
  sku: text("sku"),
  stock: integer("stock").notNull().default(0),
  price: numeric("price", { precision: 12, scale: 2, mode: "number" }), // null => hereda basePrice
  /**
   * Precio de VENTA en dólares de esta variante. null = hereda el del producto
   * (`products.basePriceUsd`), igual que `price` hereda `basePrice`.
   *
   * El recálculo escribe en el nivel donde vive el USD: si el USD está en el
   * producto se escribe `products.basePrice` y las variantes que heredan siguen
   * heredando; si está acá, se escribe `price`.
   */
  priceUsd: numeric("price_usd", { precision: 12, scale: 2, mode: "number" }),
  // Listas de precio alternativas. Desde la migración 0026 SE COBRAN: el cajero
  // elige la lista por línea en el carrito y `resolverPrecio` las usa. Un null
  // significa "esta variante no tiene esa lista" y la venta por esa lista se
  // rechaza con PRICE_LIST_NOT_SET, nunca cae al precio de venta.
  priceCash: numeric("price_cash", { precision: 12, scale: 2, mode: "number" }), // "efectivo menor"
  priceWholesale: numeric("price_wholesale", { precision: 12, scale: 2, mode: "number" }),
  // Costos de reposición. Se guardan tal cual los carga el comercio: costArs NO
  // se recalcula desde costUsd, porque cada compra se cerró a una cotización
  // distinta y recalcular pisaría el dato real. Es la diferencia exacta con
  // `priceUsd`, que SÍ se recalcula: uno es lo que pagaste, el otro lo que
  // decidís cobrar.
  costUsd: numeric("cost_usd", { precision: 12, scale: 2, mode: "number" }),
  costArs: numeric("cost_ars", { precision: 12, scale: 2, mode: "number" }),
  supplier: text("supplier"),
  supplierSku: text("supplier_sku"),
  active: boolean("active").notNull().default(true),
  setName: text("set_name"),
  condition: text("condition"),
  foil: boolean("foil").notNull().default(false),
  language: text("language"),
  // SKU único POR TIENDA (no global): dos tiendas pueden reusar el mismo SKU.
  // sku null se permite repetido (Postgres trata NULL como distinto).
}, (t) => [
  uniqueIndex("product_variants_store_sku_idx").on(t.storeId, t.sku),
  // El join de la tabla de inventario entra por acá: sin este índice, cada
  // consulta con filtros escanea product_variants entera.
  index("product_variants_product_id_idx").on(t.productId),
  // Filtros del inventario. Todos arrancan por store_id porque toda consulta
  // está scopeada por tienda.
  index("product_variants_store_active_idx").on(t.storeId, t.active),
  index("product_variants_store_stock_idx").on(t.storeId, t.stock),
  index("product_variants_store_supplier_idx").on(t.storeId, t.supplier),
  uniqueIndex("product_variants_store_uid_idx").on(t.storeId, t.uid),
  // El recálculo por dólar y el filtro "sin precio en dólares" entran por acá.
  index("product_variants_store_price_usd_idx").on(t.storeId, t.priceUsd),
]);

/**
 * Cómo esta tienda convierte dólares a pesos.
 *
 * Tabla 1:1 y NO una columna en `stores`, por dos motivos y el segundo decide:
 *
 *  1. `resolveActiveStore` hace un SELECT sobre `stores` en cada request. Ahí
 *     va lo que se necesita siempre (el rubro); la cotización se necesita en
 *     una sola pantalla, igual que la config fiscal.
 *  2. `reservarNumeroDeRemito` hace `UPDATE stores ... RETURNING` dentro de la
 *     transacción de CADA venta, y eso toma un lock de fila sobre la tienda.
 *     Con la cotización ahí, un recálculo de miles de filas bloquearía todas
 *     las ventas del local mientras corre. El precedente de
 *     `remitoUltimoNumero` existe POR ese lock, no a pesar de él.
 */
export const storePricingConfig = pgTable("store_pricing_config", {
  storeId: integer("store_id").primaryKey().references(() => stores.id),
  /** Pesos por dólar. null = todavía no se cargó y no se puede recalcular. */
  usdRate: numeric("usd_rate", { precision: 12, scale: 2, mode: "number" }),
  usdRateUpdatedAt: timestamp("usd_rate_updated_at"),
  usdRateUpdatedBy: text("usd_rate_updated_by").references(() => user.id),
  /** 'nearest' | 'up'. Ver PASOS_REDONDEO en src/domain/pricing-usd.ts. */
  roundingMode: text("rounding_mode").notNull().default("nearest"),
  roundingStep: integer("rounding_step").notNull().default(100),
  /**
   * Descuento de cada lista respecto del precio de venta, en porcentaje.
   *
   * null = el recálculo NO toca esa lista. Es el default y es la propiedad de
   * no-regresión: una tienda que no los configura recalcula solo el precio de
   * venta y sus listas cargadas a mano quedan intactas.
   */
  cashPct: numeric("cash_pct", { precision: 5, scale: 2, mode: "number" }),
  wholesalePct: numeric("wholesale_pct", { precision: 5, scale: 2, mode: "number" }),
  /**
   * Cuándo se aplicó el último recálculo. Lo compara el dispositivo contra la
   * fecha de su snapshot: si el catálogo guardado es anterior, sigue cobrando
   * los precios viejos y hay que avisarlo.
   */
  pricesUpdatedAt: timestamp("prices_updated_at"),
  /**
   * De dónde sale la cotización base: 'manual' (`usd_rate`, la carga el dueño)
   * o 'blue' | 'oficial' (la tabla `cotizaciones`, que se refresca sola).
   * Default 'manual': una tienda que no toca nada sigue como antes.
   */
  usdFuente: text("usd_fuente").notNull().default("manual"),
  /**
   * Pesos que se suman a la base: "blue + $15". Va en pesos y no en porcentaje
   * porque así lo dice el dueño. Default 0 = la efectiva es la base.
   */
  usdRecargo: numeric("usd_recargo", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  check("store_pricing_config_usd_fuente_valida", sql`${t.usdFuente} in ('manual', 'blue', 'oficial')`),
  check("store_pricing_config_usd_recargo_no_negativo", sql`${t.usdRecargo} >= 0`),
]);

/**
 * Última cotización bajada de dolarapi.com, una fila por fuente.
 *
 * Global y no por tienda: el blue es el mismo para todos. Se refresca cuando
 * alguien la pide y el dato tiene más de 30 minutos (ver
 * `src/domain/cotizacion.ts`); no hay cron.
 */
export const cotizaciones = pgTable("cotizaciones", {
  /** 'blue' | 'oficial'. */
  fuente: text("fuente").primaryKey(),
  compra: numeric("compra", { precision: 12, scale: 2, mode: "number" }),
  /** La que se usa: el precio al que el mercado te vende el dólar. */
  venta: numeric("venta", { precision: 12, scale: 2, mode: "number" }).notNull(),
  /** Cuándo la bajamos nosotros, no la fecha que informa la API. */
  obtenidaEn: timestamp("obtenida_en").notNull(),
}, (t) => [
  check("cotizaciones_fuente_valida", sql`${t.fuente} in ('blue', 'oficial')`),
  check("cotizaciones_venta_positiva", sql`${t.venta} > 0`),
]);

/**
 * Una fila del plan de recálculo: qué se toca y con qué valores.
 *
 * En `nivel: "producto"`, `price` es `products.base_price` y las dos listas van
 * en null — esas columnas solo existen en la variante. En `nivel: "variante"`
 * son las tres columnas de `product_variants`, y un null en `despues` significa
 * "no tocar esa columna", nunca "ponerla en null".
 */
export type PriceRecalcTarget = {
  /** Dónde vive el USD, que es también dónde se escribe el precio. */
  nivel: "producto" | "variante";
  productId: number;
  variantId: number | null;
  nombre: string;
  usd: number;
  antes: { price: number | null; priceCash: number | null; priceWholesale: number | null };
  despues: { price: number | null; priceCash: number | null; priceWholesale: number | null };
};

/**
 * Un recálculo de precios, previsualizado y quizá aplicado.
 *
 * Mismo ciclo que `import_batches` —se planifica, se muestra, se confirma una
 * sola vez— porque es el mismo problema: un efecto masivo que hay que poder
 * leer antes de que ocurra. `rows` guarda antes y después de cada objetivo, y
 * es lo que permite deshacer.
 */
export const priceRecalcBatches = pgTable("price_recalc_batches", {
  id: text("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  createdBy: text("created_by").notNull().references(() => user.id),
  // Los parámetros quedan congelados en el lote: la config puede cambiar entre
  // la previsualización y la confirmación, y lo que se aplica tiene que ser
  // exactamente lo que el dueño leyó en pantalla.
  usdRate: numeric("usd_rate", { precision: 12, scale: 2, mode: "number" }).notNull(),
  roundingMode: text("rounding_mode").notNull(),
  roundingStep: integer("rounding_step").notNull(),
  cashPct: numeric("cash_pct", { precision: 5, scale: 2, mode: "number" }),
  wholesalePct: numeric("wholesale_pct", { precision: 5, scale: 2, mode: "number" }),
  rows: jsonb("rows").$type<PriceRecalcTarget[]>().notNull(),
  changed: integer("changed").notNull().default(0),
  unchanged: integer("unchanged").notNull().default(0),
  /** Sin precio en dólares: no se tocan. */
  skipped: integer("skipped").notNull().default(0),
  /**
   * Variantes que heredarían el USD del producto pero tienen `price` propio en
   * pesos, así que su precio efectivo NO se mueve. Se cuenta aparte porque es
   * la única forma de que el dueño entienda por qué recalculó y el mostrador
   * sigue cobrando lo mismo.
   */
  overridden: integer("overridden").notNull().default(0),
  /** 'pending' | 'confirmed' | 'reverted'. */
  status: text("status").notNull().default("pending"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  confirmedAt: timestamp("confirmed_at"),
  revertedAt: timestamp("reverted_at"),
  revertedBy: text("reverted_by").references(() => user.id),
}, (t) => [
  index("price_recalc_batches_store_status_idx").on(t.storeId, t.status),
]);

// NOTA: existe además un índice único parcial `cash_sessions_one_open_idx`
// que garantiza a nivel de DB como máximo una caja abierta POR TIENDA. Con
// multi-tienda pasó de `((1)) WHERE closed_at IS NULL` (una global) a
// `(store_id) WHERE closed_at IS NULL` (ver la migración de multi-tienda). No
// se modela con drizzle-kit porque es un índice único parcial sobre expresión.
// Ver `src/domain/cash.ts` (openCashSession) para el manejo del error 23505.
export const cashSessions = pgTable("cash_sessions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  openedAt: timestamp("opened_at").notNull().defaultNow(),
  closedAt: timestamp("closed_at"),
  openedBy: text("opened_by").notNull().references(() => user.id),
  closedBy: text("closed_by").references(() => user.id),
  openingCash: numeric("opening_cash", { precision: 12, scale: 2, mode: "number" }).notNull(),
  expectedCash: numeric("expected_cash", { precision: 12, scale: 2, mode: "number" }),
  totalTransfer: numeric("total_transfer", { precision: 12, scale: 2, mode: "number" }),
  totalCard: numeric("total_card", { precision: 12, scale: 2, mode: "number" }),
  countedCash: numeric("counted_cash", { precision: 12, scale: 2, mode: "number" }),
  difference: numeric("difference", { precision: 12, scale: 2, mode: "number" }),
  notes: text("notes"),
  /**
   * La caja en dólares: billetes que entran por `efectivo_usd`. Se arquea
   * aparte y en dólares, nunca convertida: un faltante de US$ 20 es un
   * faltante de US$ 20, no de "lo que valían a la cotización de esa hora".
   *
   * `openingUsd` con default 0 para que el código anterior siga abriendo
   * cajas; los otros, null mientras la caja está abierta (igual que los de
   * pesos) y en las cajas que nunca tocaron dólares.
   */
  openingUsd: numeric("opening_usd", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  expectedUsd: numeric("expected_usd", { precision: 12, scale: 2, mode: "number" }),
  countedUsd: numeric("counted_usd", { precision: 12, scale: 2, mode: "number" }),
  differenceUsd: numeric("difference_usd", { precision: 12, scale: 2, mode: "number" }),
}, (t) => [
  check("cash_sessions_opening_usd_no_negativo", sql`${t.openingUsd} >= 0`),
]);

export const sales = pgTable("sales", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  // Clave de idempotencia generada por el navegador (crypto.randomUUID) al
  // armar el carrito. Si la respuesta de submitSale se pierde por un corte de
  // red, el vendedor reintenta con el MISMO uid y createSale devuelve la venta
  // que ya había entrado en vez de cobrar dos veces. null para las ventas
  // anteriores a esta columna y para cualquier alta que no venga del mostrador.
  uid: text("uid"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  /**
   * A quién se le ACREDITA la venta. Es el eje comercial: `getSellerSalesSummary`
   * agrupa por acá y sobre eso se liquidan las comisiones.
   *
   * Se puede elegir en el mostrador, así que puede no ser el usuario de la
   * sesión: un empleado anota la venta de un compañero que no está. Por eso
   * `createSale` valida que sea un usuario ACTIVO de ESTA tienda — el id llega
   * del navegador y acá se paga plata.
   */
  sellerId: text("seller_id").notNull().references(() => user.id),
  /**
   * Quién la ANOTÓ. Es el eje operativo, y sale siempre de la sesión.
   *
   * Son dos columnas y no una porque son dos preguntas distintas. Sin ésta, un
   * empleado puede mover una comisión a cualquiera sin dejar rastro, y la
   * comisión deja de ser defendible cuando se discute. Es también la que
   * permite que quien anotó una venta ajena la siga viendo en su historial.
   */
  registeredBy: text("registered_by").notNull().references(() => user.id),
  cashSessionId: integer("cash_session_id").notNull().references(() => cashSessions.id),
  total: numeric("total", { precision: 12, scale: 2, mode: "number" }).notNull(),
  // Descuento general resuelto ($) sobre el subtotal; `total` ya es el neto final.
  discountAmount: numeric("discount_amount", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  paymentMethod: paymentMethodEnum("payment_method").notNull(),
  // Cliente de cuenta corriente (solo cuando paymentMethod = "cuenta").
  clientId: integer("client_id").references(() => clients.id),
  voided: boolean("voided").notNull().default(false),
  voidedAt: timestamp("voided_at"),
  voidedBy: text("voided_by").references(() => user.id),
  /**
   * Por qué se anuló. Obligatorio en el dominio (`voidSale` lo exige) pero
   * nullable acá: las anulaciones anteriores a esta migración no tienen motivo,
   * y un `NOT NULL DEFAULT ''` sería indistinguible de "contestó vacío".
   *
   * La anulación es el vector de faltante del sistema: es exactamente la
   * operación sobre la que después se quiere preguntar.
   */
  voidedReason: text("voided_reason"),
  /**
   * Numero de remito de esta venta, dentro de la serie de la tienda.
   *
   * Nullable: las ventas anteriores a esta migracion no tienen remito, y
   * fabricarles uno inventaria documentos que nunca se entregaron.
   *
   * Se asigna al vender, no al imprimir: asignarlo en el primer print haria
   * que un GET escriba, y dos pestañas abiertas sobre la misma venta compitieran
   * por el numero.
   */
  remitoNumero: integer("remito_numero"),
  /**
   * Orden (mesa) que originó esta venta, si vino del salón.
   *
   * El FK vive acá y no en `orders.saleId` a propósito: cuesta lo mismo y
   * permite N ventas por orden, que es exactamente lo que necesita dividir la
   * cuenta. Cada pago parcial es una venta con su propio comprobante.
   */
  orderId: integer("order_id").references((): AnyPgColumn => orders.id),
  /**
   * Moneda en la que se le habló al cliente: la de sus papeles (remito,
   * ticket, cuenta de mesa). NO es la moneda de la plata: `total`, los items y
   * `sale_payments` siguen en pesos, y sobre eso suma todo. Ver
   * src/domain/moneda.ts.
   */
  moneda: text("moneda").notNull().default("ARS"),
  /**
   * Cotización con la que se convirtió, congelada al cobrar. Snapshot por el
   * mismo motivo que `sale_items.priceList`: la cotización de la tienda cambia
   * cada media hora, y un remito reimpreso mañana tiene que decir lo mismo que
   * el que se llevó el cliente. Null en las ventas en pesos.
   */
  usdRate: numeric("usd_rate", { precision: 12, scale: 2, mode: "number" }),
}, (t) => [
  check("sales_moneda_valida", sql`${t.moneda} in ('ARS', 'USD')`),
  // Una venta en dólares sin cotización no se puede imprimir; con cotización
  // inválida, imprimiría cualquier cosa. El `is not null` no sobra: `NULL > 0`
  // da NULL, y un CHECK que da NULL PASA.
  check(
    "sales_usd_con_cotizacion",
    sql`(${t.moneda} = 'ARS' and ${t.usdRate} is null) or (${t.moneda} = 'USD' and ${t.usdRate} is not null and ${t.usdRate} > 0)`,
  ),
  index("sales_store_idx").on(t.storeId),
  // Backstop en DB de la idempotencia: dos submits con el mismo uid no pueden
  // producir dos ventas ni aunque corran en paralelo. No necesita cláusula
  // WHERE porque Postgres trata cada NULL como distinto, así que las ventas
  // sin uid conviven sin chocar (mismo criterio que product_variants.sku).
  uniqueIndex("sales_store_uid_idx").on(t.storeId, t.uid),
  // Dos remitos con el mismo numero circulando es el peor resultado posible de
  // esta feature. El contador con UPDATE ... RETURNING ya lo impide; este
  // indice es el que hace que, si alguna vez se rompiera, falle ruidoso en vez
  // de imprimir el duplicado. Los NULL no chocan, asi que las ventas viejas
  // sin remito no se ven afectadas.
  uniqueIndex("sales_store_remito_idx").on(t.storeId, t.remitoNumero),
  // El historial de un empleado pasa a filtrar por "vendió O anotó". Sin este
  // índice ese OR se resuelve con un seq scan sobre todas las ventas de la
  // tienda, y /ventas es una pantalla que se abre todo el día.
  index("sales_store_registered_by_idx").on(t.storeId, t.registeredBy),
  // /caja lista las ventas del turno en cada carga (y en cada refresh después
  // de anotar un gasto). Sin este índice, cada una recorre todas las ventas de
  // la tienda para quedarse con las de una sola sesión.
  index("sales_cash_session_idx").on(t.cashSessionId),
]);

// ---- gastronomía: mesas y órdenes ----
//
// Una orden es una mesa abierta: se le agregan cosas durante una hora y recién
// al final se cobra. NO es una venta en borrador, y esa es la decisión de
// diseño que sostiene toda la vertical.
//
// `sales` promete cosas que una mesa abierta rompe: cashSessionId es NOT NULL
// (y una mesa abierta a las 23 y cobrada a la 1 cruza el cierre de caja),
// paymentMethod es NOT NULL y no tiene valor "sin pagar", createSale descuenta
// stock en la misma transacción, y `voided` significa "hubo una venta y la
// revertimos", no "la mesa se fue sin consumir". Modelarla como borrador
// obligaría a agregar un filtro `status = 'pagada'` a ocho consultas de plata,
// entre ellas el cierre de caja y la carga de la factura — y una mesa impaga
// se volvería facturable.
//
// Con la orden aparte, `pagarOrden` llama al createSale de siempre y desde ese
// instante la venta es indistinguible de una de mostrador.
export const diningTables = pgTable("dining_tables", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  name: text("name").notNull(),
  // NOT NULL con default: un sector nullable haría inútil el índice único de
  // abajo, porque Postgres trata cada NULL como distinto.
  sector: text("sector").notNull().default("Salón"),
  capacity: integer("capacity"),
  shape: tableShapeEnum("shape").notNull().default("rect"),
  // Geometría del plano de salón, en PORCENTAJE del lienzo (0-100). numeric y
  // no real, para no meter el único tipo flotante del schema.
  floorX: numeric("floor_x", { precision: 5, scale: 2, mode: "number" }),
  floorY: numeric("floor_y", { precision: 5, scale: 2, mode: "number" }),
  floorWidth: numeric("floor_width", { precision: 5, scale: 2, mode: "number" }),
  floorHeight: numeric("floor_height", { precision: 5, scale: 2, mode: "number" }),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("dining_tables_store_idx").on(t.storeId),
  uniqueIndex("dining_tables_store_sector_name_idx").on(t.storeId, t.sector, t.name),
]);

/**
 * Referencias fijas del plano: puertas, paredes, ventanas, la barra.
 *
 * No son mesas y nunca tienen una orden. Existen para que el mozo reconozca el
 * salón: una grilla de cajitas sin la puerta ni la barra es tan abstracta como
 * la lista, y entonces el plano no aporta nada sobre la vista de tarjetas.
 *
 * Misma geometría en porcentaje que las mesas, para que el lienzo sea uno solo.
 */
export const floorPlanMarkers = pgTable("floor_plan_markers", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  type: floorMarkerTypeEnum("type").notNull(),
  label: text("label"),
  sector: text("sector").notNull().default("Salón"),
  floorX: numeric("floor_x", { precision: 5, scale: 2, mode: "number" }).notNull().default(10),
  floorY: numeric("floor_y", { precision: 5, scale: 2, mode: "number" }).notNull().default(10),
  floorWidth: numeric("floor_width", { precision: 5, scale: 2, mode: "number" }).notNull().default(20),
  floorHeight: numeric("floor_height", { precision: 5, scale: 2, mode: "number" }).notNull().default(4),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("floor_plan_markers_store_idx").on(t.storeId)]);

// NOTA: existe además un índice único parcial `orders_una_abierta_por_mesa_idx`
// que garantiza a nivel de DB como máximo UNA orden viva por mesa:
//   ON orders (table_id) WHERE status IN ('abierta','a_cobrar')
// No se modela con drizzle-kit porque es un índice único parcial (mismo caso
// que cash_sessions_one_open_idx). `table_id` es nullable para las órdenes de
// mostrador, y como Postgres trata cada NULL como distinto, esas no chocan
// entre sí — sale gratis. Ver abrirOrden en src/domain/orders.ts para el
// manejo del 23505.
export const orders = pgTable("orders", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  // Idempotencia, igual que sales.uid: "abrir mesa 5" tocado dos veces desde
  // un teléfono con mala señal no puede abrir dos órdenes.
  uid: text("uid"),
  // null = orden de mostrador / para llevar.
  tableId: integer("table_id").references(() => diningTables.id),
  status: orderStatusEnum("status").notNull().default("abierta"),
  guests: integer("guests"),
  notes: text("notes"),
  openedBy: text("opened_by").notNull().references(() => user.id),
  /**
   * El mozo que atiende la mesa. Arranca en quien la abrió y se puede pasar a
   * otro (cambio de turno, mesa que se reparte). Es a quien se le acredita la
   * venta al cobrar: el cajero que cobra queda como `registeredBy`, igual que
   * en el mostrador. Sin esto, todas las mesas eran «del cajero» y no había
   * base para comisiones ni para repartir propinas.
   */
  waiterId: text("waiter_id").notNull().references(() => user.id),
  openedAt: timestamp("opened_at").notNull().defaultNow(),
  closedAt: timestamp("closed_at"),
  // Recalculados por el servidor después de cada cambio. Nunca se confía en un
  // total mandado por el cliente.
  subtotal: numeric("subtotal", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  discountAmount: numeric("discount_amount", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  total: numeric("total", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  // Quién canceló la mesa y por qué. El motivo es obligatorio si ya había algo
  // en la cocina: una mesa con platos servidos que desaparece sin explicación
  // es la forma más simple de no cobrar un consumo.
  cancelledBy: text("cancelled_by").references(() => user.id),
  cancelReason: text("cancel_reason"),
}, (t) => [
  index("orders_store_status_idx").on(t.storeId, t.status),
  uniqueIndex("orders_store_uid_idx").on(t.storeId, t.uid),
]);

export const orderItems = pgTable("order_items", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  orderId: integer("order_id").notNull().references(() => orders.id),
  storeId: integer("store_id").notNull().references(() => stores.id),
  variantId: integer("variant_id").notNull().references(() => productVariants.id),
  quantity: integer("quantity").notNull(),
  unitPrice: numeric("unit_price", { precision: 12, scale: 2, mode: "number" }).notNull(),
  // Nombre congelado al momento de pedir: el ticket de la comanda tiene que
  // decir lo que se pidió aunque después se renombre el plato.
  nameSnapshot: text("name_snapshot").notNull(),
  notes: text("notes"),
  /**
   * Cuándo el mozo mandó esta línea a preparar. null = todavía no salió.
   *
   * Es una decisión humana y no el momento de cargarla: se anotan cuatro cosas
   * en la mesa y recién ahí se manda todo junto. Sin esta marca, la cocina
   * recibiría un plato por cada tecleo.
   */
  sentAt: timestamp("sent_at"),
  /**
   * Cuándo la pantalla de cocina la sacó por impresora. Separado de `sentAt`
   * para que recargar esa pantalla no reimprima lo que ya salió en papel, y
   * para que una cocina pueda trabajar solo con pantalla.
   */
  printedAt: timestamp("printed_at"),
  /**
   * Venta que pagó ESTE ítem. null = todavía impago.
   *
   * Es la pieza que hace simple la división de cuenta: se cobran los ítems que
   * se elijan, cada tanda es una venta con su comprobante, y la orden se cierra
   * cuando no queda ninguno en null.
   */
  saleId: integer("sale_id").references(() => sales.id),
  /**
   * Anulación de una línea que ya estaba en la cocina.
   *
   * Lo enviado no se borra: se anula, con quién, por qué y si se llegó a
   * preparar (`wasted`). Un DELETE es cómo un plato servido desaparece de la
   * cuenta sin dejar rastro, y cómo la cocina sigue preparando algo que ya no
   * figura. Lo que todavía no salió se sigue borrando libremente.
   */
  voidedAt: timestamp("voided_at"),
  voidedBy: text("voided_by").references(() => user.id),
  voidReason: text("void_reason"),
  wasted: boolean("wasted").notNull().default(false),
  /** Última vez que se cambió la nota de una línea ya enviada. */
  modifiedAt: timestamp("modified_at"),
  /**
   * Cuándo la cocina vio la última corrección (anulación o cambio de nota),
   * en papel o en pantalla. Una corrección está pendiente mientras sea más
   * nueva que esta marca: así cada cambio llega una vez, y no una por recarga.
   */
  correccionVistaAt: timestamp("correccion_vista_at"),
  /**
   * La cocina lo sacó: «Listo». Es lo que lo saca de la pantalla de cocina y
   * le dice al mozo que lo retire. Antes una línea salía de la pantalla recién
   * cuando la mesa pagaba, así que a las diez de la noche la cocina veía los
   * principales que se sirvieron hace una hora mezclados con lo nuevo.
   */
  readyAt: timestamp("ready_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("order_items_order_idx").on(t.orderId),
  // Igual que en cuenta corriente: anulado sin motivo, o sin quién, es justo
  // el registro que después no se puede explicar. Todo o nada. Y solo se anula
  // lo que llegó a la cocina y no se cobró.
  check(
    "order_items_anulacion_completa",
    sql`(${t.voidedAt} is null and ${t.voidedBy} is null and ${t.voidReason} is null and ${t.wasted} = false)
      or (${t.voidedAt} is not null and ${t.voidedBy} is not null and ${t.voidReason} is not null
          and ${t.sentAt} is not null and ${t.saleId} is null)`,
  ),
]);

/**
 * Los medios con los que se cobro una venta. Una fila por medio.
 *
 * Es la unica fuente de verdad de la plata por medio: el arqueo, la hoja de
 * cierre y los reportes agrupan por aca. `sales.payment_method` guarda el
 * PREDOMINANTE y sirve para mostrar, no para sumar.
 *
 * Toda venta tiene al menos una fila, incluidas las historicas (las backfilleo
 * la migracion 0033). Sin esa garantia, una venta sin filas desaparece del
 * esperado de su caja y aparece como un faltante que nadie explica.
 */
export const salePayments = pgTable("sale_payments", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  saleId: integer("sale_id").notNull().references(() => sales.id),
  method: paymentMethodEnum("method").notNull(),
  /** Siempre en pesos: sobre esto suman el arqueo, los reportes y `check:prod`. */
  amount: numeric("amount", { precision: 12, scale: 2, mode: "number" }).notNull(),
  /**
   * Los billetes de dólar que se recibieron, para `efectivo_usd`. `amount` es
   * su equivalente en pesos a la cotización de la venta; esto es lo que se
   * arquea en la caja de dólares. Null en cualquier otro medio.
   */
  usdAmount: numeric("usd_amount", { precision: 12, scale: 2, mode: "number" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  // Dólares si y solo si el medio es en dólares. Con el `is not null`
  // explícito: un CHECK que da NULL pasa.
  //
  // ⚠️ `::text` a propósito: la migración que agrega 'efectivo_usd' al enum
  // corre en la MISMA transacción que este CHECK, y Postgres no deja usar un
  // valor de enum nuevo antes del commit ("unsafe use of new value"). Comparar
  // como texto no lo usa. Ver tests/migraciones-en-transaccion.test.ts.
  check(
    "sale_payments_usd_si_y_solo_si_dolares",
    sql`(${t.method}::text = 'efectivo_usd' and ${t.usdAmount} is not null and ${t.usdAmount} > 0) or (${t.method}::text <> 'efectivo_usd' and ${t.usdAmount} is null)`,
  ),
  index("sale_payments_sale_idx").on(t.saleId),
  // Un pago por medio por venta. `normalizarPagos` ya suma los repetidos antes
  // de insertar; esto es el backstop para que un doble insert falle ruidoso en
  // vez de contar la plata del turno dos veces.
  uniqueIndex("sale_payments_sale_method_idx").on(t.saleId, t.method),
  // >= 0 y no > 0: una venta con 100% de descuento tiene total 0 y esas ya
  // existen. Ver el comentario de la migracion 0033.
  check("sale_payments_amount_no_negativo", sql`${t.amount} >= 0`),
]);

export const saleItems = pgTable("sale_items", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  saleId: integer("sale_id").notNull().references(() => sales.id),
  variantId: integer("variant_id").notNull().references(() => productVariants.id),
  quantity: integer("quantity").notNull(),
  unitPrice: numeric("unit_price", { precision: 12, scale: 2, mode: "number" }).notNull(),
  // Descuento resuelto ($) de esta línea; total de línea = quantity*unitPrice − discountAmount.
  discountAmount: numeric("discount_amount", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  /**
   * Con qué lista se cobró. NO se deriva de `unitPrice`: si `priceCash` es
   * igual a `price` —común, el comercio no cargó el diferencial— el importe no
   * dice cuál eligió el cajero, y reconstruirlo a posteriori exigiría joinear
   * contra un catálogo que muta.
   *
   * `NOT NULL DEFAULT 'venta'` no miente sobre el pasado: hasta esta migración
   * la venta siempre usaba `price ?? basePrice`.
   */
  priceList: priceListEnum("price_list").notNull().default("venta"),
  /**
   * Si el producto estaba en promoción AL MOMENTO DE VENDER.
   *
   * Snapshot y no un join contra `products.isPromo`, por la misma razón que
   * `order_items.nameSnapshot` y `comprobantes.lineas`: las promos rotan. Con
   * el flag vivo, calcular la comisión de julio en agosto —con la promo ya
   * terminada— movería esas ventas al porcentaje alto, y el número daría
   * distinto cada vez que se abre la pantalla. Eso es plata que se le paga a
   * una persona.
   */
  isPromo: boolean("is_promo").notNull().default(false),
  /**
   * Nombre escrito a mano de un ítem libre ("Torta por encargo"), que no está
   * en el catálogo. null = una línea común, que se nombra por su producto.
   * Ver src/domain/item-libre.ts.
   */
  descripcion: text("descripcion"),
}, (t) => [
  check(
    "sale_items_descripcion_largo",
    sql`${t.descripcion} is null or char_length(${t.descripcion}) between 1 and 120`,
  ),
  // Postgres no indexa las FK solo. Sin esto, todo `inArray(saleItems.saleId,
  // …)` —remitos, cierre, historial— lee la tabla entera, que es la que más
  // crece de toda la base.
  index("sale_items_sale_idx").on(t.saleId),
]);

export const stockMovements = pgTable("stock_movements", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  variantId: integer("variant_id").notNull().references(() => productVariants.id),
  type: movementTypeEnum("type").notNull(),
  quantity: integer("quantity").notNull(), // con signo: venta negativo, reposición positivo
  createdAt: timestamp("created_at").notNull().defaultNow(),
  /**
   * Quién movió la mercadería. Null solo en los movimientos que vienen de
   * otra plataforma (`venta_externa` y su anulación): ahí no hay un usuario
   * de esta app que responda, y `external_ref` dice de dónde vino.
   */
  userId: text("user_id").references(() => user.id),
  saleId: integer("sale_id").references(() => sales.id),
  reason: text("reason"),
  /** "tiendanube:123456": la orden externa que originó el movimiento. */
  externalRef: text("external_ref"),
}, (t) => [
  // Anular una orden externa busca sus movimientos por acá. Parcial: casi
  // todos los movimientos son de acá y no tienen referencia externa.
  index("stock_movements_external_ref_idx").on(t.externalRef).where(sql`${t.externalRef} is not null`),
]);

// ---- sincronización de stock con otras plataformas ----
//
// Esta app es la fuente de verdad del stock: es la que el local actualiza
// todo el día. Cuando acá cambia el stock de una variante vinculada, se
// empuja el valor ABSOLUTO a cada plataforma; cuando una plataforma vende, se
// descuenta acá y se vuelve a empujar. Siempre absoluto, nunca deltas: una
// notificación repetida o un reintento dejan el mismo número.

export const PROVEEDORES_STOCK = ["tiendanube", "mercadolibre"] as const;

/** Una tienda conectada a una plataforma. Una por plataforma. */
export const storeIntegrations = pgTable("store_integrations", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  provider: text("provider").notNull(),
  /** El id de la tienda en la plataforma. Así se resuelve un webhook, que no trae sesión. */
  externalStoreId: text("external_store_id").notNull(),
  /** Sellados con `sealSecret` (src/lib/crypto/secret-box.ts), AAD `${storeId}:${provider}.*`. */
  accessTokenSealed: text("access_token_sealed"),
  refreshTokenSealed: text("refresh_token_sealed"),
  tokenExpiresAt: timestamp("token_expires_at"),
  activa: boolean("activa").notNull().default(true),
  /**
   * Unidades que se reservan para el local: a la plataforma se le publica
   * `stock − colchón`. Absorbe la venta que entra acá mientras la plataforma
   * todavía no se enteró.
   */
  colchon: integer("colchon").notNull().default(0),
  ultimaSincronizacion: timestamp("ultima_sincronizacion"),
  ultimoError: text("ultimo_error"),
  /**
   * Cuándo se conectó la cuenta por última vez. Una orden creada antes no se
   * descuenta aunque llegue un aviso de que cambió (se despachó, se pagó):
   * esa venta ya estaba reflejada en el stock de acá cuando se vinculó.
   * Null en filas anteriores: se toma `created_at`.
   */
  conectadaEn: timestamp("conectada_en"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("store_integrations_store_provider_idx").on(t.storeId, t.provider),
  uniqueIndex("store_integrations_provider_external_idx").on(t.provider, t.externalStoreId),
  check("store_integrations_provider_valido", sql`${t.provider} in ('tiendanube', 'mercadolibre')`),
  check("store_integrations_colchon_no_negativo", sql`${t.colchon} >= 0`),
]);

/**
 * Una variante de acá publicada en una plataforma. Puede haber más de una por
 * variante y plataforma (MercadoLibre suele tener la misma cosa en una
 * publicación clásica y en una premium): todas reciben el mismo stock.
 */
export const variantExternalLinks = pgTable("variant_external_links", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  variantId: integer("variant_id").notNull().references(() => productVariants.id),
  provider: text("provider").notNull(),
  externalProductId: text("external_product_id").notNull(),
  /** Null cuando la publicación no tiene variantes en la plataforma. */
  externalVariantId: text("external_variant_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  // Lo que se consulta en cada movimiento de stock: tiene que ser barato.
  index("variant_external_links_store_variant_idx").on(t.storeId, t.variantId),
  // Una publicación externa apunta a UNA variante de acá: si apuntara a dos,
  // cada una le empujaría su stock y la plataforma mostraría el último.
  uniqueIndex("variant_external_links_externo_idx")
    .on(t.storeId, t.provider, t.externalProductId, sql`coalesce(${t.externalVariantId}, '')`),
  check("variant_external_links_provider_valido", sql`${t.provider} in ('tiendanube', 'mercadolibre')`),
]);

/**
 * Órdenes de otra plataforma ya descontadas acá. Es la idempotencia: las
 * plataformas reenvían la misma notificación varias veces, y cada reenvío
 * descontaría el stock de nuevo.
 */
export const externalOrders = pgTable("external_orders", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  provider: text("provider").notNull(),
  externalOrderId: text("external_order_id").notNull(),
  /** aplicada | cancelada. Una cancelada ya devolvió su stock. */
  estado: text("estado").notNull().default("aplicada"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  canceladaAt: timestamp("cancelada_at"),
}, (t) => [
  uniqueIndex("external_orders_unica_idx").on(t.storeId, t.provider, t.externalOrderId),
  check("external_orders_estado_valido", sql`${t.estado} in ('aplicada', 'cancelada')`),
]);

/**
 * Variantes cuyo stock cambió y todavía no se empujó a una plataforma. Se
 * escribe en la MISMA transacción que el movimiento de stock, así que no hay
 * forma de mover stock sin dejar el pendiente. Una fila por variante y
 * plataforma: diez ventas seguidas de lo mismo son un solo empuje.
 */
/**
 * Versiones de `stock_sync_pendiente`. Salen de una secuencia y no de un
 * contador por fila porque la fila se borra y se vuelve a crear: con un
 * contador, la fila nueva arrancaría otra vez en 1, y una pasada lenta que
 * leyó la versión 1 de la fila vieja la borraría creyendo que es la suya.
 */
export const stockSyncVersionSeq = pgSequence("stock_sync_version_seq", {
  startWith: 1_000_000, maxValue: 2_147_483_647, cycle: true,
});

export const stockSyncPendiente = pgTable("stock_sync_pendiente", {
  storeId: integer("store_id").notNull().references(() => stores.id),
  variantId: integer("variant_id").notNull().references(() => productVariants.id),
  provider: text("provider").notNull(),
  marcadoEn: timestamp("marcado_en").notNull().defaultNow(),
  /**
   * Sube en cada cambio. El empuje solo borra la fila si sigue en la versión
   * que leyó: una venta que entra durante el empuje deja la suya. Contador y
   * no `marcado_en` porque Postgres guarda microsegundos y un `Date` de JS no,
   * así que comparar fechas por igualdad no coincidiría nunca.
   */
  version: integer("version").notNull().default(sql`nextval('stock_sync_version_seq')`),
  intentos: integer("intentos").notNull().default(0),
  ultimoError: text("ultimo_error"),
  proximoIntento: timestamp("proximo_intento"),
}, (t) => [
  primaryKey({ columns: [t.storeId, t.variantId, t.provider] }),
]);

/**
 * Órdenes de una plataforma que avisaron que cambiaron y todavía no se
 * procesaron. El webhook solo anota acá y contesta: la plataforma corta a los
 * pocos segundos, y leer la orden más descontar el stock no siempre entra en
 * ese tiempo. Si el proceso falla, la fila queda y se reintenta.
 *
 * Una fila por orden, no por aviso: "creada", "pagada" y "cancelada" de la
 * misma orden son una sola lectura, y lo que se aplica es el estado que tenga
 * la orden en ese momento.
 */
export const ordenesExternasPendientes = pgTable("ordenes_externas_pendientes", {
  storeId: integer("store_id").notNull().references(() => stores.id),
  provider: text("provider").notNull(),
  externalOrderId: text("external_order_id").notNull(),
  recibidaEn: timestamp("recibida_en").notNull().defaultNow(),
  /** Mismo criterio que `stock_sync_pendiente.version`. */
  version: integer("version").notNull().default(1),
  intentos: integer("intentos").notNull().default(0),
  ultimoError: text("ultimo_error"),
  proximoIntento: timestamp("proximo_intento"),
  /**
   * Un proceso la está leyendo y aplicando hasta este momento. Una misma
   * orden la procesa uno solo: si dos la leyeran a la vez (una como abierta y
   * otra como cancelada), la cancelación podría correr antes de que el
   * descuento exista y no devolver nada. Vence sola si el proceso se cae.
   * El aviso nuevo NO la toca: sube `version`, y quien la tiene la relee.
   */
  procesandoHasta: timestamp("procesando_hasta"),
}, (t) => [
  primaryKey({ columns: [t.storeId, t.provider, t.externalOrderId] }),
]);

// Salidas de efectivo de una caja: gastos (empleado) y egresos (dueño).
export const cashMovements = pgTable("cash_movements", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  cashSessionId: integer("cash_session_id").notNull().references(() => cashSessions.id),
  kind: cashMovementKindEnum("kind").notNull(),
  amount: numeric("amount", { precision: 12, scale: 2, mode: "number" }).notNull(), // positivo
  description: text("description").notNull(),
  // Rubro del gasto pagado con plata de la caja. Opcional: los movimientos
  // anteriores no lo tienen, y un egreso (el dueño que se lleva efectivo) no
  // es un gasto del local.
  rubroId: integer("rubro_id").references((): AnyPgColumn => rubros.id),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [index("cash_movements_session_idx").on(table.cashSessionId)]);

/**
 * Rubros de gasto de la tienda: Mercadería, Sueldos y jornales, Servicios…
 *
 * Una lista editable y no un enum: cada local arma los suyos. Un rubro usado
 * no se borra, se desactiva, para que los gastos viejos sigan diciendo en qué
 * se gastó.
 */
export const rubros = pgTable("rubros", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  nombre: text("nombre").notNull(),
  activo: boolean("activo").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("rubros_store_nombre_idx").on(t.storeId, t.nombre)]);

/**
 * Gastos que NO salen de la caja: sueldos, alquiler, la luz, lo que se paga
 * por transferencia. Son historial, no plata del cajón, así que no tocan el
 * arqueo. Lo que se paga en efectivo desde la caja sigue siendo un
 * `cash_movements` de tipo gasto.
 *
 * `fecha` es el día al que corresponde el gasto (un `date` de Argentina), no
 * cuándo se cargó: el sueldo de octubre se puede cargar el 2 de noviembre.
 *
 * Un gasto mal cargado no se borra: se anula, con quién y por qué, igual que
 * un movimiento de cuenta corriente.
 */
export const gastos = pgTable("gastos", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  rubroId: integer("rubro_id").notNull().references(() => rubros.id),
  fecha: date("fecha", { mode: "string" }).notNull(),
  monto: numeric("monto", { precision: 12, scale: 2, mode: "number" }).notNull(),
  medio: text("medio").notNull(),
  detalle: text("detalle"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  voidedAt: timestamp("voided_at"),
  voidedBy: text("voided_by").references(() => user.id),
  voidReason: text("void_reason"),
}, (t) => [
  index("gastos_store_fecha_idx").on(t.storeId, t.fecha),
  check("gastos_monto_positivo", sql`${t.monto} > 0`),
  check(
    "gastos_anulacion_completa",
    sql`(${t.voidedAt} is null and ${t.voidedBy} is null and ${t.voidReason} is null)
      or (${t.voidedAt} is not null and ${t.voidedBy} is not null and ${t.voidReason} is not null)`,
  ),
]);

// Comisiones anotadas a mano por el dueño para un empleado y un período.
export const commissions = pgTable("commissions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  employeeId: text("employee_id").notNull().references(() => user.id),
  amount: numeric("amount", { precision: 12, scale: 2, mode: "number" }).notNull(),
  periodFrom: timestamp("period_from"),
  periodTo: timestamp("period_to"),
  note: text("note"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [index("commissions_employee_idx").on(table.employeeId)]);

// Clientes de una tienda (cuenta corriente / fiado).
//
// Los campos fiscales son TODOS nullable y sin default a propósito: `null`
// significa "sin datos fiscales cargados", que es un estado distinto de
// "declaró ser Consumidor Final" aunque los dos terminen en Factura B. Poner
// default 5 en condicionIva fabricaría una declaración que el comercio nunca
// hizo. Ver src/domain/fiscal-comprobante.ts (resolverReceptor).
export const clients = pgTable("clients", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  // Identidad estable de un cliente dado de alta sin conexión: el dispositivo
  // no puede conocer el id que va a asignar la secuencia, así que las ventas
  // offline lo referencian por uid y el replay lo resuelve al sincronizar.
  // Mismo criterio que sales.uid.
  uid: text("uid"),
  name: text("name").notNull(),
  phone: text("phone"),
  // Para mandarle el comprobante. Opcional: el teléfono ya alcanza para
  // WhatsApp, y pedir el mail en el mostrador es fricción que casi nadie paga.
  email: text("email"),
  note: text("note"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  // Códigos de ARCA. Ver src/domain/fiscal-catalogs.ts.
  docTipo: smallint("doc_tipo"), // 80 CUIT | 86 CUIL | 96 DNI | 99 Consumidor Final
  // text, no numérico: preserva ceros a la izquierda y tolera carga parcial.
  // La validación (mod-11 del CUIT) vive en el dominio, para que un dato malo
  // sea un error legible en castellano y no un 23514 de Postgres.
  docNro: text("doc_nro"),
  condicionIva: smallint("condicion_iva"), // CondicionIVAReceptorId: 1 RI | 4 Exento | 5 CF | 6 Monotributo
  razonSocial: text("razon_social"), // null => se usa `name`
  domicilio: text("domicilio"),
}, (t) => [
  index("clients_store_idx").on(t.storeId),
  // Buscar cliente por CUIT/DNI al facturar. NO único: los duplicados de carga
  // son reales y una restricción única rompería createClient.
  index("clients_store_doc_idx").on(t.storeId, t.docNro),
  // Sí único, a diferencia del índice de documento: reenviar el mismo lote de
  // sincronización no puede crear dos veces el mismo cliente. Los NULL no
  // chocan entre sí, así que las altas normales no se ven afectadas.
  uniqueIndex("clients_store_uid_idx").on(t.storeId, t.uid),
]);

// Movimientos de cuenta corriente. Saldo del cliente = Σcargo − Σ(todo lo
// demás), contando SOLO los no anulados. Ver `clientMovementTypeEnum`.
export const clientAccountMovements = pgTable("client_account_movements", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  clientId: integer("client_id").notNull().references(() => clients.id),
  type: clientMovementTypeEnum("type").notNull(),
  amount: numeric("amount", { precision: 12, scale: 2, mode: "number" }).notNull(), // positivo
  saleId: integer("sale_id").references(() => sales.id),
  method: paymentMethodEnum("method"), // medio del pago (null para cargos)
  /**
   * Caja en la que entró este efectivo.
   *
   * Se completa SOLO cuando el movimiento metió billetes en el cajón: cobros y
   * créditos en efectivo. NULL en todo lo demás —cargos de venta, anulaciones,
   * y cobros por transferencia o tarjeta— y NULL en todo lo histórico, que es
   * lo que hace que ninguna caja ya cerrada cambie de número al recalcularse.
   *
   * Es la columna que hace que el efectivo de una cuenta corriente sume al
   * arqueo. Sin ella, cobrarle $5.000 de fiado a un cliente producía una
   * diferencia de +5.000 al cerrar: la plata estaba en el cajón y el esperado
   * no la contemplaba.
   */
  cashSessionId: integer("cash_session_id").references(() => cashSessions.id),
  note: text("note"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  /**
   * Anulado: el movimiento sigue en el historial, tachado, y deja de contar en
   * el saldo y en la caja. Mismo criterio que `sales.voided`: una corrección
   * nunca borra lo que pasó, y el motivo va en el mismo UPDATE.
   *
   * ⚠️ Toda suma sobre esta tabla tiene que excluir los anulados. Ver
   * `balanceExpr` (domain/clients.ts) y `efectivoDeCuentaEnCaja` (domain/cash.ts).
   */
  voided: boolean("voided").notNull().default(false),
  voidedAt: timestamp("voided_at"),
  voidedBy: text("voided_by").references(() => user.id),
  voidedReason: text("voided_reason"),
}, (t) => [
  index("client_movements_client_idx").on(t.clientId),
  index("client_movements_cash_session_idx").on(t.cashSessionId),
  // El registro de movimientos de toda la tienda filtra por fecha. Sin esto,
  // abrirlo recorre los movimientos de todas las tiendas.
  index("client_movements_store_created_idx").on(t.storeId, t.createdAt),
  // Una anulación a medias —anulado sin motivo, o sin quién— es justo el
  // registro que después no se puede explicar. Todo o nada.
  check(
    "client_movements_anulacion_completa",
    sql`(${t.voided} = false and ${t.voidedAt} is null and ${t.voidedBy} is null and ${t.voidedReason} is null)
      or (${t.voided} = true and ${t.voidedAt} is not null and ${t.voidedBy} is not null and ${t.voidedReason} is not null)`,
  ),
]);

// Avisos internos de la tienda (ej: stock bajo que el empleado reporta al dueño).
export const notifications = pgTable("notifications", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  type: text("type").notNull().default("low_stock"),
  variantId: integer("variant_id").references(() => productVariants.id),
  productName: text("product_name").notNull(),
  variantName: text("variant_name"),
  message: text("message").notNull(),
  stockAtCreate: integer("stock_at_create"),
  note: text("note"),
  status: text("status").notNull().default("open"), // open | resolved
  // Null en los avisos de la sincronización con otras plataformas: no los
  // levantó un usuario de esta app.
  createdBy: text("created_by").references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  resolvedBy: text("resolved_by").references(() => user.id),
  resolvedAt: timestamp("resolved_at"),
}, (t) => [index("notifications_store_status_idx").on(t.storeId, t.status)]);

// Lote de importación pendiente de confirmar.
//
// Las filas validadas se guardan acá en vez de devolverlas al navegador y
// esperar que las reenvíe: una planilla mediana supera los 4.5 MB que Vercel
// acepta por request, y renderizar miles de filas cuelga el navegador. El
// cliente maneja solo un id y un preview acotado.
export const importBatches = pgTable("import_batches", {
  id: text("id").primaryKey(), // crypto.randomUUID()
  storeId: integer("store_id").notNull().references(() => stores.id),
  createdBy: text("created_by").notNull().references(() => user.id),
  source: text("source").notNull(), // excel | ai
  mode: text("mode").notNull(), // absolute | add
  // Output COMPLETO de validateImportRows, con filas erróneas incluidas:
  // executeImport calcula `skipped` a partir de ellas.
  rows: jsonb("rows").$type<ValidatedRow[]>().notNull(),
  status: text("status").notNull().default("pending"), // pending | confirmed
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [index("import_batches_store_status_idx").on(t.storeId, t.status)]);

// ---- facturación electrónica ARCA (ex-AFIP) ----
//
// NOTA SOBRE LOS CÓDIGOS DE ARCA (docTipo, cbteTipo, ivaId, condicionIva):
// van como `smallint` con el valor literal de ARCA, NO como pgEnum. Son valores
// de cable de un tercero: un pgEnum obligaría a un `ALTER TYPE ... ADD VALUE`
// en archivo de migración propio cada vez que ARCA agrega un código o sumemos
// Factura C. El módulo src/domain/fiscal-catalogs.ts da la seguridad de tipos
// con uniones de TS y cero costo de migración.
//
// Los enums de acá abajo son estados que inventamos nosotros: conjuntos
// cerrados que controlamos, y por eso sí son pgEnum.

export const arcaAmbienteEnum = pgEnum("arca_ambiente", ["homologacion", "produccion"]);
export const comprobanteClaseEnum = pgEnum("comprobante_clase", ["factura", "nota_credito"]);
// Estado de un comprobante. La semántica es load-bearing para la numeración:
//   pendiente  — número reservado, request en vuelo o resultado no registrado.
//                NÚMERO CONSUMIDO.
//   autorizado — ARCA otorgó CAE. Fila inmutable. NÚMERO CONSUMIDO.
//   rechazado  — ARCA respondió Resultado = R. ARCA NO avanzó su numeración,
//                así que EL NÚMERO QUEDA LIBRE y el reintento lo reusa.
//   error      — falla de transporte / timeout / respuesta ilegible. NO sabemos
//                si ARCA consumió el número: bloquea el reuso hasta que
//                reconciliarComprobante() lo resuelva con FECompConsultar.
export const comprobanteEstadoEnum = pgEnum("comprobante_estado", [
  "pendiente", "autorizado", "rechazado", "error",
]);

// Config fiscal por tienda. Tabla aparte y no columnas en `stores` porque
// resolveActiveStore() (src/lib/session.ts) hace SELECT sobre stores en CADA
// request: no queremos arrastrar config fiscal ahí, ni serializar caminos no
// relacionados cuando la numeración toma locks. Además es 1:1 opcional: la
// mayoría de las tiendas nunca factura.
export const storeFiscalConfig = pgTable("store_fiscal_config", {
  storeId: integer("store_id").primaryKey().references(() => stores.id),
  cuit: text("cuit").notNull(), // 11 dígitos, sin guiones
  razonSocial: text("razon_social").notNull(),
  nombreFantasia: text("nombre_fantasia"),
  domicilio: text("domicilio").notNull(),
  condicionIva: smallint("condicion_iva").notNull().default(1), // emisor: 1 = Responsable Inscripto
  ingresosBrutos: text("ingresos_brutos"),
  inicioActividades: date("inicio_actividades", { mode: "string" }),
  puntoVenta: integer("punto_venta").notNull(),
  ambiente: arcaAmbienteEnum("ambiente").notNull().default("homologacion"),
  // Alícuota por defecto de toda línea. Es la costura multi-alícuota: cuando se
  // agregue products.ivaId solo cambia ivaIdForLine, no la matemática de
  // importes. Un comercio de una sola alícuota no debe tocar 3000 productos.
  defaultIvaId: smallint("default_iva_id").notNull().default(5), // 5 = 21%
  // Monto a partir del cual ARCA exige identificar al comprador. Queda en NULL
  // (permisivo) a propósito: el número de la RG se mueve y hardcodearlo haría
  // que una constante vieja bloquee facturación legítima. Lo fija el contador.
  umbralConsumidorFinal: numeric("umbral_consumidor_final", { precision: 12, scale: 2, mode: "number" }),
  empleadosPuedenEmitir: boolean("empleados_pueden_emitir").notNull().default(false),
  /**
   * Logo del comercio para el remito, como URL de una imagen ya publicada.
   *
   * URL y no el archivo: esta app no tiene almacenamiento de archivos —es la
   * misma razon por la que el comprobante fiscal es HTML y no un PDF guardado—
   * y meter imagenes en una base pensada para plata se paga en cada backup.
   *
   * Si la URL se cae, el remito sale sin logo y con los datos en texto. Nunca
   * bloquea la impresion.
   */
  logoUrl: text("logo_url"),
  enabled: boolean("enabled").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Certificado X.509 + clave privada de ARCA, cifrados (AES-256-GCM, ver
// src/lib/crypto/secret-box.ts). Keyeada por ambiente porque homologación y
// producción son certificados DISTINTOS que tienen que coexistir: cambiar de
// ambiente no puede destruir el otro.
export const arcaCredentials = pgTable("arca_credentials", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  ambiente: arcaAmbienteEnum("ambiente").notNull(),
  certPemEnc: text("cert_pem_enc").notNull(),
  keyPemEnc: text("key_pem_enc").notNull(),
  // Metadatos derivados del cert al subirlo. Son lo ÚNICO que la UI puede leer:
  // getFiscalConfigSummary() no selecciona nunca las columnas *_enc.
  certSubject: text("cert_subject"),
  certCuit: text("cert_cuit"),
  certExpiresAt: timestamp("cert_expires_at"),
  certFingerprint: text("cert_fingerprint"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("arca_credentials_store_ambiente_idx").on(t.storeId, t.ambiente)]);

// Cache del Ticket de Acceso (TA) de WSAA.
//
// WSAA devuelve un ticket que dura 12 h y RECHAZA pedir otro mientras haya uno
// válido ("El CEE ya posee un TA valido para el acceso al WSN solicitado"). En
// serverless no hay memoria compartida entre invocaciones y el filesystem de
// Vercel no persiste, así que el TA TIENE que vivir acá.
//
// La fila ES el recurso, no un log: la regla de ARCA "un TA válido por (CUIT,
// servicio)" es exactamente un slot mutable. Upsert, nunca append.
export const arcaAccessTickets = pgTable("arca_access_tickets", {
  storeId: integer("store_id").notNull().references(() => stores.id),
  ambiente: arcaAmbienteEnum("ambiente").notNull(),
  service: text("service").notNull().default("wsfe"),
  cuit: text("cuit").notNull(),
  // Cifrados: son credenciales bearer de 12 h. Quien los tenga puede emitir
  // comprobantes fiscales a nombre del contribuyente.
  token: text("token").notNull(),
  sign: text("sign").notNull(),
  generatedAt: timestamp("generated_at").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  // Lease del login WSAA en curso. Es un lease y no un advisory lock porque un
  // advisory lock mantendría una transacción de Postgres abierta durante una
  // llamada HTTP de varios segundos a un endpoint del Estado.
  lockedUntil: timestamp("locked_until"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.storeId, t.ambiente, t.service] })]);

// Una línea del comprobante, congelada al emitir.
export type ComprobanteLinea = {
  descripcion: string;
  cantidad: number;
  precioUnitario: number;
  descuentoLinea: number;
  netoAsignado: number; // bruto de línea ya neto del descuento general prorrateado
  ivaId: number;
  baseImp: number;
  importeIva: number;
};

export type IvaDesgloseItem = { id: number; baseImp: number; importe: number };
export type ComprobanteObservacion = { code: number; msg: string };

// El comprobante fiscal. 1:N con sales: una venta puede tener una factura y
// después una nota de crédito.
export const comprobantes = pgTable("comprobantes", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  saleId: integer("sale_id").notNull().references(() => sales.id),
  // Solo link de reporte. OJO: NO escribir sales.clientId al facturar — esa
  // columna significa "cliente de cuenta corriente" y getClientLedger/voidSale
  // dependen de ella; escribirla en una venta en efectivo inyectaría una compra
  // fantasma en la cuenta corriente sin cargo que la respalde.
  clientId: integer("client_id").references(() => clients.id),
  clase: comprobanteClaseEnum("clase").notNull(),
  cbteTipo: smallint("cbte_tipo").notNull(), // 1 FA A | 6 FA B | 3 NC A | 8 NC B
  // Participa del scope de numeración: homologación y producción son secuencias
  // SEPARADAS en ARCA. Sin esta columna, pasar una tienda a producción
  // calcularía el siguiente número desde filas de homologación y ARCA
  // rechazaría todo por no correlativo.
  ambiente: arcaAmbienteEnum("ambiente").notNull(),
  ptoVta: integer("pto_vta").notNull(),
  numero: integer("numero").notNull(), // CbteDesde = CbteHasta
  estado: comprobanteEstadoEnum("estado").notNull().default("pendiente"),

  // Receptor: SNAPSHOT inmutable. El cliente puede editarse después; un
  // comprobante emitido no puede cambiar.
  docTipo: smallint("doc_tipo").notNull(),
  docNro: text("doc_nro").notNull(), // "0" para Consumidor Final
  condIvaReceptor: smallint("cond_iva_receptor").notNull(),
  receptorNombre: text("receptor_nombre").notNull(),
  receptorDomicilio: text("receptor_domicilio"),

  impTotal: numeric("imp_total", { precision: 12, scale: 2, mode: "number" }).notNull(),
  impNeto: numeric("imp_neto", { precision: 12, scale: 2, mode: "number" }).notNull(),
  impIva: numeric("imp_iva", { precision: 12, scale: 2, mode: "number" }).notNull(),
  impTotConc: numeric("imp_tot_conc", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  impOpEx: numeric("imp_op_ex", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  impTrib: numeric("imp_trib", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
  ivaDesglose: jsonb("iva_desglose").$type<IvaDesgloseItem[]>().notNull(),
  // OBLIGATORIA, no un lujo: FECAESolicitar es solo cabecera y NO lleva detalle
  // de ítems, y sale_items no guarda snapshot del nombre del producto. Sin esto,
  // reimprimir una factura de hace 6 meses haría join con products.name vivo y
  // reescribiría en silencio un documento fiscal ya emitido.
  lineas: jsonb("lineas").$type<ComprobanteLinea[]>().notNull(),

  // mode:"string" => 'YYYY-MM-DD' sin corrimiento de UTC al leer. La fecha se
  // calcula UNA vez al emitir, en hora de Argentina (ver fechaArca()).
  cbteFch: date("cbte_fch", { mode: "string" }).notNull(),
  // Token para el link público del comprobante (/c/<token>), el que se le manda
  // al cliente por WhatsApp o por mail.
  //
  // Se guarda en columna y no se deriva por HMAC del id para que se pueda
  // REVOCAR: si un link se filtró, se regenera el token y el viejo deja de
  // servir. 32 bytes al azar en base64url — adivinarlo no es una amenaza real, y
  // lo único que expone es ese comprobante.
  publicToken: text("public_token"),
  cae: text("cae"),
  caeVto: date("cae_vto", { mode: "string" }),
  resultado: text("resultado"), // 'A' | 'P' | 'R' crudo de ARCA
  // Obs Y Errors unificados: un comprobante puede salir APROBADO con
  // observaciones, así que las dos listas importan.
  observaciones: jsonb("observaciones").$type<ComprobanteObservacion[]>(),
  errorMsg: text("error_msg"),
  intentos: integer("intentos").notNull().default(0),
  autorizadoAt: timestamp("autorizado_at"),

  // NC -> factura que anula. Auto-referencia: drizzle exige anotar el tipo de
  // retorno para cortar la inferencia circular.
  cbteAsocId: integer("cbte_asoc_id").references((): AnyPgColumn => comprobantes.id),
  cuitEmisor: text("cuit_emisor").notNull(), // snapshot
  // Payload EXACTO enviado, con Token/Sign REDACTADOS: son credenciales bearer
  // de 12 h y esta columna se exporta y se respalda.
  requestJson: jsonb("request_json"),
  responseJson: jsonb("response_json"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  index("comprobantes_sale_idx").on(t.saleId),
  index("comprobantes_store_fch_idx").on(t.storeId, t.cbteFch), // libro IVA ventas
  // Entrada de la ruta pública. Único: dos comprobantes no pueden compartir link.
  uniqueIndex("comprobantes_public_token_idx").on(t.publicToken),
]);

// NOTA: además de los índices de arriba existen tres índices PARCIALES escritos
// a mano en drizzle/0015_comprobantes_indices.sql, que drizzle-kit no modela
// (mismo caso que cash_sessions_one_open_idx, ver el comentario más arriba):
//
//   comprobantes_numero_uq      UNIQUE (store,ambiente,ptoVta,cbteTipo,numero)
//                               WHERE estado <> 'rechazado'
//                               — un número vivo por secuencia; un rechazo lo libera.
//   comprobantes_sale_clase_uq  UNIQUE (saleId, clase)
//                               WHERE estado IN ('pendiente','autorizado')
//                               — backstop de DB contra el doble clic, aunque
//                                 falle el advisory lock. El dominio atrapa el
//                                 23505 igual que openCashSession.
//   comprobantes_reconciliar_idx (storeId) WHERE estado IN ('pendiente','error')
//
export type Store = typeof stores.$inferSelect;
export type ImportBatch = typeof importBatches.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type Client = typeof clients.$inferSelect;
export type ClientAccountMovement = typeof clientAccountMovements.$inferSelect;
export type Product = typeof products.$inferSelect;
export type ProductVariant = typeof productVariants.$inferSelect;
export type Sale = typeof sales.$inferSelect;
export type SaleItem = typeof saleItems.$inferSelect;
export type StockMovement = typeof stockMovements.$inferSelect;
export type CashSession = typeof cashSessions.$inferSelect;

/**
 * Proveedores del local. El rubro es el que se propone al cargarle una
 * factura (se puede cambiar en cada una: un mayorista vende bebidas y
 * limpieza). El plazo es el habitual, en días: propone el vencimiento.
 */
export const proveedores = pgTable("proveedores", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  nombre: text("nombre").notNull(),
  cuit: text("cuit"),
  rubroId: integer("rubro_id").references(() => rubros.id),
  plazoDias: integer("plazo_dias"),
  telefono: text("telefono"),
  notas: text("notas"),
  activo: boolean("activo").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("proveedores_store_nombre_idx").on(t.storeId, t.nombre),
  check("proveedores_plazo_no_negativo", sql`${t.plazoDias} is null or ${t.plazoDias} >= 0`),
]);

/**
 * Facturas de compra. Es lo que se le debe al proveedor y, por su rubro, lo
 * que se gastó: el resumen de gastos las suma por la fecha de la factura. Los
 * pagos (abajo) bajan la deuda pero no son un gasto más, para no contar dos
 * veces la misma plata.
 *
 * Una mal cargada se anula con motivo, igual que un gasto.
 */
export const compras = pgTable("compras", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  proveedorId: integer("proveedor_id").notNull().references(() => proveedores.id),
  rubroId: integer("rubro_id").notNull().references(() => rubros.id),
  tipo: text("tipo"),
  numero: text("numero").notNull(),
  fecha: date("fecha", { mode: "string" }).notNull(),
  vencimiento: date("vencimiento", { mode: "string" }).notNull(),
  total: numeric("total", { precision: 12, scale: 2, mode: "number" }).notNull(),
  detalle: text("detalle"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  voidedAt: timestamp("voided_at"),
  voidedBy: text("voided_by").references(() => user.id),
  voidReason: text("void_reason"),
}, (t) => [
  index("compras_store_fecha_idx").on(t.storeId, t.fecha),
  index("compras_proveedor_idx").on(t.proveedorId),
  check("compras_total_positivo", sql`${t.total} > 0`),
  check("compras_vence_despues", sql`${t.vencimiento} >= ${t.fecha}`),
  check(
    "compras_anulacion_completa",
    sql`(${t.voidedAt} is null and ${t.voidedBy} is null and ${t.voidReason} is null)
      or (${t.voidedAt} is not null and ${t.voidedBy} is not null and ${t.voidReason} is not null)`,
  ),
]);

/**
 * Pagos a proveedores. Fuera de la caja (transferencia, cheque): son historial
 * y no tocan ningún arqueo. Se aplican a las facturas más viejas primero, y
 * con eso se sabe cuáles siguen pendientes y cuáles vencieron.
 */
export const pagosProveedor = pgTable("pagos_proveedor", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeId: integer("store_id").notNull().references(() => stores.id),
  proveedorId: integer("proveedor_id").notNull().references(() => proveedores.id),
  fecha: date("fecha", { mode: "string" }).notNull(),
  monto: numeric("monto", { precision: 12, scale: 2, mode: "number" }).notNull(),
  medio: text("medio").notNull(),
  detalle: text("detalle"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  voidedAt: timestamp("voided_at"),
  voidedBy: text("voided_by").references(() => user.id),
  voidReason: text("void_reason"),
}, (t) => [
  index("pagos_proveedor_proveedor_idx").on(t.proveedorId),
  check("pagos_proveedor_monto_positivo", sql`${t.monto} > 0`),
  check(
    "pagos_proveedor_anulacion_completa",
    sql`(${t.voidedAt} is null and ${t.voidedBy} is null and ${t.voidReason} is null)
      or (${t.voidedAt} is not null and ${t.voidedBy} is not null and ${t.voidReason} is not null)`,
  ),
]);

export type CashMovement = typeof cashMovements.$inferSelect;
export type Rubro = typeof rubros.$inferSelect;
export type Gasto = typeof gastos.$inferSelect;
export type Proveedor = typeof proveedores.$inferSelect;
export type Compra = typeof compras.$inferSelect;
export type PagoProveedor = typeof pagosProveedor.$inferSelect;
export type Commission = typeof commissions.$inferSelect;
export type StoreFiscalConfig = typeof storeFiscalConfig.$inferSelect;
export type StorePricingConfig = typeof storePricingConfig.$inferSelect;
export type Cotizacion = typeof cotizaciones.$inferSelect;
export type PriceRecalcBatch = typeof priceRecalcBatches.$inferSelect;
export type ArcaCredentials = typeof arcaCredentials.$inferSelect;
export type ArcaAccessTicket = typeof arcaAccessTickets.$inferSelect;
export type Comprobante = typeof comprobantes.$inferSelect;
export type NuevoComprobante = typeof comprobantes.$inferInsert;
export type DiningTable = typeof diningTables.$inferSelect;
export type FloorPlanMarker = typeof floorPlanMarkers.$inferSelect;
export type FloorMarkerType = (typeof floorMarkerTypeEnum.enumValues)[number];
export type Order = typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type OrderStatus = (typeof orderStatusEnum.enumValues)[number];
export type ArcaAmbiente = (typeof arcaAmbienteEnum.enumValues)[number];
export type ComprobanteClase = (typeof comprobanteClaseEnum.enumValues)[number];
export type ComprobanteEstado = (typeof comprobanteEstadoEnum.enumValues)[number];
