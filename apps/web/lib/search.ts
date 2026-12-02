/**
 * Query layer reproducing the three searcher shapes of the old Go service
 * (internal/nixpkgs/search.go), against the normalized Postgres schema.
 *
 * The old queries ran over one wide `pkg` table whose grain was
 * name x version x system x attr_path. Here the same result rows are
 * assembled by joining packages -> versions -> variants -> meta, but the
 * matching semantics are preserved exactly:
 *
 *   - name matching is case-insensitive, attr_path matching is
 *     case-sensitive, and the two are ORed: `name = ?1 OR attr_path = ?1`;
 *   - every input string is NFD-normalized and trimmed, exactly as at ingest;
 *   - `latest` means the highest non-prerelease version still present in
 *     nixpkgs (see latestOrder), with the handler retrying including
 *     prereleases when that is empty.
 *
 * Sanctioned changes implemented here:
 *   #1 dot-boundary version matching (a partial version is a range, not a raw
 *      string prefix) plus npm-style range constraints in the same parameter;
 *   #3 prefer non-broken versions at `latest`;
 *   #3b prefer versions Hydra did not fail to build, at `latest` and for
 *       ranges (see hasBuildFailure);
 *   #5 LIKE wildcards in user input are escaped.
 */

import { and, asc, desc, eq, isNotNull, lt, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { escapeLike, normalize } from "@devbox-search/core";
import { commits, createServingClient, meta, packages, schema, variants, versions } from "@devbox-search/db";
import { parseConstraint, satisfies, type Constraint } from "./constraint";
import { phraseAliases } from "./phraseAliases";

export interface SearchQuery {
  /** Full-text search over names and attribute paths. */
  phrase?: string;
  /** Exact package name or attribute path. */
  name?: string;
  /** Version, version prefix, npm range, or the literal "latest". */
  version?: string;
  /** Exclude prerelease versions. */
  noPrerelease?: boolean;
  /** Restrict to one Nix system. */
  system?: string;
  /**
   * With a `latest` phrase search, each package's newest releases: this many,
   * or every one with "all".
   */
  releases?: number | "all";
}

/**
 * One result row: a single version x system x attr_path, shaped like the old
 * service's decoded Package so the response builders port line-by-line.
 */
export interface ResultPackage {
  name: string;
  version: string;
  commitHash: string;
  lastUpdated: Date;
  storeHash: string;
  storeName: string;
  storeVersion: string;
  metaName: string;
  metaVersion: string[];
  attrPath: string;
  system: string;
  program: string;
  summary: string;
  description: string;
  homepage: string;
  license: string;
  broken: boolean;
  /** Hydra failed to build this exact store path (variants.build_failed_at). */
  buildFailed: boolean;
  insecure: boolean;
  prerelease: boolean;
  platforms: string[];
  /** `repaired` marks a variant the build checker pinned to an earlier commit. */
  outputs: Array<{ name: string; path: string; default: boolean; repaired?: boolean }>;
  /**
   * Every system this row's version exists on. Distinct from `platforms`,
   * which is what the package *declares* (meta.platforms) rather than what
   * was evaluated. Only the phrase searcher selects it: its DISTINCT ON
   * collapses each package to a single row and would otherwise drop the
   * other systems. Undefined elsewhere, where the caller has all the rows.
   */
  versionSystems?: string[];
  /** Set only when the query asked for `releases`. */
  releases?: Array<{ version: string; systems: string[] }>;
}

/**
 * Any drizzle Postgres database over our schema. The serving client is
 * neon-http; tests substitute an in-process PGlite via {@link useDb}.
 */
export type SearchDb = PgDatabase<PgQueryResultHKT, typeof schema>;

let cached: SearchDb | undefined;

/** The process-wide serving client (neon-http holds no connections). */
export function db(): SearchDb {
  cached ??= createServingClient();
  return cached;
}

/** Test seam: route every query at `override` (undefined restores the default). */
export function useDb(override: SearchDb | undefined): void {
  cached = override;
}

/**
 * Rows of a raw `execute` result. Drivers disagree on the container:
 * neon-http returns an object with `rows`, PGlite (tests) too, and some
 * drivers return the array directly.
 */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows: T[] }).rows;
}

/** Normalizes a query the same way the Go service did before hitting the DB. */
export function normalizeQuery(q: SearchQuery): SearchQuery {
  const out: SearchQuery = {};
  if (q.phrase !== undefined) out.phrase = normalize(q.phrase);
  if (q.name !== undefined) out.name = normalize(q.name);
  if (q.version !== undefined) out.version = normalize(q.version);
  if (q.system !== undefined) out.system = normalize(q.system.toLowerCase());
  if (q.noPrerelease !== undefined) out.noPrerelease = q.noPrerelease;
  if (q.releases !== undefined) out.releases = q.releases;
  return out;
}

