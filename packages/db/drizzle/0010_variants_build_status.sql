ALTER TABLE "variants" ADD COLUMN "build_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "build_checked_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "variants_build_unchecked_idx" ON "variants" USING btree ("commit_seq" DESC NULLS LAST,"id") WHERE "variants"."build_checked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "variants_build_failed_idx" ON "variants" USING btree ("build_failed_at") WHERE "variants"."build_failed_at" IS NOT NULL;