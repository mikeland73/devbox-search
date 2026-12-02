/**
 * Drizzle schema for the incremental-forever nixpkgs index.
 *
 * Design notes (see the migration plan §1):
 *
 *   - The store is never rebuilt. Every import appends a commit and merges
 *     only what changed, so all history lives in `variant_ranges`.
 *   - The old sqlite `pkg` table had grain name × version × system × attr_path
 *     with a fat `latest_json` blob (~1.1 kB/row × 3.8M rows). Here the
 *     ~900 B of per-row duplicated metadata is deduplicated into content-
 *     addressed `meta` rows, which is the bulk of the size win (5.6 GB → ~3-4.5 GB).
 *   - `versions.sort_key` is the self-contained byte-comparable key from
 *     @devbox-search/core, so `latest` is max(sort_key) with no re-sort step
 *     in the import pipeline (the old dense-int version_sort only existed
 *     because the Go comparator wasn't transitive).
 *   - Text search uses pg_trgm GIN indexes over a small `search_terms` table
 *     (~300-400k rows) instead of FTS5.
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * Postgres bytea mapped to Uint8Array. Drizzle has no built-in bytea type;
 * node-postgres already returns Buffer for bytea, and accepts Buffer on the
 * way in.
 */
export const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
  // Buffer.from(arrayBuffer, byteOffset, length) deliberately *views* the same
  // memory rather than copying (unlike Buffer.from(typedArray)), and honours
  // the offset so subarray views serialize correctly. Callers must hand over a
  // buffer they don't mutate afterwards; sortKey()/contentHash() from
  // @devbox-search/core allocate fresh arrays, so that holds today. Do not
  // "simplify" this to Buffer.from(value) — that silently adds a copy per row
  // on a multi-million-row import.
  toDriver(value: Uint8Array): Buffer {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  },
  fromDriver(value: Buffer): Uint8Array {
    return Uint8Array.from(value);
  },
});

/**
 * The linear nixpkgs-unstable commit timeline. `seq` is a dense integer so
 * that presence intervals in variant_ranges are cheap int comparisons.
 * Seeded rows get seq 1..N ordered by committed_at.
 */
export const commits = pgTable(
  "commits",
  {
    seq: integer("seq").primaryKey(),
    hash: char("hash", { length: 40 }).notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true }).notNull(),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("commits_hash_key").on(t.hash),
    index("commits_committed_at_idx").on(t.committedAt),
  ],
);

/**
 * Which (commit, system) evaluations were actually imported. This scopes
 * range-close logic per system and distinguishes "the package is absent from
 * this commit" from "we never evaluated this system at this commit" — which
 * matters because CI imports systems independently and may backfill later.
 *
 * nix_version is the `nix --version` that produced the eval archive, carried
 * over from the archive's R2 object metadata. The eval output shape is a
 * nix-env behaviour (which packages are listed, how stubs appear), so when
 * import counts shift this is the first thing to compare. Null for seeded
 * rows and archives written before the metadata existed.
 */
export const commitSystems = pgTable(
  "commit_systems",
  {
    commitSeq: integer("commit_seq")
      .notNull()
      .references(() => commits.seq, { onDelete: "cascade" }),
    system: text("system").notNull(),
    importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
    nixVersion: text("nix_version"),
  },
  (t) => [primaryKey({ columns: [t.commitSeq, t.system] })],
);

/**
 * Canonical Devbox package names (devpkg.canonicalName of an attribute path).
 * Names are stored NFD-normalized. Name matching is case-insensitive in the
 * API (the old sqlite column was COLLATE NOCASE), which the lower(name) index
 * serves; attr_path matching stays case-sensitive.
 *
 * Uniqueness is intentionally exact-case, not on lower(name): nixpkgs attribute
 * paths are case-sensitive and do contain case-variant siblings, so a
 * case-insensitive constraint would collapse two genuinely distinct packages
 * (and fail the import when it did). The consequence is that a case-insensitive
 * lookup can match more than one row; resolution is a query-layer rule (prefer
 * the exact-case match, else the lowest id), not a storage-layer one.
 */
export const packages = pgTable(
  "packages",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    name: text("name").notNull(),
  },
  (t) => [
    uniqueIndex("packages_name_key").on(t.name),
    index("packages_name_lower_idx").on(sql`lower(${t.name})`),
  ],
);

