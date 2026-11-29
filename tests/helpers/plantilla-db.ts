import type { TestProject } from "vitest/node";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { aplicarMigraciones, huellaMigraciones } from "./migraciones";

/**
 * globalSetup: aplica las migraciones UNA vez por corrida y deja la base
 * volcada en un archivo. Cada `createTestDb()` arranca de ese volcado en vez de
 * replayar las 40 y pico migraciones: ~0,3 s contra ~3 s por base, y la
 * diferencia crece con cada migración nueva. Antes de esto CI estaba a dos
 * minutos de su timeout de 15.
 *
 * El archivo se nombra por la huella de las migraciones y la versión de
 * PGlite, así que tocar un `.sql` (o actualizar PGlite) arma otro.
 */
export default async function setup(project: TestProject) {
  const { version } = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../node_modules/@electric-sql/pglite/package.json"), "utf8"),
  ) as { version: string };
  const archivo = path.join(os.tmpdir(), `stock-tienda-pglite-${huellaMigraciones(version)}.tar`);

  if (!fs.existsSync(archivo)) {
    const client = new PGlite({ extensions: { pg_trgm } });
    await aplicarMigraciones(client);
    const dump = await client.dumpDataDir("none");
    await client.close();
    // Escribir aparte y renombrar: dos corridas en paralelo no pueden dejar
    // un volcado a medias con el nombre bueno.
    const tmp = `${archivo}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(await dump.arrayBuffer()));
    fs.renameSync(tmp, archivo);
  }

  project.provide("plantillaDb", archivo);
}

declare module "vitest" {
  export interface ProvidedContext {
    plantillaDb: string;
  }
}
