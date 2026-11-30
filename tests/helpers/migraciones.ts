import type { PGlite } from "@electric-sql/pglite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DIR = path.resolve(__dirname, "../../drizzle");

/** Todos los `.sql` de drizzle/, en orden. Incluye las migraciones escritas a mano. */
function archivos() {
  return fs.readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
}

/** Aplica TODAS las migraciones de drizzle/ sobre una base vacía. */
export async function aplicarMigraciones(client: PGlite) {
  for (const file of archivos()) {
    const raw = fs.readFileSync(path.join(DIR, file), "utf8");
    for (const stmt of raw.split("--> statement-breakpoint")) {
      if (stmt.trim()) await client.exec(stmt);
    }
  }
}

/**
 * Huella del contenido de las migraciones. Si cambia un solo byte de un
 * `.sql`, la plantilla cacheada deja de servir y se arma de nuevo.
 */
export function huellaMigraciones(extra = "") {
  const h = crypto.createHash("sha256").update(extra);
  for (const file of archivos()) {
    h.update(file).update(fs.readFileSync(path.join(DIR, file)));
  }
  return h.digest("hex").slice(0, 16);
}
