import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, seedTestStore } from "./helpers/db";
import { products, productVariants } from "@/db/schema";
import { confirmarVinculos, type PublicacionListada } from "@/domain/integraciones";
import { compararCatalogos, normalizarNombre, queHacer, similitud } from "@/domain/comparar-catalogos";

/**
 * La comparación de catálogos es para alinear SKUs a mano. Lo que importa:
 * - cada publicación cae en el estado correcto;
 * - la sugerencia por nombre ayuda, pero nunca propone una variante que ya
 *   está tomada por otra publicación;
 * - "Solo acá" lista lo que falta publicar, sin lo que ya cruza.
 */

let db: Awaited<ReturnType<typeof createTestDb>>;
let store: number;
const ids: Record<string, number> = {};

async function variante(producto: string, nombre: string, sku: string | null, stock: number, opts: { llevaStock?: boolean } = {}) {
  const [p] = await db.insert(products)
    .values({ storeId: store, name: producto, basePrice: 100, tracksStock: opts.llevaStock ?? true }).returning();
  const [v] = await db.insert(productVariants)
    .values({ storeId: store, productId: p.id, name: nombre, sku, stock }).returning();
  return v.id;
}

const pub = (id: string, titulo: string, sku: string | null, stock: number | null = 1): PublicacionListada =>
  ({ externalProductId: id, externalVariantId: `${id}v`, titulo, sku, stock });

beforeEach(async () => {
  db = await createTestDb();
  store = await seedTestStore(db);
  ids.mazo = await variante("Mazo Pikachu", "", "MAZO-PIKA", 5);
  ids.remera = await variante("Remera básica", "M", "REM-M", 3);
  ids.taza = await variante("Taza blanca", "", null, 7);
  ids.dado = await variante("Dado rojo", "", "DADO-R", 2);
  ids.servicio = await variante("Envío", "", "ENVIO", 0, { llevaStock: false });
  await confirmarVinculos(db, { storeId: store, provider: "tiendanube", vinculos: [{ variantId: ids.dado, externalProductId: "9", externalVariantId: "9v" }] });
});

describe("comparar catálogos", () => {
  it("clasifica cada publicación y sugiere por nombre lo que no cruza", async () => {
    const { filas, soloAca } = await compararCatalogos(db, {
      storeId: store, provider: "tiendanube",
      publicaciones: [
        pub("1", "Mazo Pikachu", "MAZO-PIKA", 4),
        pub("2", "Remera Basica (M)", null),
        pub("3", "Taza Blanca", "TAZA-1"),
        pub("4", "Llavero", "LLAV"),
        pub("5", "Sobre A", "REP"),
        pub("6", "Sobre B", "REP"),
        pub("9", "Dado", "otro-sku"),
      ],
    });
    const por = Object.fromEntries(filas.map((f) => [f.publicacion.externalProductId, f]));
    expect(por["1"]).toMatchObject({ estado: "coincide", aca: { variantId: ids.mazo, stock: 5 } });
    expect(por["2"]).toMatchObject({ estado: "sin_sku", sugerencia: { variantId: ids.remera } });
    expect(por["3"]).toMatchObject({ estado: "sku_no_existe", sugerencia: { variantId: ids.taza } });
    expect(por["4"]).toMatchObject({ estado: "sku_no_existe", sugerencia: null });
    expect(por["5"].estado).toBe("sku_repetido");
    expect(por["6"].estado).toBe("sku_repetido");
    // El vínculo manda, aunque el SKU de allá sea otro.
    expect(por["9"]).toMatchObject({ estado: "vinculada", aca: { variantId: ids.dado } });

    // Solo acá: lo que no cruzó por vínculo ni por SKU. Lo que no lleva stock
    // (un servicio) no entra.
    expect(soloAca.map((v) => v.variantId).sort()).toEqual([ids.remera, ids.taza].sort());
  });

  it("no sugiere una variante que ya cruzó con otra publicación", async () => {
    const { filas } = await compararCatalogos(db, {
      storeId: store, provider: "tiendanube",
      publicaciones: [pub("1", "Mazo Pikachu", "MAZO-PIKA"), pub("2", "Mazo Pikachu", null)],
    });
    expect(filas.find((f) => f.publicacion.externalProductId === "2")!.sugerencia).toBeNull();
  });

  it("solo lee: no vincula ni cambia nada", async () => {
    await compararCatalogos(db, { storeId: store, provider: "tiendanube", publicaciones: [pub("1", "Mazo Pikachu", "MAZO-PIKA")] });
    const otra = await compararCatalogos(db, { storeId: store, provider: "tiendanube", publicaciones: [pub("1", "Mazo Pikachu", "MAZO-PIKA")] });
    expect(otra.filas[0].estado).toBe("coincide");
  });

  it("qué hacer: una instrucción concreta por estado", async () => {
    const { filas } = await compararCatalogos(db, {
      storeId: store, provider: "tiendanube",
      publicaciones: [pub("2", "Remera Basica M", null), pub("3", "Taza Blanca", "TAZA-1"), pub("1", "Mazo Pikachu", "MAZO-PIKA")],
    });
    const por = Object.fromEntries(filas.map((f) => [f.publicacion.externalProductId, queHacer(f, "Tienda Nube")]));
    expect(por["2"]).toContain("REM-M");
    expect(por["3"]).toContain("TAZA-1");
    expect(por["1"]).toBe("Apretar Vincular en Integraciones.");
  });
});

describe("parecido de nombres", () => {
  it("ignora mayúsculas, tildes y signos", () => {
    expect(normalizarNombre("Remera Básica (M)")).toBe("remera basica m");
  });

  it("aguanta el orden cambiado y un error de tipeo; separa cosas distintas", () => {
    expect(similitud("Mazo Pikachu", "Pikachu Mazo")).toBe(1);
    expect(similitud("Pikachu", "Pickachu")).toBeGreaterThan(0.7);
    expect(similitud("Taza blanca", "Mazo Pikachu")).toBeLessThan(0.3);
  });
});
