CREATE TABLE "machine_settings" (
	"owner" text DEFAULT current_setting('app.owner', true) NOT NULL,
	"machine" text NOT NULL,
	"version" integer NOT NULL,
	"document" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "machine_settings_owner_machine_pk" PRIMARY KEY("owner","machine"),
	CONSTRAINT "machine_settings_document_sealed" CHECK ("machine_settings"."document" ~ '^abe1[.][A-Za-z0-9_-]{38,}$'),
	CONSTRAINT "machine_settings_version_positive" CHECK ("machine_settings"."version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "machine_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "machine_settings" ADD CONSTRAINT "machine_settings_owner_app_user_username_fk" FOREIGN KEY ("owner") REFERENCES "public"."app_user"("username") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "machine_settings" ADD CONSTRAINT "machine_settings_machine_fk" FOREIGN KEY ("owner","machine") REFERENCES "public"."machine"("owner","name") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant" ON "machine_settings" AS PERMISSIVE FOR ALL TO "board_app" USING (owner = (select current_setting('app.owner', true))) WITH CHECK (owner = (select current_setting('app.owner', true)));