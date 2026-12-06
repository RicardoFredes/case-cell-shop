CREATE TABLE "product_stock" (
	"product_id" text PRIMARY KEY NOT NULL,
	"available" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_stock_available_non_negative" CHECK ("product_stock"."available" >= 0)
);
