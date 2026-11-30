CREATE TABLE "ordenes_externas_pendientes" (
	"store_id" integer NOT NULL,
	"provider" text NOT NULL,
	"external_order_id" text NOT NULL,
	"recibida_en" timestamp DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"intentos" integer DEFAULT 0 NOT NULL,
	"ultimo_error" text,
	"proximo_intento" timestamp,
	CONSTRAINT "ordenes_externas_pendientes_store_id_provider_external_order_id_pk" PRIMARY KEY("store_id","provider","external_order_id")
);
--> statement-breakpoint
ALTER TABLE "ordenes_externas_pendientes" ADD CONSTRAINT "ordenes_externas_pendientes_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE no action ON UPDATE no action;