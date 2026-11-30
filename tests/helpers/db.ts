import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq, isNull } from "drizzle-orm";
import fs from "node:fs";
import { afterAll, afterEach, beforeEach, inject } from "vitest";
import * as schema from "@/db/schema";
import { aplicarMigraciones } from "./migraciones";

let plantilla: Blob | undefined;

/*
 * Cada PGlite pesa ~40 MB de datos más su heap WASM, y nadie las cerraba. Con
 * las bases saliendo del volcado diez veces más rápido, el GC no llegaba: la
 * suite pasó los 25 GB y el runner de CI la mataba a mitad de los tests.
 *
 * Se cierran solas: la creada durante un test (beforeEach o el cuerpo) al
 * terminar ese test; la creada en un beforeAll, al terminar el archivo. Los
 * hooks se registran al importar este módulo, antes que los del archivo, así
 * que el beforeEach de acá corre primero y el afterEach de acá, último.
 */
let delTest: PGlite[] | null = null;
const delArchivo: PGlite[] = [];

beforeEach(() => {
  delTest = [];
});
afterEach(async () => {
  const abiertas = delTest ?? [];
  delTest = null;
  await Promise.all(abiertas.map((c) => c.close()));
});
afterAll(async () => {
  await Promise.all(delArchivo.splice(0).map((c) => c.close()));
});

/**
 * Base nueva por llamada, con TODAS las migraciones de drizzle/ aplicadas.
 *
 * Arranca del volcado que arma `plantilla-db.ts` (globalSetup) en vez de
 * replayar las migraciones cada vez. Sin globalSetup (otro runner, otra
 * config) cae al replay de siempre: más lento, mismo resultado.
 */
export async function createTestDb() {
  const archivo = inject("plantillaDb");
  if (archivo && !plantilla) plantilla = new Blob([fs.readFileSync(archivo)]);

  const client = plantilla
    ? new PGlite({ extensions: { pg_trgm }, loadDataDir: plantilla })
    : new PGlite({ extensions: { pg_trgm } });
  (delTest ?? delArchivo).push(client);
  if (!plantilla) await aplicarMigraciones(client);
  return drizzle(client, { schema });
}

export async function seedTestStore(
  db: Awaited<ReturnType<typeof createTestDb>>,
  slug = "t1",
  name = "Tienda Test"
) {
  const [s] = await db.insert(schema.stores).values({ name, slug }).returning();
  return s.id;
}

export async function seedTestUser(
  db: Awaited<ReturnType<typeof createTestDb>>,
  id = "u1",
  role = "employee",
  storeId: number | null = null
) {
  await db.insert(schema.user).values({ id, name: "Test", email: `${id}@test.com`, role, storeId });
  return id;
}

type TestDb = Awaited<ReturnType<typeof createTestDb>>;

/**
 * Venta mínima con una línea, sin pasar por createSale. Sirve para los tests
 * fiscales, que necesitan una venta a la que colgarle comprobantes pero no
 * están probando la lógica de venta.
 */
export async function seedTestSale(
  db: TestDb,
  opts: { storeId: number; userId?: string; total?: number; discountAmount?: number; quantity?: number; unitPrice?: number }
) {
  const userId = opts.userId ?? "u1";
  const quantity = opts.quantity ?? 1;
  const unitPrice = opts.unitPrice ?? opts.total ?? 1000;
  const total = opts.total ?? quantity * unitPrice;

  const [p] = await db.insert(schema.products)
    .values({ storeId: opts.storeId, name: "Producto test", basePrice: unitPrice }).returning();
  const [v] = await db.insert(schema.productVariants)
    .values({ storeId: opts.storeId, productId: p.id, name: "", stock: 100 }).returning();
  // Reusa la caja abierta si ya hay una: cash_sessions_one_open_idx solo permite
  // una por tienda, así que varias ventas seguidas comparten sesión.
  const [abierta] = await db.select().from(schema.cashSessions).where(and(
    eq(schema.cashSessions.storeId, opts.storeId),
    isNull(schema.cashSessions.closedAt),
  )).limit(1);
  const session = abierta ?? (await db.insert(schema.cashSessions)
    .values({ storeId: opts.storeId, openedBy: userId, openingCash: 0 }).returning())[0];
  const [sale] = await db.insert(schema.sales).values({
    storeId: opts.storeId, sellerId: userId, registeredBy: userId, cashSessionId: session.id,
    total, discountAmount: opts.discountAmount ?? 0, paymentMethod: "efectivo",
  }).returning();
  // Toda venta tiene su pago: es la invariante que sostiene el arqueo.
  await db.insert(schema.salePayments)
    .values({ saleId: sale.id, method: "efectivo", amount: total });
  await db.insert(schema.saleItems)
    .values({ saleId: sale.id, variantId: v.id, quantity, unitPrice });

  return { sale, variantId: v.id, productId: p.id, cashSessionId: session.id };
}


/**
 * Ventas insertadas a mano, con su fila de pago.
 *
 * Existe porque el arqueo suma de `sale_payments`: una venta insertada
 * directamente en `sales` no aporta nada al esperado, y el test falla con un
 * numero que no explica por que. Todo insert crudo a `sales` en los tests
 * deberia pasar por aca.
 */
export async function sembrarVentasCrudas(
  db: TestDb,
  filas: (typeof schema.sales.$inferInsert)[],
) {
  const ventas = await db.insert(schema.sales).values(filas).returning();
  await db.insert(schema.salePayments).values(
    ventas.map((v) => ({ saleId: v.id, method: v.paymentMethod, amount: v.total })),
  );
  return ventas;
}
