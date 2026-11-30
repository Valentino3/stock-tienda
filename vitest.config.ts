import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Aplica las migraciones una sola vez por corrida y vuelca la base; cada
    // createTestDb() arranca de ese volcado (ver tests/helpers/plantilla-db.ts).
    globalSetup: ["tests/helpers/plantilla-db.ts"],
    // Los tests de dominio levantan una PGlite nueva por caso. Con varios
    // workers en paralelo eso puede superar los 5 s por defecto, y el fallo
    // aparece como un timeout confuso en un test cualquiera.
    testTimeout: 30_000,
  },
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
});
