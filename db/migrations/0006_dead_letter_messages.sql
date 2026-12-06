CREATE TABLE "dead_letter_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message_id" text NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"correlation_id" text NOT NULL,
	"attempts" integer NOT NULL,
	"reason" text NOT NULL,
	"last_error" text NOT NULL,
	"dead_lettered_at" timestamp with time zone DEFAULT now() NOT NULL
);
