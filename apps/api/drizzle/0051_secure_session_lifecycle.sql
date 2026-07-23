-- SEC-SESSIONS-01: disposable development repository, no backfill. Remove legacy rows
-- that cannot satisfy mandatory first-class session ownership, in safe dependency order,
-- BEFORE adding the non-null session column, composite FKs and hash-format checks.
-- Business data (users, orders, stores, ...) is intentionally preserved.
DELETE FROM "push_outbox";--> statement-breakpoint
DELETE FROM "push_devices";--> statement-breakpoint
DELETE FROM "refresh_tokens";--> statement-breakpoint
CREATE TYPE "public"."session_browser_family" AS ENUM('CHROME', 'FIREFOX', 'SAFARI', 'EDGE', 'OPERA', 'OTHER', 'UNKNOWN');--> statement-breakpoint
CREATE TYPE "public"."session_client_kind" AS ENUM('WEB', 'DRIVER_WEB');--> statement-breakpoint
CREATE TYPE "public"."session_device_class" AS ENUM('MOBILE', 'TABLET', 'DESKTOP', 'UNKNOWN');--> statement-breakpoint
CREATE TYPE "public"."session_os_family" AS ENUM('ANDROID', 'IOS', 'WINDOWS', 'MACOS', 'LINUX', 'OTHER', 'UNKNOWN');--> statement-breakpoint
CREATE TYPE "public"."session_revocation_reason" AS ENUM('LOGOUT', 'LOGOUT_ALL', 'REAUTHENTICATED', 'SESSION_CAP', 'REFRESH_REPLAY', 'PASSWORD_RESET', 'PASSWORD_CHANGED', 'ACCOUNT_BLOCKED', 'ROLE_CHANGED', 'STORE_SECURITY_CHANGED', 'IDENTITY_CHANGED', 'EXPIRED', 'ADMIN_REVOKED');--> statement-breakpoint
CREATE TYPE "public"."session_step_up_purpose" AS ENUM('SESSION_REVOKE', 'SESSIONS_REVOKE_ALL', 'PASSWORD_CHANGE', 'SECURITY_SETTINGS_CHANGE');--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"client_kind" "session_client_kind" NOT NULL,
	"browser_family" "session_browser_family" NOT NULL,
	"os_family" "session_os_family" NOT NULL,
	"device_class" "session_device_class" NOT NULL,
	"authenticated_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"idle_expires_at" timestamp with time zone NOT NULL,
	"absolute_expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"csrf_token_hash" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"revocation_reason" "session_revocation_reason",
	CONSTRAINT "auth_sessions_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "auth_sessions_time_order" CHECK ("auth_sessions"."created_at" <= "auth_sessions"."authenticated_at"
        and "auth_sessions"."authenticated_at" <= "auth_sessions"."last_activity_at"
        and "auth_sessions"."last_activity_at" <= "auth_sessions"."idle_expires_at"
        and "auth_sessions"."idle_expires_at" <= "auth_sessions"."absolute_expires_at"),
	CONSTRAINT "auth_sessions_revocation_pairing" CHECK (("auth_sessions"."revoked_at" is null) = ("auth_sessions"."revocation_reason" is null)),
	CONSTRAINT "auth_sessions_csrf_hash_format" CHECK ("auth_sessions"."csrf_token_hash" ~ '^[A-Za-z0-9_-]{43}$')
);
--> statement-breakpoint
CREATE TABLE "session_step_up_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"purpose" "session_step_up_purpose" NOT NULL,
	"token_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "session_step_up_grants_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "session_step_up_grants_version_nonneg" CHECK ("session_step_up_grants"."token_version" >= 0),
	CONSTRAINT "session_step_up_grants_time_order" CHECK ("session_step_up_grants"."created_at" <= "session_step_up_grants"."expires_at"),
	CONSTRAINT "session_step_up_grants_hash_format" CHECK ("session_step_up_grants"."token_hash" ~ '^[A-Za-z0-9_-]{43}$')
);
--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD COLUMN "generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "push_devices" ADD COLUMN "session_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_step_up_grants" ADD CONSTRAINT "session_step_up_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_step_up_grants" ADD CONSTRAINT "session_step_up_grants_session_fk" FOREIGN KEY ("session_id","user_id") REFERENCES "public"."auth_sessions"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_sessions_active_user_idx" ON "auth_sessions" USING btree ("user_id","last_activity_at") WHERE "auth_sessions"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "auth_sessions_cleanup_idx" ON "auth_sessions" USING btree ("absolute_expires_at");--> statement-breakpoint
CREATE INDEX "session_step_up_grants_cleanup_idx" ON "session_step_up_grants" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_fk" FOREIGN KEY ("family_id","user_id") REFERENCES "public"."auth_sessions"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_session_fk" FOREIGN KEY ("session_id","user_id") REFERENCES "public"."auth_sessions"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "refresh_tokens_family_generation_unique" ON "refresh_tokens" USING btree ("family_id","generation");--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_generation_nonneg" CHECK ("refresh_tokens"."generation" >= 0);--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_hash_format" CHECK ("refresh_tokens"."token_hash" ~ '^[A-Za-z0-9_-]{43}$');