ALTER TABLE "sales" ADD COLUMN "moneda" text DEFAULT 'ARS' NOT NULL;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "usd_rate" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "sales" ADD CONSTRAINT "sales_moneda_valida" CHECK ("sales"."moneda" in ('ARS', 'USD'));--> statement-breakpoint
ALTER TABLE "sales" ADD CONSTRAINT "sales_usd_con_cotizacion" CHECK (("sales"."moneda" = 'ARS' and "sales"."usd_rate" is null) or ("sales"."moneda" = 'USD' and "sales"."usd_rate" is not null and "sales"."usd_rate" > 0));