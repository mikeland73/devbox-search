-- Hydra build-failure status per variant (schema.ts, indexer buildCheck.ts).
-- Both columns are nullable with no default, so adding them is catalog-only.
-- The unchecked index starts out covering every variant (nothing has been
-- checked yet) and shrinks as check-builds works through them; building it
-- is one pass over variants, a few seconds to a minute, under the migrate
-- workflow's concurrency group, so no import runs meanwhile.
ALTER TABLE "variants" ADD COLUMN "build_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "variants" ADD COLUMN "build_checked_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "variants_build_unchecked_idx" ON "variants" USING btree ("commit_seq" DESC NULLS LAST,"id") WHERE "variants"."build_checked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "variants_build_failed_idx" ON "variants" USING btree ("build_failed_at") WHERE "variants"."build_failed_at" IS NOT NULL;