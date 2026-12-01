-- One-off data migration: recompute versions.prerelease with the rules in
-- prerelease() (packages/core/src/version.ts). Runs once, on the merge that
-- ships it (migrate.yml), in the indexer concurrency group so no import is
-- mid-flight.
--
-- The importer inserts versions with ON CONFLICT DO NOTHING, so a stored
-- version keeps the flag it was first written with. This rewrites every row
-- whose flag differs from the current rules. It flags dotted-tail tagged
-- prereleases ("27.0.0-alpha.0.2.0") and PEP 440 dev releases ("1.0.0.dev1"),
-- and unflags "v"-prefixed versions whose suffix is not a tag ("v1.2.2-0",
-- "v0.0.1-git").
--
-- A version is a prerelease when any of these holds (same order as the code):
--   1. PEP 440 with a pre-release or dev segment, matched lowercased;
--   2. SemVer-shaped with a prerelease starting with a word tag, any case;
--   3. it ends in alpha, beta, pre, preview or rc.
-- migration.live.test.ts checks this expression against isPrerelease().
-- No schema change; the snapshot is unchanged.
UPDATE "versions"
SET "prerelease" = NOT "prerelease"
WHERE "prerelease" <> (
  lower("version") ~ '^[\t\n\f\r ]*v?(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:[-_.]?(?:a|b|c|rc|alpha|beta|pre|preview)[-_.]?[0-9]*(?:-[0-9]+|[-_.]?(?:post|rev|r)[-_.]?[0-9]*)?(?:[-_.]?dev[-_.]?[0-9]*)?|(?:-[0-9]+|[-_.]?(?:post|rev|r)[-_.]?[0-9]*)?[-_.]?dev[-_.]?[0-9]*)(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?[\t\n\f\r ]*$'
  OR "version" ~* '^v?(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){0,2}-(?:rc|alpha|beta|pre|preview|dev)[0-9]*(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$'
  OR "version" ~ '(?:alpha|beta|pre|preview|rc)$'
);
