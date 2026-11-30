CREATE TABLE "cotizaciones" (
	"fuente" text PRIMARY KEY NOT NULL,
	"compra" numeric(12, 2),
	"venta" numeric(12, 2) NOT NULL,
	"obtenida_en" timestamp NOT NULL,
	CONSTRAINT "cotizaciones_fuente_valida" CHECK ("cotizaciones"."fuente" in ('blue', 'oficial')),
	CONSTRAINT "cotizaciones_venta_positiva" CHECK ("cotizaciones"."venta" > 0)
);
--> statement-breakpoint
ALTER TABLE "store_pricing_config" ADD COLUMN "usd_fuente" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "store_pricing_config" ADD COLUMN "usd_recargo" numeric(12, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "store_pricing_config" ADD CONSTRAINT "store_pricing_config_usd_fuente_valida" CHECK ("store_pricing_config"."usd_fuente" in ('manual', 'blue', 'oficial'));--> statement-breakpoint
ALTER TABLE "store_pricing_config" ADD CONSTRAINT "store_pricing_config_usd_recargo_no_negativo" CHECK ("store_pricing_config"."usd_recargo" >= 0);