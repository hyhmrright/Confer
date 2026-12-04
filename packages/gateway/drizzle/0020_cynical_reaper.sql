CREATE TABLE "document_cleanup" (
	"whole_base" boolean DEFAULT false NOT NULL,
	"id" char(26) PRIMARY KEY NOT NULL,
	"storage_key" text
);
--> statement-breakpoint
CREATE TABLE "pending_memory_changes" (
	"memory_id" char(26) PRIMARY KEY NOT NULL,
	"operation_id" char(26) NOT NULL,
	"user_id" char(26) NOT NULL,
	"change" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pending_memory_changes" ADD CONSTRAINT "pending_memory_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;