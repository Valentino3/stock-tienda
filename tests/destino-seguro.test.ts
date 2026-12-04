import { describe, it, expect } from "vitest";
import { destinoSeguro } from "@/lib/destino-seguro";

/**
 * El `?siguiente=` del login lo controla quien arma el link. Si pudiera
 * apuntar afuera, nuestro login serviría de trampolín para phishing.
 */
describe("destino después del login", () => {
  it("vuelve a una ruta de la app, con su query", () => {
    expect(destinoSeguro("/integraciones?instalada=tiendanube")).toBe("/integraciones?instalada=tiendanube");
  });

  it("sin destino, a la raíz", () => {
    expect(destinoSeguro(null)).toBe("/");
    expect(destinoSeguro("")).toBe("/");
  });

  it.each([
    "https://otro.com",
    "//otro.com",
    "/\\otro.com",
    "\\\\otro.com",
    "/\t/otro.com",
    "/\n/otro.com",
    "javascript:alert(1)",
    "integraciones",
  ])("nunca afuera: %j", (siguiente) => {
    expect(destinoSeguro(siguiente)).toBe("/");
  });
});
