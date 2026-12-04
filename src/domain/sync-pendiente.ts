import { sql } from "drizzle-orm";

/**
 * Anota que el stock de estas variantes cambió y hay que empujarlo a las
 * plataformas donde están publicadas (ver src/domain/sync-stock.ts).
 *
 * Va en la MISMA transacción que el cambio de stock: es lo que hace imposible
 * mover stock acá y que la plataforma no se entere. Si la transacción vuelve
 * atrás, el pendiente también.
 *
 * Una sola sentencia y barata a propósito, porque corre en cada línea de cada
 * venta: solo escribe para variantes que tienen una publicación vinculada en
 * una integración activa. Una tienda sin integraciones no escribe nada.
 *
 * Archivo aparte de sync-stock.ts para que stock.ts lo pueda importar sin
 * ciclo (sync-stock.ts importa `applyStockMovement`).
 */
export async function marcarParaSincronizar(tx: any, storeId: number, variantIds: number[]): Promise<void> {
  const ids = [...new Set(variantIds)].filter((id) => Number.isInteger(id));
  if (ids.length === 0) return;
  await tx.execute(sql`
    INSERT INTO stock_sync_pendiente (store_id, variant_id, provider, marcado_en, intentos, ultimo_error, proximo_intento)
    SELECT DISTINCT l.store_id, l.variant_id, l.provider, now(), 0, NULL::text, NULL::timestamp
    FROM variant_external_links l
    JOIN store_integrations si
      ON si.store_id = l.store_id AND si.provider = l.provider AND si.activa
    WHERE l.store_id = ${storeId}
      AND l.variant_id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
    ON CONFLICT (store_id, variant_id, provider) DO UPDATE
      SET marcado_en = EXCLUDED.marcado_en, version = nextval('stock_sync_version_seq'),
          intentos = 0, ultimo_error = NULL, proximo_intento = NULL
  `);
}
