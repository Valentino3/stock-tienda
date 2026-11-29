ALTER TYPE "public"."payment_method" ADD VALUE 'efectivo_usd';--> statement-breakpoint
ALTER TABLE "cash_sessions" ADD COLUMN "opening_usd" numeric(12, 2) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "cash_sessions" ADD COLUMN "expected_usd" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "cash_sessions" ADD COLUMN "counted_usd" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "cash_sessions" ADD COLUMN "difference_usd" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "sale_payments" ADD COLUMN "usd_amount" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "cash_sessions" ADD CONSTRAINT "cash_sessions_opening_usd_no_negativo" CHECK ("cash_sessions"."opening_usd" >= 0);--> statement-breakpoint
ALTER TABLE "sale_payments" ADD CONSTRAINT "sale_payments_usd_si_y_solo_si_dolares" CHECK (("sale_payments"."method"::text = 'efectivo_usd' and "sale_payments"."usd_amount" is not null and "sale_payments"."usd_amount" > 0) or ("sale_payments"."method"::text <> 'efectivo_usd' and "sale_payments"."usd_amount" is null));