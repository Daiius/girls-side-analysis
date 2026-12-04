CREATE TABLE "account" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp(3) with time zone,
	"refresh_token_expires_at" timestamp(3) with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "characters" (
	"series" smallint,
	"sort" smallint,
	"name" varchar(20) NOT NULL UNIQUE,
	"reading" varchar(40) NOT NULL,
	CONSTRAINT "characters_pkey" PRIMARY KEY("series","sort"),
	CONSTRAINT "characters_series_check" CHECK ("series" >= 1),
	CONSTRAINT "characters_sort_check" CHECK ("sort" >= 1),
	CONSTRAINT "characters_name_check" CHECK ("name" <> ''),
	CONSTRAINT "characters_reading_check" CHECK ("reading" <> '')
);
--> statement-breakpoint
CREATE TABLE "daily_oshi_count" (
	"snapshot_date" date,
	"oshi" varchar(20),
	"related_chara" varchar(20),
	"count" integer NOT NULL,
	CONSTRAINT "daily_oshi_count_pkey" PRIMARY KEY("snapshot_date","oshi","related_chara"),
	CONSTRAINT "daily_oshi_count_count_check" CHECK ("count" >= 1),
	CONSTRAINT "daily_oshi_count_pair_check" CHECK ("oshi" <> "related_chara")
);
--> statement-breakpoint
CREATE TABLE "latest_votes" (
	"twitter_id" varchar(32),
	"voted_date" date NOT NULL,
	"character_name" varchar(20),
	"level" smallint NOT NULL,
	CONSTRAINT "latest_votes_pkey" PRIMARY KEY("twitter_id","character_name"),
	CONSTRAINT "latest_votes_level_check" CHECK ("level" >= 0),
	CONSTRAINT "latest_votes_twitter_id_check" CHECK ("twitter_id" <> '')
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"expires_at" timestamp(3) with time zone NOT NULL,
	"token" varchar(255) NOT NULL UNIQUE,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" varchar(36) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" varchar(255) NOT NULL,
	"email" varchar(255) NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"twitter_id" varchar(32) UNIQUE,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_states" (
	"twitter_id" varchar(32),
	"recorded_date" date,
	"series" smallint,
	"status" varchar(20) NOT NULL,
	CONSTRAINT "user_states_pkey" PRIMARY KEY("twitter_id","recorded_date","series"),
	CONSTRAINT "user_states_series_check" CHECK ("series" >= 1),
	CONSTRAINT "user_states_twitter_id_check" CHECK ("twitter_id" <> '')
);
--> statement-breakpoint
CREATE TABLE "user_states_master" (
	"state" varchar(20) PRIMARY KEY,
	"sort" smallint NOT NULL,
	CONSTRAINT "user_states_master_sort_check" CHECK ("sort" >= 0)
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" varchar(36) PRIMARY KEY DEFAULT gen_random_uuid(),
	"identifier" varchar(255) NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "votes" (
	"twitter_id" varchar(32),
	"voted_date" date,
	"character_name" varchar(20),
	"level" smallint NOT NULL,
	CONSTRAINT "votes_pkey" PRIMARY KEY("twitter_id","voted_date","character_name"),
	CONSTRAINT "votes_level_check" CHECK ("level" >= 0),
	CONSTRAINT "votes_twitter_id_check" CHECK ("twitter_id" <> '')
);
--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE INDEX "daily_oshi_count_oshi_date_idx" ON "daily_oshi_count" ("oshi","snapshot_date");--> statement-breakpoint
CREATE INDEX "latest_votes_character_name_idx" ON "latest_votes" ("character_name");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "daily_oshi_count" ADD CONSTRAINT "daily_oshi_count_oshi_characters_name_fkey" FOREIGN KEY ("oshi") REFERENCES "characters"("name") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "daily_oshi_count" ADD CONSTRAINT "daily_oshi_count_related_chara_characters_name_fkey" FOREIGN KEY ("related_chara") REFERENCES "characters"("name") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "latest_votes" ADD CONSTRAINT "latest_votes_character_name_characters_name_fkey" FOREIGN KEY ("character_name") REFERENCES "characters"("name") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_states" ADD CONSTRAINT "user_states_status_user_states_master_state_fkey" FOREIGN KEY ("status") REFERENCES "user_states_master"("state") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "votes" ADD CONSTRAINT "votes_character_name_characters_name_fkey" FOREIGN KEY ("character_name") REFERENCES "characters"("name") ON DELETE RESTRICT ON UPDATE CASCADE;