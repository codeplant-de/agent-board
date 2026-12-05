ALTER TABLE "task" ADD COLUMN "title_set" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "agent_title" text;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_agent_title_sealed" CHECK ("task"."agent_title" ~ '^abe1[.][A-Za-z0-9_-]{38,}$');