/**
 * The `WITH target AS (...)` predicate: match the canonical name
 * case-insensitively, or the attribute path exactly. `term` is a parameter,
 * or an SQL expression when the name comes from a joined row.
 *
 * Written as a semi-join on variant ids rather than
 * `lower(packages.name) = ? OR variants.attr_path = ?`: an OR spanning two
 * tables can't be served by either table's index, so the planner hash-joined
 * every variant (3.8M rows, ~4 s) for each lookup. Each UNION arm is a plain
 * index walk (packages_name_lower_idx -> versions -> variants_identity_key,
 * and variants_attr_path_idx), which brings a lookup to single-digit ms.
 * See docs/query-plans.md.
 */
export function nameOrAttrPath(term: string | SQL): SQL {
  return sql`${variants.id} IN (
    SELECT va.id
    FROM ${packages} p
    JOIN ${versions} ve ON ve.package_id = p.id
    JOIN ${variants} va ON va.version_id = ve.id
    WHERE lower(p.name) = lower(${term})
    UNION
    SELECT va.id FROM ${variants} va WHERE va.attr_path = ${term}
  )`;
}

/**
 * The newest commit seq a variant was seen in, from its live presence ranges:
 * an open range (the variant is in the newest import of its system) counts
 * as newer than any closed one. Seeded ranges are ignored — they are point
 * ranges at the last *content change* of a row, not presence (the compact DB
 * carried no history) — so a variant with only seeded history is older than
 * anything observed since the migration, and every such variant ties.
 */
function lastSeen(variantId: SQL): SQL<number> {
  return sql<number>`(
    SELECT coalesce(max(coalesce(r.last_seq, 2147483647)), 0)
    FROM ${schema.variantRanges} r
    WHERE r.variant_id = ${variantId} AND NOT r.seeded
  )`;
}

/**
 * The ordering that picks `latest`, over variant rows joined to versions.
 *
 * A version string alone cannot say which release is current: nixpkgs
 * versions snapshots as dates (`2017-03-30`), the comparator ranks a date
 * above any numeric release, and so by sort_key alone go-font's `latest` is a
 * 2017 snapshot rather than 2.010 — while packages that went the other way
 * (mod_python 3.5.0 → 2022-10-18) are just as real, so no string rule can
 * separate an old snapshot from a new one (#44).
 *
 * What does separate them is nixpkgs itself: the newest commit each version
 * was present in. So `latest` is, in order,
 *
 *   1. a version with a non-broken variant in scope (sanctioned change #3,
 *      the two-pass lookup the old service did, as one ordering);
 *   1b. a version with no variant in scope that Hydra failed to build
 *      (hasBuildFailure), so `latest` steps back to the newest version
 *      that builds rather than one devbox can't install;
 *   2. the version most recently present — every version still in the newest
 *      import ties here, and a version nixpkgs dropped (or renamed the
 *      attribute of) loses to any that is still there;
 *   3. the highest version, which is the only rule that applies when a
 *      package is served by several attribute paths at once (python312,
 *      python313, …), or when nothing has been seen since the migration
 *      (a package gone before the seed, or a frozen system's history).
 *
 * Presence is judged per variant row, so a system filter narrows it too:
 * "latest on x86_64-linux" is what that system's evals still list.
 */
export function latestOrder(system: string | undefined): SQL[] {
  const scoped = system !== undefined && system !== "" ? sql` AND b.system = ${system}` : sql``;
  return [
    desc(sql`EXISTS (SELECT 1 FROM ${variants} b WHERE b.version_id = ${versions.id} AND NOT b.broken${scoped})`),
    asc(hasBuildFailure(system)),
    desc(lastSeen(sql`${variants.id}`)),
    desc(versions.sortKey),
  ];
}

/**
 * Whether Hydra failed to build any of this version's variants in scope (on
 * `system`, or on any system when none is asked for). check-builds sets
 * build_failed_at only on evidence: the exact store path is missing from the
 * binary cache and Hydra's build of it failed. Such a variant can't be
 * substituted, so devbox would build it from source and hit the same error
 * (#120).
 *
 * Resolution orders by this ascending, ahead of presence and version: a
 * version that built everywhere wins over a newer one that failed anywhere,
 * because devbox picks one version for every system and the failed system
 * would get a build that fails. A failed version is still picked when
 * nothing else matches (an exact pin, or a package with no other version):
 * this is a preference, never a filter. Served by variants_identity_key
 * (version_id leads), a handful of rows per version.
 */
