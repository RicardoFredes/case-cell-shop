ALTER TABLE "dead_letter_messages" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dead_letter_messages" ADD COLUMN "resolution" text;