/**
 * One row per package × version string.
 *
 * `sortKey` is the byte-comparable key from @devbox-search/core; ordering by
 * it reproduces compareVersions() exactly. `prerelease` is core's
 * isPrerelease() and drives the `latest` prerelease fallback. Rows keep the
 * flag they were first inserted with, so a change to prerelease() ships with
 * a backfill migration.
 *
 * semverMajor/Minor/Patch/Pre are NULL for versions that aren't strict semver
 * (e.g. "2024-01-05", "1.1.1w"); they exist to support npm-style range
 * constraints (sanctioned change #1). Unparseable versions fall back to
 * prefix-with-boundary matching.
 *
 * They are bigint, not integer: nixpkgs has ~100 strict-semver versions with a
 * date-stamped component ("3.1.20220119140128") that overflows int4. The
 * longest in the data is 14 digits, and parseSemver already rejects anything
 * past Number.MAX_SAFE_INTEGER, so int8 can never overflow.
 */
export const versions = pgTable(
  "versions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    packageId: integer("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    sortKey: bytea("sort_key").notNull(),
    prerelease: boolean("prerelease").notNull().default(false),
    semverMajor: bigint("semver_major", { mode: "number" }),
    semverMinor: bigint("semver_minor", { mode: "number" }),
    semverPatch: bigint("semver_patch", { mode: "number" }),
    semverPre: text("semver_pre"),
  },
  (t) => [
    uniqueIndex("versions_package_version_key").on(t.packageId, t.version),
    // Serves `latest` (max sort_key, optionally excluding prereleases) and
    // the ordered version listings used by /v1/pkg and /v2/pkg.
    index("versions_latest_idx").on(t.packageId, t.prerelease, t.sortKey.desc()),
    // Serves npm-range constraint predicates.
    index("versions_semver_idx").on(t.packageId, t.semverMajor, t.semverMinor, t.semverPatch),
  ],
);

/**
 * Content-addressed dedup of the descriptive metadata that repeats across
 * every version × system × attr_path row (~900 B/row in the old schema).
 * `hash` is sha256 of the canonical JSON of exactly these fields (see
 * core's metaHash), so inserts are pure "insert if the hash is missing".
 */
export const meta = pgTable("meta", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  hash: char("hash", { length: 64 }).notNull().unique(),
  summary: text("summary").notNull().default(""),
  description: text("description").notNull().default(""),
  homepage: text("homepage").notNull().default(""),
  license: text("license").notNull().default(""),
  platforms: jsonb("platforms").$type<string[]>().notNull().default([]),
});

/**
 * The current content of one version × system × attr_path.
 *
 * `commitSeq` is the commit of the last *content* change, which is what the
 * API reports as commit_hash / last_updated — matching the old service, where
 * a package's revision only advanced when its content actually changed.
 *
 * `contentHash` (core's contentHash) makes import diffing a single anti-join:
 * rows whose hash is unchanged need no write at all.
 */
