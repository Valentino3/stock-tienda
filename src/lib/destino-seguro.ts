/**
 * A dónde ir después del login, a partir de un `?siguiente=` que llega en la
 * URL. Solo rutas de esta app: un `siguiente` que apunte afuera (`//otro.com`,
 * `https://…`, `/\otro.com`) sería un redirect abierto, un link de phishing
 * que muestra nuestro login y después lleva a donde quiera.
 *
 * Los caracteres de control van afuera porque el navegador los borra al
 * interpretar la URL: `/\t/otro.com` termina siendo `//otro.com`.
 */
export function destinoSeguro(siguiente: string | null | undefined): string {
  if (!siguiente) return "/";
  if (!siguiente.startsWith("/") || siguiente.startsWith("//")) return "/";
  if (/[\\\u0000-\u001f\u007f]/.test(siguiente)) return "/";
  return siguiente;
}
