-- One-off data backfill for the prerelease rules in
-- packages/core/src/version.ts. Runs once, on the merge that ships it
-- (migrate.yml), in the indexer concurrency group so no import is mid-flight.
--
-- The importer inserts versions with ON CONFLICT DO NOTHING, so a stored
-- version keeps the flag it was first written with. These two shapes were
-- stored as releases, and `latest` could resolve to them:
--
--   - strict semver whose prerelease starts with a known tag and has a dotted
--     tail, e.g. nodejs "27.0.0-alpha.0.2.0";
--   - PEP 440 dev releases, e.g. "1.0.0.dev1" or "2.1-dev".
--
-- Only ever sets the flag. migration.live.test.ts checks this statement
-- against isPrerelease(). No schema change; the snapshot is unchanged.
UPDATE "versions"
SET "prerelease" = true
WHERE NOT "prerelease"
  AND (
    "version" ~ '^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-((?:[aA]|[bB]|[cC]|[rR][cC]|[aA][lL][pP][hH][aA]|[bB][eE][tT][aA]|[pP][rR][eE](?:[vV][iI][eE][wW])?|[dD][eE][vV])[0-9]*(?:\.(?:0|[1-9][0-9]*|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*))*)(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$'
    OR lower("version") ~ '^[\t\n\f\r ]*v?(?:[0-9]+!)?[0-9]+(?:\.[0-9]+)*(?:-[0-9]+|[-_.]?(?:post|rev|r)[-_.]?[0-9]*)?([-_.]?dev[-_.]?[0-9]*)(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?[\t\n\f\r ]*$'
  );