export const variants = pgTable(
  "variants",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    versionId: integer("version_id")
      .notNull()
      .references(() => versions.id, { onDelete: "cascade" }),
    system: text("system").notNull(),
    attrPath: text("attr_path").notNull(),
    metaId: integer("meta_id")
      .notNull()
      .references(() => meta.id),
    commitSeq: integer("commit_seq")
      .notNull()
      .references(() => commits.seq),
    // Never empty: a variant with no store path is a nix-env stub (see
    // decodeEvalJson), not a package. The first live import wrote ~75k of
    // them per commit before the decoder skipped stubs; this makes the
    // database refuse them no matter which producer or decoder let one by.
    storeHash: text("store_hash").notNull(),
    storeName: text("store_name").notNull().default(""),
    metaName: text("meta_name").notNull().default(""),
    metaVersion: jsonb("meta_version").$type<string[]>().notNull().default([]),
    program: text("program").notNull().default(""),
    broken: boolean("broken").notNull().default(false),
    insecure: boolean("insecure").notNull().default(false),
    outputs: jsonb("outputs")
      .$type<Array<{ name: string; path: string; default: boolean }>>()
      .notNull()
      .default([]),
    contentHash: char("content_hash", { length: 64 }).notNull(),
    /**
     * Whether Hydra failed to build this variant's store path, which is not
     * something an eval can see: nixpkgs only knows `meta.broken`. Set by
     * `cli.js check-builds` (indexer buildCheck.ts) only on positive
     * evidence: the path is missing from cache.nixos.org AND Hydra has a
     * finished build of exactly that output path whose status is "failed" or
     * "dependency failed". Anything less certain (an unfree package Hydra
     * never builds, a Hydra error, a build Hydra has not finished) leaves it
     * null, so a lookup problem can only miss a failure, never invent one.
     *
     * Neither column is part of content_hash: they describe a store path,
     * not the eval. The import clears both when it writes a new store path,
     * since the old verdict was about a different derivation.
     */
    buildFailedAt: timestamp("build_failed_at", { withTimezone: true }),
    /**
     * When check-builds last reached a verdict for this store path; null
     * means it has not (never looked, or every lookup so far was
     * inconclusive), so the row is retried on the next run.
     */
    buildCheckedAt: timestamp("build_checked_at", { withTimezone: true }),
  },
  (t) => [
    check("variants_store_hash_nonempty", sql`${t.storeHash} <> ''`),
    uniqueIndex("variants_identity_key").on(t.versionId, t.system, t.attrPath),
    // Attribute-path lookups: the API matches `name = ?1 OR attr_path = ?1`.
    index("variants_attr_path_idx").on(t.attrPath),
    // No standalone version_id index: variants_identity_key leads with
    // version_id, so it already serves version_id equality lookups and the
    // ON DELETE CASCADE from versions.
    //
    // check-builds' work queue: rows with no verdict yet, newest content
    // first. Partial, so it shrinks as rows are checked; every import adds
    // only the variants it changed.
    index("variants_build_unchecked_idx")
      .on(t.commitSeq.desc(), t.id)
      .where(sql`${t.buildCheckedAt} IS NULL`),
    // The few rows marked failed, which check-builds re-checks so that a
    // build Hydra later fixes is unmarked.
    index("variants_build_failed_idx")
      .on(t.buildFailedAt)
      .where(sql`${t.buildFailedAt} IS NOT NULL`),
  ],
);

/**
 * Presence intervals over the commit timeline: variant V existed in every
 * evaluated commit with firstSeq <= seq <= lastSeq (lastSeq NULL = still
 * present as of the newest import).
 *
 * This is what makes "which commit hashes contain version X" and hash-overlap
 * maximization (sanctioned change #2) answerable, at ~1-3 skinny rows per
 * variant. Two int columns beat int4range because the open/extend/close merge
 * SQL is much simpler; ranges convert to multiranges at query time when
 * intersecting across constraints.
 *
 * `seeded` marks rows created by the one-time sqlite seed, which are point
 * ranges (firstSeq = lastSeq) at the row's last content change, because the
 * compact DB carries no history. They say nothing about presence, so the
 * query layer ignores them wherever presence matters (single-hash
 * resolution, `latest`); a system with only seeded ranges keeps its
 * per-system commit, as does every system when fewer than two have live
 * ranges to unify.
 */
export const variantRanges = pgTable(
  "variant_ranges",
  {
    variantId: integer("variant_id")
      .notNull()
      .references(() => variants.id, { onDelete: "cascade" }),
    firstSeq: integer("first_seq")
      .notNull()
      .references(() => commits.seq),
    lastSeq: integer("last_seq").references(() => commits.seq),
    seeded: boolean("seeded").notNull().default(false),
    /**
     * Set when a backfill (indexer backfill.ts) wrote seqs firstSeq through
     * this value; null for everything else. A range a backfill wrote whole
     * has it equal to lastSeq; a forward-import range a backfill extended
     * back has the forward part start at the system's next imported seq
     * after it. Lets a rerun replace an earlier backfill's ranges without
     * touching the forward import's.
     */
    backfillLastSeq: integer("backfill_last_seq"),
  },
  (t) => [
    primaryKey({ columns: [t.variantId, t.firstSeq] }),
    // Range maintenance touches only open ranges each import, so keep a
    // partial index on them.
    index("variant_ranges_open_idx")
      .on(t.variantId)
      .where(sql`${t.lastSeq} IS NULL`),
    index("variant_ranges_span_idx").on(t.firstSeq, t.lastSeq),
  ],
);

/**
 * Distinct (name, attr_path, top_level_attr) triples backing text search,
 * replacing the FTS5 virtual table. `topLevelAttr` is the attr_path when it
 * has no dot, mirroring the old FTS column that was weighted 10x so that
 * "python" ranks python3 above emacs28Packages.python3.
 */