function hasBuildFailure(system: string | undefined): SQL<boolean> {
  const scoped = system !== undefined && system !== "" ? sql` AND f.system = ${system}` : sql``;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${variants} f
    WHERE f.version_id = ${versions.id} AND f.build_failed_at IS NOT NULL${scoped}
  )`;
}

/** The column list every searcher selects, joined into a ResultPackage. */
const resultColumns = {
  name: packages.name,
  version: versions.version,
  // Schema columns, not raw `sql` fragments: only a column goes through
  // drizzle's driver-value mapping, and both neon-http and PGlite hand
  // timestamps back as strings. The renderers call `.toISOString()` on
  // lastUpdated, so a raw fragment here is a 500 on every route.
  commitHash: commits.hash,
  lastUpdated: commits.committedAt,
  storeHash: variants.storeHash,
  storeName: variants.storeName,
  storeVersion: versions.version,
  metaName: variants.metaName,
  metaVersion: variants.metaVersion,
  attrPath: variants.attrPath,
  system: variants.system,
  program: variants.program,
  summary: meta.summary,
  description: meta.description,
  homepage: meta.homepage,
  license: meta.license,
  broken: variants.broken,
  buildFailed: sql<boolean>`(${variants.buildFailedAt} IS NOT NULL)`,
  insecure: variants.insecure,
  prerelease: versions.prerelease,
  platforms: meta.platforms,
  outputs: variants.outputs,
} as const;

/**
 * The systems a version exists on, as one aggregate. Served by
 * variants_identity_key (leading column version_id), so it is an index scan
 * of the handful of rows that version has, not a table touch.
 */
function systemsOf(versionId: SQL): SQL<string[]> {
  return sql<string[]>`(
    SELECT array_agg(DISTINCT s.system ORDER BY s.system)
    FROM ${variants} s
    WHERE s.version_id = ${versionId}
  )`;
}

const versionSystems = systemsOf(sql`${variants.versionId}`);

/**
 * A package's releases, newest first. /v2/pkg and /v2/search's releases must
 * use this one order, so that releases=n is a prefix of /v2/pkg's list (when
 * /v2/pkg's name-or-attr_path lookup finds only that package). version and id
 * break sort_key ties, which also keeps each version's rows together for the
 * renderers' consecutive grouping.
 */
function releaseOrder(v: { sortKey: SQL | AnyColumn; version: SQL | AnyColumn; id: SQL | AnyColumn }): SQL[] {
  return [desc(v.sortKey), asc(v.version), asc(v.id)];
}

/**
 * The base query: variants joined to their version, package, metadata, and
 * the commit of their last content change.
 */
function baseQuery() {
  return db()
    .select(resultColumns)
    .from(variants)
    .innerJoin(versions, eq(versions.id, variants.versionId))
    .innerJoin(packages, eq(packages.id, versions.packageId))
    .innerJoin(meta, eq(meta.id, variants.metaId))
    .innerJoin(commits, eq(commits.seq, variants.commitSeq));
}

/**
 * Search by exact name or attribute path, returning every version.
 * Mirrors sqlNameSearch: ordered newest version first, then system.
 */
export async function searchByName(q: SearchQuery): Promise<ResultPackage[]> {
  const term = q.name!;
  const conditions: SQL[] = [nameOrAttrPath(term)];
  if (q.noPrerelease === true) conditions.push(eq(versions.prerelease, false));
  if (q.system !== undefined && q.system !== "") conditions.push(eq(variants.system, q.system));

  const rows = await baseQuery()
    .where(and(...conditions))
    .orderBy(...releaseOrder(versions), asc(variants.system), asc(variants.attrPath));
  return rows as ResultPackage[];
}

/**
 * Search by name and version, returning the single best-matching version.
 * Mirrors sqlNameVersionSearch / sqlNameLatestSearch, including the "latest"
 * special case and its prerelease fallback (performed by the caller).
 *
 * Sanctioned change #3: at `latest`, prefer a version with a non-broken
 * variant and fall back to broken-only (see latestOrder), mirroring the
 * existing prerelease fallback.
 */
export async function searchByNameVersion(q: SearchQuery): Promise<ResultPackage[]> {
  const term = q.name!;
  const version = q.version!;

  const scope: SQL[] = [nameOrAttrPath(term)];
  if (q.noPrerelease === true) scope.push(eq(versions.prerelease, false));
  if (q.system !== undefined && q.system !== "") scope.push(eq(variants.system, q.system));

  let versionId: number | undefined;
  if (version === "latest") {
    versionId = await pickLatestVersionId(scope, q.system);
  } else {
    versionId = await pickConstrainedVersionId(term, version, scope, q.system);
  }
  if (versionId === undefined) return [];

  const rows = await baseQuery()
    .where(and(eq(versions.id, versionId), ...scope.slice(1)))
    .orderBy(asc(variants.system), asc(variants.attrPath))
    .limit(1000);
  return rows as ResultPackage[];
}

/** The `latest` version id in scope, by latestOrder. One round trip. */
async function pickLatestVersionId(scope: SQL[], system: string | undefined): Promise<number | undefined> {
  const rows = await db()
    .select({ id: versions.id })
    .from(variants)
    .innerJoin(versions, eq(versions.id, variants.versionId))
    .innerJoin(packages, eq(packages.id, versions.packageId))
    .where(and(...scope))
    .orderBy(...latestOrder(system))
    .limit(1);
  return rows[0]?.id;
}

/**
 * The newest version id satisfying a version constraint.
 *
 * Sanctioned change #1: partial versions become dot-boundary ranges
 * (`3.1` matches 3.1.x but not 3.11), and full npm ranges (`^3.11`,
 * `>=1.2 <2`) are accepted in the same parameter. Versions that are not
 * strict semver keep prefix-with-boundary semantics, evaluated in SQL.
 */
async function pickConstrainedVersionId(
  term: string,
  version: string,
  scope: SQL[],
  system: string | undefined,
): Promise<number | undefined> {
  // Among the versions that match, one Hydra built everywhere in scope wins
  // over a newer one it failed to build (hasBuildFailure); the newest
  // matching version is still the answer when every match failed.
  const failed = hasBuildFailure(system);
  const constraint = parseConstraint(version);

  // Non-semver input (dates, "1.1.1w", ...) can't be evaluated with the
  // semver columns; fall back to prefix-with-boundary matching in SQL. The
  // boundary is what makes "3.1" stop matching "3.11".
  if (constraint === null) {
    const escaped = escapeLike(version);
    const rows = await db()
      .select({ id: versions.id })
      .from(variants)
      .innerJoin(versions, eq(versions.id, variants.versionId))
      .innerJoin(packages, eq(packages.id, versions.packageId))
      .where(
        and(
          ...scope,
          or(
            eq(versions.version, version),
            // A dot boundary: "3.1" matches "3.1.4" but not "3.11".
            sql`${versions.version} LIKE ${escaped + ".%"} ESCAPE '\\'`,
            // A dash boundary covers prerelease suffixes: "1.0" matches
            // "1.0-rc1".
            sql`${versions.version} LIKE ${escaped + "-%"} ESCAPE '\\'`,
          ),
        ),
      )
      .orderBy(asc(failed), desc(versions.sortKey))
      .limit(1);
    return rows[0]?.id;
  }

  // Semver-expressible constraint: filter with the indexed columns, then
  // apply the precise range check in the application. semverBounds only
  // narrows by major, so the candidates are read newest first, one page of
  // versions at a time, until a match without a build failure turns up.
  //
  // Newest first, not failed-first: putting healthy rows first could let
  // older non-matching versions fill a page and hide a failed version that is
  // the only match. The preference is applied below, among the versions that
  // satisfy the range. Paging (rather than one capped read) keeps a run of
  // newer failed matches from hiding an older healthy one; the common case
  // still ends on the first page.
  let firstFailed: number | undefined;
  let after: { sortKey: Uint8Array; id: number } | undefined;
  for (;;) {
    const page = await db()
      .selectDistinct({
        id: versions.id,
        major: versions.semverMajor,
        minor: versions.semverMinor,
        patch: versions.semverPatch,
        pre: versions.semverPre,
        sortKey: versions.sortKey,
        failed,
      })
      .from(variants)
      .innerJoin(versions, eq(versions.id, variants.versionId))
      .innerJoin(packages, eq(packages.id, versions.packageId))
      .where(
        and(
          ...scope,
          isNotNull(versions.semverMajor),
          semverBounds(constraint),
          after === undefined
            ? undefined
            : or(
                lt(versions.sortKey, after.sortKey),
                and(eq(versions.sortKey, after.sortKey), lt(versions.id, after.id)),
              ),
        ),
      )
      .orderBy(desc(versions.sortKey), desc(versions.id))
      .limit(CANDIDATE_PAGE);

    for (const c of page) {
      if (
        satisfies(constraint, {
          major: c.major!,
          minor: c.minor ?? 0,
          patch: c.patch ?? 0,
          prerelease: c.pre ?? "",
        })
      ) {
        if (!c.failed) return c.id;
        firstFailed ??= c.id;
      }
    }
    if (page.length < CANDIDATE_PAGE) break;
    const last = page[page.length - 1]!;
    after = { sortKey: last.sortKey, id: last.id };
  }
  if (firstFailed !== undefined) return firstFailed;

  // A constraint like "3" should still resolve for packages whose versions
  // aren't strict semver (e.g. "3.1.1w"), so fall back to prefix matching.
  return pickConstrainedVersionIdFallback(term, version, scope, failed);
}

/** Versions read per page when scanning range candidates. */
const CANDIDATE_PAGE = 1000;

async function pickConstrainedVersionIdFallback(
  _term: string,
  version: string,
  scope: SQL[],
  failed: SQL<boolean>,
): Promise<number | undefined> {
  const escaped = escapeLike(version);
  const rows = await db()
    .select({ id: versions.id })
    .from(variants)
    .innerJoin(versions, eq(versions.id, variants.versionId))
    .innerJoin(packages, eq(packages.id, versions.packageId))
    .where(
      and(
        ...scope,
        or(
          eq(versions.version, version),
          sql`${versions.version} LIKE ${escaped + ".%"} ESCAPE '\\'`,
          sql`${versions.version} LIKE ${escaped + "-%"} ESCAPE '\\'`,
        ),
      ),
    )
    .orderBy(asc(failed), desc(versions.sortKey))
    .limit(1);
  return rows[0]?.id;
}

/** Coarse indexable bounds for a constraint, refined in the application. */
function semverBounds(constraint: Constraint): SQL {
  const clauses: SQL[] = [];
  if (constraint.min !== null) {
    clauses.push(sql`${versions.semverMajor} >= ${constraint.min.major}`);
  }
  if (constraint.max !== null) {
    clauses.push(sql`${versions.semverMajor} <= ${constraint.max.major}`);
  }
  return clauses.length === 0 ? sql`true` : and(...clauses)!;
}

/** Phrase search returns at most this many packages. */
const PHRASE_LIMIT = 50;

/**
 * How many names a phrase must be a prefix of before phrase search ranks
 * its nearest matches by trigram distance rather than scoring them all.
 */
const KNN_MIN_PREFIX_ROWS = 10_000;

let knnMinPrefixRows = KNN_MIN_PREFIX_ROWS;

/**
 * Test seam: move the KNN threshold (undefined restores the default), so a
 * small fixture can drive both ways of ranking a broad phrase.
 */
export function useKnnMinPrefixRows(n: number | undefined): void {
  knnMinPrefixRows = n ?? KNN_MIN_PREFIX_ROWS;
}

/**
 * A phrase hit's newest releases, for /v2/search's `releases`. A select-list
 * subquery, like versionSystems, so it runs once per result after the
 * DISTINCT ON instead of riding through its sort. The variant check sits
 * before the LIMIT because searchByName only sees versions that have variants.
 */
function newestReleases(count: number | "all"): SQL<ResultPackage["releases"]> {
  const r = { sortKey: sql`r.sort_key`, version: sql`r.version`, id: sql`r.id` };
  return sql<ResultPackage["releases"]>`(
    SELECT coalesce(json_agg(json_build_object(
      'version', r.version,
      'systems', ${systemsOf(sql`r.id`)}
    ) ORDER BY ${sql.join(releaseOrder(r), sql`, `)}), '[]')
    FROM (
      SELECT ${versions.id} AS id, ${versions.version} AS version, ${versions.sortKey} AS sort_key
      FROM ${versions}
      WHERE ${versions.packageId} = hits.package_id
        AND EXISTS (SELECT 1 FROM ${variants} va WHERE va.version_id = ${versions.id})
      ORDER BY ${sql.join(releaseOrder(versions), sql`, `)}
      LIMIT ${count === "all" ? null : count}
    ) AS r
  )`;
}

/**
 * Full-text search over names and attribute paths.
 *
 * Replaces FTS5 bm25 (with its 10x top-level-attr weighting) with tiered
 * pg_trgm scoring: exact match, then prefix match, then trigram similarity,
 * with top-level attributes ranked above nested ones. A phrase that is a
 * common word for a package (see phraseAliases) ranks that package above
 * everything. Ranking drift versus the old service is accepted — the CLI
 * critical path is resolve, not search.
 */
export async function searchByPhrase(q: SearchQuery): Promise<ResultPackage[]> {
  const phrase = q.phrase!;
  const latestOnly = q.version === "latest";
  const prefix = sql`lower(${escapeLike(phrase)}) || '%'`;

  // The packages the phrase is a common word for ("node" -> nodejs), by name
  // or attribute path. They outscore anything else (at most 1000 + 100 + 25,
  // an exact top-level match), even as a nested attribute with no trigram in
  // common with the phrase ("k8s" -> kubectl), and are candidates of the
  // prefix tier whatever their spelling, since "golang" is neither a prefix
  // of nor similar to "go". A phrase without aliases (nearly every one) runs
  // the same SQL as if this did not exist.
  const aliases = phraseAliases(phrase);
  const aliasList = sql.join(aliases.map((a) => sql`lower(${a})`), sql`, `);
  const aliasRank = aliases.length > 0
    ? sql`WHEN lower(search_terms.name) IN (${aliasList}) OR lower(search_terms.attr_path) IN (${aliasList}) THEN 2000`
    : sql``;

  // The tiered score, selected as `rank` and ordered by that alias so the
  // ordering cannot drift from what is selected (ordering by a positional
  // ordinal once pointed at `name` instead).
  //
  // similarity() is the expensive part of this query (it re-trigrams both
  // strings on every call), and name = attr_path for all but a few hundred
  // rows, so call it once when the two are the same string.
  const rank = sql<number>`
    max(
      CASE
        ${aliasRank}
        WHEN lower(search_terms.name) = lower(${phrase}) THEN 1000
        WHEN lower(search_terms.attr_path) = lower(${phrase}) THEN 900
        WHEN lower(search_terms.name) LIKE ${prefix} ESCAPE '\\' THEN 800
        WHEN lower(search_terms.attr_path) LIKE ${prefix} ESCAPE '\\' THEN 700
        ELSE 0
      END
      + 100 * CASE
          WHEN search_terms.name = search_terms.attr_path THEN similarity(search_terms.name, ${phrase})
          ELSE greatest(
            similarity(search_terms.name, ${phrase}),
            similarity(search_terms.attr_path, ${phrase})
          )
        END
      -- Top-level attributes outrank nested ones, mirroring the old
      -- 10x FTS column weight ("python" -> python3, not
      -- emacs28Packages.python3).
      + CASE WHEN search_terms.top_level_attr IS NOT NULL THEN 25 ELSE 0 END
    )`;

  // Two candidate tiers, and the second is skipped when the first is full.
  //
  // Every exact/prefix match scores at least 700; every similarity-only
  // match at most 125. So once the prefix tier alone yields PHRASE_LIMIT
  // packages, no similarity-only row can make the cut, and the `%` scan can
  // be skipped: `(SELECT count(*) FROM prefix) < N` is a pseudo-constant
  // that the planner turns into a One-Time Filter over the fuzzy arm.
  //
  // This matters because `%` is expensive to evaluate, not to index. The
  // GIN trigram index is lossy, so every candidate is rechecked with
  // similarity(), and a broad prefix like "python" has 70k candidates
  // (every pythonXYPackages.* attribute) — 1.1 s of CPU when the two tiers
  // were one OR'd WHERE clause. See docs/query-plans.md.
  const prefixMatch = sql`(
    lower(search_terms.name) LIKE ${prefix} ESCAPE '\\'
    OR lower(search_terms.attr_path) LIKE ${prefix} ESCAPE '\\'
  )`;

  // A broad phrase ranks candidates, not every prefix match.
  //
  // Scoring every prefix match was the cost of a broad phrase: "python" is a
  // prefix of 70k rows, and similarity() over all of them was ~0.4 s of the
  // query. But within one class of rows the rank is a constant plus
  // 100 * similarity, so the best PHRASE_LIMIT of a class are its nearest
  // PHRASE_LIMIT by trigram distance, which a GiST index returns in order
  // (`<->`, a KNN scan) without scoring the rest. The candidates are:
  //
  //   - exact matches of either column (a handful of rows);
  //   - every alias row, name <> attr_path (under 600 in the whole table,
  //     and the only rows where the rank's greatest() of two similarities
  //     can exceed the name's, or where only the attr_path is a prefix);
  //   - for the rest (name = attr_path), the PHRASE_LIMIT nearest
  //     name-prefix matches among top-level attributes, and the same among
  //     nested ones, since the top-level bonus is outside the distance.
  //
  // That ranks exactly as scoring every row would. A row left out has
  // PHRASE_LIMIT rows of its own class ahead of it by (distance, name),
  // i.e. by (rank, name); a package has at most one name = attr_path row,
  // so they are PHRASE_LIMIT other packages that all outrank it. And when a
  // class has fewer rows than that, all of them are candidates, so the
  // fuzzy tier's "is the prefix tier full" test is unchanged. The arms are
  // UNION ALL: a row in two of them scores the same twice, and the tier
  // keeps the max per package anyway.
  //
  // The KNN indexes are on lower(name), so that the prefix LIKE is an index
  // condition of the same scan; similarity() folds case itself, so the
  // distance order is the same as on name. Even so, a class smaller than
  // PHRASE_LIMIT never fills the LIMIT, and the scan visits every row with
  // a *word* starting with the phrase ("go" -> python3Packages.google-auth):
  // ~12 ms, where scoring the 450 names starting with "go" takes 1.5. So
  // the KNN arms only run for a phrase that is a prefix of at least
  // KNN_MIN_PREFIX_ROWS names (counted with a LIMIT, an index-only scan),
  // and a narrower one scores every prefix match as before. Measured on
  // production data the two cross over between 7k and 12k rows. The outcome is the
  // same either way; only the time differs.
  //
  // A phrase with no letters or digits ("-") has no trigrams: every row is
  // at the same distance, and a KNN scan would walk the whole index to
  // order them by name. Those phrases always score every prefix match.
  //
  // The planner only takes the KNN scan when it expects more than
  // PHRASE_LIMIT matches; otherwise it sorts them all by distance, which is
  // no faster than scoring them. So the class filters are spelled
  // `(name = attr_path) IS TRUE / IS FALSE`, the form that its expression
  // statistics (migration 0005) estimate. A bare `name = attr_path` is
  // guessed at 0.5% of rows rather than 99.8%, which put phrases with ~10k
  // matches (python313Packages.) on the sorting side. The indexes'
  // predicates are spelled the same way, so these arms match them.
  const candidateColumns = sql`search_terms.package_id, search_terms.name, search_terms.attr_path, search_terms.top_level_attr`;
  // One arm per column, so each is a walk of that column's lower() index.
  // Only the KNN branch below takes them: every alias has a letter or digit.
  const aliasRows = aliases.length > 0
    ? sql`
        UNION ALL
        SELECT ${candidateColumns} FROM search_terms WHERE lower(search_terms.name) IN (${aliasList})
        UNION ALL
        SELECT ${candidateColumns} FROM search_terms WHERE lower(search_terms.attr_path) IN (${aliasList})`
    : sql``;
  const broad = sql`(SELECT broad FROM breadth)`;
  const nearestPrefixMatches = (topLevel: SQL) => sql`(
    SELECT ${candidateColumns}
    FROM search_terms
    WHERE ${broad} AND (search_terms.name = search_terms.attr_path) IS TRUE AND ${topLevel}
      AND lower(search_terms.name) LIKE ${prefix} ESCAPE '\\'
    ORDER BY lower(search_terms.name) <-> lower(${phrase}), search_terms.name
    LIMIT ${PHRASE_LIMIT})`;
  const knn = /[\p{L}\p{N}]/u.test(phrase);
  const breadth = sql`breadth AS (
    SELECT count(*) >= ${knnMinPrefixRows} AS broad
    FROM (
      SELECT 1 FROM search_terms
      WHERE lower(search_terms.name) LIKE ${prefix} ESCAPE '\\'
      LIMIT ${knnMinPrefixRows}
    ) AS probe
  ),`;
  const prefixRows = knn
    ? sql`(
        SELECT ${candidateColumns}
        FROM search_terms
        WHERE NOT ${broad} AND ${prefixMatch}
        UNION ALL
        SELECT ${candidateColumns}
        FROM search_terms
        WHERE ${broad} AND (lower(search_terms.name) = lower(${phrase}) OR lower(search_terms.attr_path) = lower(${phrase}))
        UNION ALL
        SELECT ${candidateColumns}
        FROM search_terms
        WHERE ${broad} AND (search_terms.name = search_terms.attr_path) IS FALSE AND ${prefixMatch}
        UNION ALL ${nearestPrefixMatches(sql`search_terms.top_level_attr IS NOT NULL`)}
        UNION ALL ${nearestPrefixMatches(sql`search_terms.top_level_attr IS NULL`)}
        ${aliasRows}
      ) AS search_terms`
    : sql`search_terms WHERE ${prefixMatch}`;
  const tier = (rows: SQL) => sql`
    SELECT search_terms.package_id, search_terms.name, ${rank} AS rank
    FROM ${rows}
    GROUP BY search_terms.package_id, search_terms.name
    ORDER BY rank DESC, search_terms.name
    LIMIT ${PHRASE_LIMIT}`;
  const result = await db().execute(sql`
    WITH ${knn ? breadth : sql``}
    prefix AS (${tier(prefixRows)}),
    fuzzy AS (${tier(sql`search_terms WHERE
      (SELECT count(*) FROM prefix) < ${PHRASE_LIMIT}
      AND (search_terms.name % ${phrase} OR search_terms.attr_path % ${phrase})
      AND NOT ${prefixMatch}`)})
    -- The tiers are grouped separately, and a package with several attribute
    -- paths can have one in each (name not a prefix match; one attr_path a
    -- prefix match, another only similar). Group once more so a package is
    -- one hit, as the old single GROUP BY guaranteed; name is constant per
    -- package. At most 2 x PHRASE_LIMIT rows reach this point.
    SELECT package_id
    FROM (
      SELECT package_id, max(rank) AS rank, min(name) AS name
      FROM (SELECT * FROM prefix UNION ALL SELECT * FROM fuzzy) AS tiers
      GROUP BY package_id
    ) AS ranked
    -- Best score first; ties by name, as the old "ORDER BY rank, pkg.name".
    ORDER BY rank DESC, name
    LIMIT ${PHRASE_LIMIT}`);
  const ranked = rowsOf<{ package_id: number }>(result);

  if (ranked.length === 0) return [];

  // One query for every hit rather than two or three per hit: under
  // neon-http each query is an HTTPS round trip, and 50 hits x 3 queries was
  // most of /v2/search's latency. `hits` carries the rank order so rows come
  // back in it; within a package the ordering matches the old service.
  //
  // The DISTINCT ON reproduces the old queries' grouping: sqlPrefixLatestSearch
  // `GROUP BY pkg.name` (one row per package, at its newest version) and
  // sqlPrefixSearch `GROUP BY pkg.name, pkg.version` (one row per version).
  // A search result is a package, not a package x system, and the caps count
  // accordingly. Rows are ordered by system then attr_path within a version,
  // so the surviving row is the lowest system — the row sqlite's bare-column
  // grouping surfaced in the live service.
  const hits = sql`unnest(string_to_array(${ranked.map((h) => h.package_id).join(",")}, ',')::int[])
    WITH ORDINALITY AS hits(package_id, ord)`;

  if (latestOnly) {
    // Per package, the version resolve() picks at `latest`: the same ordering
    // (latestOrder) over the package's variants, with prereleases only when
    // the package has nothing else.
    const rows = await db()
      .selectDistinctOn([sql`hits.ord`], {
        ...resultColumns,
        versionSystems,
        ...(q.releases === undefined ? {} : { releases: newestReleases(q.releases) }),
      })
      .from(hits)
      .innerJoin(
        sql`LATERAL (
          SELECT ${versions.id} AS version_id
          FROM ${variants}
          JOIN ${versions} ON ${versions.id} = ${variants.versionId}
          WHERE ${versions.packageId} = hits.package_id
          ORDER BY ${versions.prerelease}, ${sql.join(latestOrder(undefined), sql`, `)}
          LIMIT 1
        ) AS latest`,
        sql`true`,
      )
      .innerJoin(variants, sql`${variants.versionId} = latest.version_id`)
      .innerJoin(versions, eq(versions.id, variants.versionId))
      .innerJoin(packages, eq(packages.id, versions.packageId))
      .innerJoin(meta, eq(meta.id, variants.metaId))
      .innerJoin(commits, eq(commits.seq, variants.commitSeq))
      .orderBy(sql`hits.ord`, asc(variants.system), asc(variants.attrPath))
      .limit(PHRASE_LIMIT);
    return rows as ResultPackage[];
  }

  const rows = await db()
    .selectDistinctOn([sql`hits.ord`, versions.sortKey, versions.version], resultColumns)
    .from(hits)
    .innerJoin(versions, sql`${versions.packageId} = hits.package_id`)
    .innerJoin(variants, eq(variants.versionId, versions.id))
    .innerJoin(packages, eq(packages.id, versions.packageId))
    .innerJoin(meta, eq(meta.id, variants.metaId))
    .innerJoin(commits, eq(commits.seq, variants.commitSeq))
    .orderBy(
      sql`hits.ord`,
      desc(versions.sortKey),
      asc(versions.version),
      asc(variants.system),
      asc(variants.attrPath),
    )
    .limit(1000);
  return rows as ResultPackage[];
}

/** Dispatch mirroring Searcher.search's switch. */
export async function search(query: SearchQuery): Promise<ResultPackage[]> {
  const q = normalizeQuery(query);
  const hasName = q.name !== undefined && q.name !== "";
  const hasPhrase = q.phrase !== undefined && q.phrase !== "";
  const hasVersion = q.version !== undefined && q.version !== "";

  if (!hasName && hasPhrase) return searchByPhrase(q);
  if (hasName && !hasVersion) return searchByName(q);
  if (hasName && hasVersion) return searchByNameVersion(q);
  throw new Error(`unsupported search query: ${JSON.stringify(query)}`);
}

/**
 * Resolve semantics shared by /v1/resolve and /v2/resolve: search
 * for the requested version, and if `latest` produced nothing, retry
 * including prereleases.
 */
export async function resolve(query: SearchQuery): Promise<ResultPackage[]> {
  const noPrerelease = query.version === "latest";
  const first = await search({ ...query, noPrerelease });
  if (first.length > 0 || !noPrerelease) return first;
  return search({ ...query, noPrerelease: false });
}
