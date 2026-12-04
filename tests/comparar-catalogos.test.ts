import { describe, it, expect, beforeEach } from "vitest";
import { createTestDb, seedTestStore } from "./helpers/db";
import { products, productVariants } from "@/db/schema";
import { confirmarVinculos, type PublicacionListada } from "@/domain/integraciones";
import {
  compararCatalogos, normalizarNombre, proponerVinculosPorNombre, queHacer, similitud,
} from "@/domain/comparar-catalogos";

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

describe("vincular por nombre", () => {
  it("propone uno a uno, del más parecido al menos, sin lo vinculado ni lo que cruza por SKU", async () => {
    const remeraL = await variante("Remera básica", "L", "REM-L", 4);
    const pares = await proponerVinculosPorNombre(db, {
      storeId: store, provider: "tiendanube",
      publicaciones: [
        pub("1", "Mazo Pikachu", "MAZO-PIKA"), // cruza por SKU: no entra
        pub("9", "Dado rojo", "x"), // ya vinculada: no entra
        pub("20", "Remera Basica (M)", "TN-REM-M"),
        pub("21", "Remera Basica (L)", null),
        pub("22", "Taza Blanka", "TN-TAZA"),
        pub("23", "Algo que no tiene nada que ver", "TN-X"),
      ],
    });
    const por = Object.fromEntries(pares.map((p) => [p.aca.variantId, p.publicacion.externalProductId]));
    // Cada remera con su talle, aunque las dos se parezcan entre sí.
    expect(por[ids.remera]).toBe("20");
    expect(por[remeraL]).toBe("21");
    // Un error de tipeo igual se encuentra.
    expect(por[ids.taza]).toBe("22");
    expect(por[ids.mazo]).toBeUndefined();
    expect(por[ids.dado]).toBeUndefined();
    expect(pares.map((p) => p.publicacion.externalProductId)).not.toContain("23");
    // Uno a uno.
    const alla = pares.map((p) => p.publicacion.externalProductId);
    expect(new Set(alla).size).toBe(alla.length);
  });

  it("viene tildado solo lo de parecido alto", async () => {
    const pares = await proponerVinculosPorNombre(db, {
      storeId: store, provider: "tiendanube",
      publicaciones: [pub("30", "Taza blanca", "TN-1"), pub("31", "Remera básica talle M algodón", "TN-2")],
    });
    const por = Object.fromEntries(pares.map((p) => [p.publicacion.externalProductId, p]));
    expect(por["30"].sugerido).toBe(true);
    expect(por["31"]?.sugerido ?? false).toBe(false);
  });

  it("sin nada parecido, no propone nada", async () => {
    expect(await proponerVinculosPorNombre(db, {
      storeId: store, provider: "tiendanube", publicaciones: [pub("40", "Zapatillas running", "Z")],
    })).toEqual([]);
  });
});
