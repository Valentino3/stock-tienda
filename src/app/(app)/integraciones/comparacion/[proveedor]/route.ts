import ExcelJS from "exceljs";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { requireStoreOwner } from "@/lib/session";
import { xlsxResponse } from "@/lib/xlsx";
import { esProveedor, type Proveedor } from "@/domain/sync-stock";
import { compararCatalogos, queHacer, type EstadoComparacion } from "@/domain/comparar-catalogos";
import { conexion } from "@/lib/integraciones/sincronizar";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Excel con los dos catálogos lado a lado, para alinear los SKU antes de
 * vincular. Solo lee: no cambia nada ni acá ni en la plataforma.
 *
 * Solo el dueño: muestra el catálogo y el stock de las dos tiendas.
 */

const NOMBRE: Record<Proveedor, string> = { tiendanube: "Tienda Nube", mercadolibre: "MercadoLibre" };

const ESTADO: Record<EstadoComparacion, string> = {
  vinculada: "Vinculada",
  coincide: "Coincide por SKU",
  sin_sku: "Sin SKU allá",
  sku_no_existe: "SKU que acá no existe",
  sku_repetido: "SKU repetido allá",
};

export async function GET(req: Request, { params }: { params: Promise<{ proveedor: string }> }) {
  let storeId: number;
  try {
    ({ storeId } = await requireStoreOwner());
  } catch {
    return NextResponse.redirect(new URL("/vender", req.url));
  }
  const { proveedor } = await params;
  if (!esProveedor(proveedor)) return new Response("Plataforma inválida", { status: 404 });

  const c = await conexion(db, storeId, proveedor);
  if (!c) return NextResponse.redirect(new URL("/integraciones", req.url));

  const publicaciones = await c.listarPublicaciones();
  const { filas, soloAca } = await compararCatalogos(db, { storeId, provider: proveedor, publicaciones });
  const nombre = NOMBRE[proveedor];

  const wb = new ExcelJS.Workbook();

  const alla = wb.addWorksheet(`En ${nombre}`);
  alla.columns = [
    { header: "Estado", width: 22 },
    { header: `Producto en ${nombre}`, width: 40 },
    { header: `SKU en ${nombre}`, width: 18 },
    { header: `Stock en ${nombre}`, width: 12 },
    { header: "Producto acá", width: 40 },
    { header: "SKU acá", width: 18 },
    { header: "Stock acá", width: 11 },
    { header: "Sugerencia acá (nombre parecido)", width: 40 },
    { header: "SKU de la sugerencia", width: 18 },
    { header: "Parecido", width: 10 },
    { header: "Qué hacer", width: 60 },
  ];
  // Primero lo que hay que arreglar; lo vinculado, al final.
  const orden: EstadoComparacion[] = ["sku_no_existe", "sin_sku", "sku_repetido", "coincide", "vinculada"];
  const ordenadas = [...filas].sort((a, b) =>
    orden.indexOf(a.estado) - orden.indexOf(b.estado) || a.publicacion.titulo.localeCompare(b.publicacion.titulo, "es"));
  for (const f of ordenadas) {
    alla.addRow([
      ESTADO[f.estado],
      f.publicacion.titulo,
      f.publicacion.sku ?? "",
      f.publicacion.stock ?? "Sin límite",
      f.aca?.nombre ?? "",
      f.aca?.sku ?? "",
      f.aca?.stock ?? "",
      f.sugerencia?.nombre ?? "",
      f.sugerencia?.sku ?? "",
      f.sugerencia ? Math.round(f.sugerencia.parecido * 100) / 100 : "",
      queHacer(f, nombre),
    ]);
  }
  alla.getColumn(10).numFmt = "0%";

  const aca = wb.addWorksheet("Solo acá");
  aca.columns = [
    { header: "Producto acá", width: 40 },
    { header: "SKU acá", width: 18 },
    { header: "Stock acá", width: 11 },
    { header: "Qué hacer", width: 60 },
  ];
  for (const v of [...soloAca].sort((a, b) => a.nombre.localeCompare(b.nombre, "es"))) {
    aca.addRow([
      v.nombre, v.sku ?? "", v.stock,
      v.sku
        ? `No hay nada en ${nombre} con este SKU. Si lo vendés allá, cargá ${v.sku} en esa publicación.`
        : `Sin SKU: si lo vendés en ${nombre}, cargale el mismo SKU acá y allá.`,
    ]);
  }

  for (const ws of [alla, aca]) {
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: "frozen", ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
  }

  return xlsxResponse(wb, `comparacion_${proveedor}.xlsx`);
}
