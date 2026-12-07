ALTER TABLE "product_stock" RENAME COLUMN "available" TO "on_hand";--> statement-breakpoint
ALTER TABLE "product_stock" RENAME CONSTRAINT "product_stock_available_non_negative" TO "product_stock_on_hand_non_negative";--> statement-breakpoint
ALTER TABLE "product_stock" ADD COLUMN "reserved" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "product_stock" ADD COLUMN "unit_price_cents" integer;--> statement-breakpoint
ALTER TABLE "product_stock" ADD COLUMN "erp_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "product_stock" ADD CONSTRAINT "product_stock_reserved_non_negative" CHECK ("product_stock"."reserved" >= 0);--> statement-breakpoint
CREATE TABLE "product_sync_state" (
	"id" text PRIMARY KEY NOT NULL,
	"last_success_at" timestamp with time zone NOT NULL
);
