-- One-off data backfill for the extended prerelease() in
-- packages/core/src/version.ts. Runs once, on the merge that ships it
-- (migrate.yml), in the indexer concurrency group so no import is mid-flight.
--
-- The importer inserts versions with ON CONFLICT DO NOTHING, so a version
-- already stored keeps the flag it was first written with. Before this change
-- prerelease() missed two shapes, and `latest` could resolve to them:
--
--   - strict semver with a dotted tail after a known tag, e.g. nodejs
--     "27.0.0-alpha.0.2.0" (the PEP 440 regex fails on ".2.0", and the semver
--     path only ran on "v"-prefixed versions);
--   - PEP 440 dev-only releases, e.g. "1.0.0.dev1" or "2.1-dev".
--
-- The two patterns are SEMVER_TAGGED_PRERELEASE_RE_SOURCE and
-- PEP440_DEV_ONLY_RE_SOURCE, verbatim (migration.live.test.ts checks that,
-- and that this statement agrees with isPrerelease() on its vectors). The
-- change only ever adds prereleases, so rows already flagged are left alone.
-- No schema change; the snapshot is unchanged.
UPDATE "versions"
SET "prerelease" = true
WHERE NOT "prerelease"
  AND (
    "version" ~ '^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-((?:[aA]|[bB]|[cC]|[rR][cC]|[aA][lL][pP][hH][aA]|[bB][eE][tT][aA]|[pP][rR][eE](?:[vV][iI][eE][wW])?|[dD][eE][vV])[0-9]*(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$'
    OR lower("version") ~ '^v?(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:-[0-9]+|[-_.]?(?:post|rev|r)[-_.]?[0-9]*)?([-_.]?dev[-_.]?[0-9]*)(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?$'
  );
