ALTER TYPE "public"."movement_type" ADD VALUE 'venta_externa';--> statement-breakpoint
CREATE TABLE "external_orders" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "external_orders_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"store_id" integer NOT NULL,
	"provider" text NOT NULL,
	"external_order_id" text NOT NULL,
	"estado" text DEFAULT 'aplicada' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"cancelada_at" timestamp,
	CONSTRAINT "external_orders_estado_valido" CHECK ("external_orders"."estado" in ('aplicada', 'cancelada'))
);
--> statement-breakpoint
CREATE TABLE "stock_sync_pendiente" (
	"store_id" integer NOT NULL,
	"variant_id" integer NOT NULL,
	"provider" text NOT NULL,
	"marcado_en" timestamp DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"intentos" integer DEFAULT 0 NOT NULL,
	"ultimo_error" text,
	"proximo_intento" timestamp,
	CONSTRAINT "stock_sync_pendiente_store_id_variant_id_provider_pk" PRIMARY KEY("store_id","variant_id","provider")
);
--> statement-breakpoint
CREATE TABLE "store_integrations" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "store_integrations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"store_id" integer NOT NULL,
	"provider" text NOT NULL,
	"external_store_id" text NOT NULL,
	"access_token_sealed" text,
	"refresh_token_sealed" text,
	"token_expires_at" timestamp,
	"activa" boolean DEFAULT true NOT NULL,
	"colchon" integer DEFAULT 0 NOT NULL,
	"ultima_sincronizacion" timestamp,
	"ultimo_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "store_integrations_provider_valido" CHECK ("store_integrations"."provider" in ('tiendanube', 'mercadolibre')),
	CONSTRAINT "store_integrations_colchon_no_negativo" CHECK ("store_integrations"."colchon" >= 0)
);
--> statement-breakpoint
CREATE TABLE "variant_external_links" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "variant_external_links_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"store_id" integer NOT NULL,
	"variant_id" integer NOT NULL,
	"provider" text NOT NULL,
	"external_product_id" text NOT NULL,
	"external_variant_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "variant_external_links_provider_valido" CHECK ("variant_external_links"."provider" in ('tiendanube', 'mercadolibre'))
);
--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "created_by" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_movements" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "external_ref" text;--> statement-breakpoint
ALTER TABLE "external_orders" ADD CONSTRAINT "external_orders_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_sync_pendiente" ADD CONSTRAINT "stock_sync_pendiente_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_sync_pendiente" ADD CONSTRAINT "stock_sync_pendiente_variant_id_product_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."product_variants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_integrations" ADD CONSTRAINT "store_integrations_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variant_external_links" ADD CONSTRAINT "variant_external_links_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "variant_external_links" ADD CONSTRAINT "variant_external_links_variant_id_product_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."product_variants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "external_orders_unica_idx" ON "external_orders" USING btree ("store_id","provider","external_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "store_integrations_store_provider_idx" ON "store_integrations" USING btree ("store_id","provider");--> statement-breakpoint
CREATE UNIQUE INDEX "store_integrations_provider_external_idx" ON "store_integrations" USING btree ("provider","external_store_id");--> statement-breakpoint
CREATE INDEX "variant_external_links_store_variant_idx" ON "variant_external_links" USING btree ("store_id","variant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "variant_external_links_externo_idx" ON "variant_external_links" USING btree ("store_id","provider","external_product_id",coalesce("external_variant_id", ''));--> statement-breakpoint
CREATE INDEX "stock_movements_external_ref_idx" ON "stock_movements" USING btree ("external_ref") WHERE "stock_movements"."external_ref" is not null;