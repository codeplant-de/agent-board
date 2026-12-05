ALTER TABLE "task" ADD COLUMN "group_index" text;--> statement-breakpoint
CREATE INDEX "task_group_index_idx" ON "task" USING btree ("owner","group_index");--> statement-breakpoint
ALTER TABLE "task" ADD CONSTRAINT "task_group_index_blind" CHECK ("task"."group_index" ~ '^abh1[.][A-Za-z0-9_-]{43}$');