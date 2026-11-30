ALTER TABLE "store_integrations" ADD COLUMN "conectada_en" timestamp;--> statement-breakpoint
UPDATE "store_integrations" SET "conectada_en" = "created_at" WHERE "conectada_en" IS NULL;
