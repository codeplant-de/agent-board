ALTER TABLE "task" ADD COLUMN "continue_from" text;--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_continue_from_known" CHECK ("task"."continue_from" in ('session', 'handover'));