export const searchTerms = pgTable(
  "search_terms",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    packageId: integer("package_id")
      .notNull()
      .references(() => packages.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    attrPath: text("attr_path").notNull(),
    topLevelAttr: text("top_level_attr"),
  },
  (t) => [
    uniqueIndex("search_terms_key").on(t.name, t.attrPath),
    index("search_terms_name_trgm_idx").using("gin", sql`${t.name} gin_trgm_ops`),
    index("search_terms_attr_path_trgm_idx").using("gin", sql`${t.attrPath} gin_trgm_ops`),
    // Both lower() btrees serve the prefix tier of phrase search
    // (`lower(col) LIKE 'go%'`, a range scan under C collation). Without the
    // attr_path one, every phrase query seq-scans the table to find attribute
    // paths starting with the phrase.
    index("search_terms_name_lower_idx").on(sql`lower(${t.name})`),
    index("search_terms_attr_path_lower_idx").on(sql`lower(${t.attrPath})`),
    // The prefix tier of phrase search takes the nearest name-prefix matches
    // by trigram distance (`ORDER BY lower(name) <-> ...`), a KNN scan only
    // GiST can do, separately for top-level and nested attributes. Partial
    // on name = attr_path: the alias rows are ranked from the index below.
    //
    // The predicates are spelled `(name = attr_path) IS TRUE / IS FALSE` so
    // that the planner estimates them from the expression statistics that
    // migration 0005 creates (drizzle doesn't model CREATE STATISTICS). A
    // bare `name = attr_path` compares two columns, which Postgres guesses
    // at 0.5% of rows; it is 99.8%, and the underestimate made the planner
    // drop the KNN scan for phrases with around 10k matches.
    index("search_terms_top_level_name_knn_idx")
      .using("gist", sql`lower(${t.name}) gist_trgm_ops`)
      .where(sql`(${t.name} = ${t.attrPath}) IS TRUE AND ${t.topLevelAttr} IS NOT NULL`),
    index("search_terms_nested_name_knn_idx")
      .using("gist", sql`lower(${t.name}) gist_trgm_ops`)
      .where(sql`(${t.name} = ${t.attrPath}) IS TRUE AND ${t.topLevelAttr} IS NULL`),
    // The few hundred rows whose attr_path is not the package name (nix ->
    // nixVersions.latest, …), which phrase search ranks in full.
    index("search_terms_alias_idx")
      .on(t.packageId)
      .where(sql`(${t.name} = ${t.attrPath}) IS FALSE`),
  ],
);

/**
 * Exact row counts of the serving tables, recounted by every import and by
 * the seed (the only writers), so /status.json reads them instead of
 * running `count(*)`: exact counts of variants and variant_ranges are a
 * second of scanning per request, and they only change when an import runs.
 * See {@link REFRESH_ROW_COUNTS}; the rows are only as fresh as the last
 * import, so a data fix made by hand must run it too.
 */
export const rowCounts = pgTable("row_counts", {
  tableName: text("table_name").primaryKey(),
  rowCount: bigint("row_count", { mode: "number" }).notNull(),
  countedAt: timestamp("counted_at", { withTimezone: true }).notNull().defaultNow(),
});

/** The tables {@link rowCounts} tracks. */
export const COUNTED_TABLES = [
  "packages",
  "versions",
  "variants",
  "variant_ranges",
  "meta",
  "search_terms",
  "commits",
] as const;

export type CountedTable = (typeof COUNTED_TABLES)[number];

/**
 * Recounts every table in {@link COUNTED_TABLES} into row_counts. Runs at
 * the end of the import and seed transactions, so the counts commit with
 * the rows they count; ~1 s against production.
 */
export const REFRESH_ROW_COUNTS = `
  INSERT INTO row_counts (table_name, row_count, counted_at)
  VALUES ${COUNTED_TABLES.map((t) => `('${t}', (SELECT count(*) FROM ${t}), now())`).join(",\n         ")}
  ON CONFLICT (table_name) DO UPDATE
    SET row_count = excluded.row_count, counted_at = excluded.counted_at
`;

export type Commit = typeof commits.$inferSelect;
export type NewCommit = typeof commits.$inferInsert;
export type Package = typeof packages.$inferSelect;
export type Version = typeof versions.$inferSelect;
export type Meta = typeof meta.$inferSelect;
export type Variant = typeof variants.$inferSelect;
export type VariantRange = typeof variantRanges.$inferSelect;
export type SearchTerm = typeof searchTerms.$inferSelect;
