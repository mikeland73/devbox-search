-- One-off data migration: recompute versions.prerelease with the rules in
-- prerelease() (packages/core/src/version.ts), after a bare single-letter
-- suffix stopped counting as a PEP 440 pre-release. "1.1.1a", "0.9.3a" and
-- "2609b" become releases; "1.0.0b1", with a number, stays a prerelease.
-- Runs once, on the merge that ships it (migrate.yml), in the indexer
-- concurrency group so no import is mid-flight.
--
-- Same statement as 0008_prerelease_backfill.sql except the PEP 440 pattern,
-- which now needs a word tag (rc, alpha, beta, pre, preview) or a single
-- letter followed by a number, unless a dev segment is present:
--   1. PEP 440 with a pre-release or dev segment, matched lowercased;
--   2. SemVer-shaped with a prerelease starting with a word tag, any case;
--   3. it ends in alpha, beta, pre, preview or rc.
-- migration.live.test.ts checks this expression against isPrerelease().
-- No schema change; the snapshot is unchanged.
UPDATE "versions"
SET "prerelease" = NOT "prerelease"
WHERE "prerelease" <> (
  lower("version") ~ '^[\t\n\f\r ]*v?(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:[-_.]?(?:(?:rc|alpha|beta|pre|preview)[-_.]?[0-9]*|(?:a|b|c)[-_.]?[0-9]+)(?:-[0-9]+|[-_.]?(?:post|rev|r)[-_.]?[0-9]*)?(?:[-_.]?dev[-_.]?[0-9]*)?|(?:[-_.]?(?:a|b|c|rc|alpha|beta|pre|preview)[-_.]?[0-9]*)?(?:-[0-9]+|[-_.]?(?:post|rev|r)[-_.]?[0-9]*)?[-_.]?dev[-_.]?[0-9]*)(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?[\t\n\f\r ]*$'
  OR "version" ~* '^v?(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){0,2}-(?:rc|alpha|beta|pre|preview|dev)[0-9]*(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$'
  OR "version" ~ '(?:alpha|beta|pre|preview|rc)$'
);
