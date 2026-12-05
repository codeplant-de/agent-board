ALTER TABLE "task" ADD COLUMN "requeue_on_stop" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "requeue_not_before" timestamp with time zone;