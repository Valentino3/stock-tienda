import { describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import fs from "node:fs";
import path from "node:path";

/**
 * Cada migración tiene que poder aplicarse dentro de una transacción.
 *
 * Así las corre producción: el migrador de drizzle (`npm run migrate` y el
 * deploy, ver scripts/migrar-en-deploy.ts) mete todas las pendientes en una
 * sola transacción. `createTestDb` en cambio las aplica sentencia por
 * sentencia, en autocommit, y ahí hay errores que no aparecen.
 *
 * El caso que motivó esto: agregar un valor a un enum (`ALTER TYPE ... ADD
 * VALUE`) y usarlo en la misma transacción —un CHECK, un default, un
 * backfill— falla con "unsafe use of new value" recién en el deploy. En los
 * tests pasaba en verde.
 */

const dir = path.resolve(__dirname, "../drizzle");

describe("migraciones en una transacción", () => {
  // Cada una en su propia transacción, con las anteriores ya commiteadas: es
  // lo que pasa en un deploy. Todas juntas desde cero NO sirve para esto:
  // Postgres sí deja usar el valor nuevo de un enum creado en la misma
  // transacción, y el enum nace en la 0000.
  it("cada migración aplica dentro de BEGIN … COMMIT sobre las anteriores", async () => {
    const client = new PGlite({ extensions: { pg_trgm } });
    try {
      const archivos = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
      for (const archivo of archivos) {
        const raw = fs.readFileSync(path.join(dir, archivo), "utf8");
        await client.exec("BEGIN");
        try {
          for (const stmt of raw.split("--> statement-breakpoint")) {
            if (stmt.trim()) await client.exec(stmt);
          }
          await client.exec("COMMIT");
        } catch (err) {
          await client.exec("ROLLBACK").catch(() => {});
          throw new Error(`${archivo}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const r = await client.query<{ n: number }>(
        "select count(*)::int as n from information_schema.tables where table_schema = 'public'",
      );
      expect(r.rows[0].n).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  });
});
