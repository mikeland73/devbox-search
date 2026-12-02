/**
 * End-to-end import tests against an in-process Postgres (PGlite).
 *
 * The import SQL is the riskiest code in the migration: it is set-based,
 * stateful across days, and a mistake in the range logic silently corrupts
 * history rather than failing loudly. These tests drive the real SQL through
 * a multi-day scenario.
 *
 * Every statement here comes from importSql.ts — the same strings import.ts
 * executes — so the merge logic can't drift away from what's tested. PGlite
 * has no wire protocol, so the only substitution is staging: COPY becomes
 * per-row INSERT into the identical temp tables. copy.test.ts covers the COPY
 * encoding itself.
 */

import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { migrationStatements, REFRESH_ROW_COUNTS } from "@devbox-search/db";
import { evalRows } from "./import.js";
import { applyBackfill, assertEvalsComplete, planBackfill, type BackfillDb, type BackfillEval } from "./backfill.js";
import { packageKey, toVersionRow } from "./seedTransform.js";
import * as SQL from "./importSql.js";
import { BuildChecker, HttpService, LOCK_TRY, runBuildCheck, WRITE_VERDICTS, type BuildCheckDb } from "./buildCheck.js";

let db: PGlite;

beforeEach(async () => {
  db = await PGlite.create({ extensions: { pg_trgm } });
  for (const statement of migrationStatements()) await db.exec(statement);
}, 120_000);

afterEach(async () => {
  await db?.close();
});

/** A minimal nix-env eval fixture: attrPath -> version. */
function evalJson(
  entries: Record<string, { version: string; broken?: boolean; summary?: string; storeHash?: string }>,
) {
  const out: Record<string, unknown> = {};
  for (const [attrPath, spec] of Object.entries(entries)) {
    out[attrPath] = {
      name: `${attrPath}-${spec.version}`,
      pname: attrPath,
      version: spec.version,
      system: "x86_64-linux",
      outputName: "out",
      outputs: { out: `/nix/store/${spec.storeHash ?? "a".repeat(32)}-${attrPath}-${spec.version}` },
      meta: {
        description: spec.summary ?? "a package",
        broken: spec.broken ?? false,
        platforms: ["x86_64-linux"],
      },
    };
  }
  return out;
}

/**
 * PGlite's stand-in for copyRows: loads the same temp table with the same
 * columns, one INSERT per row.
 */
async function stage(table: string, columns: string[], values: unknown[][]): Promise<void> {
  const sql =
    `INSERT INTO ${table} (${columns.map((c) => `"${c}"`).join(", ")}) ` +
    `VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`;
  for (const row of values) await db.query(sql, row.map(toParam));
}

/** COPY text format encodes these itself; the driver needs them pre-encoded. */
function toParam(value: unknown): unknown {
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value !== null && typeof value === "object") return JSON.stringify(value); // jsonb
  return value;
}

/**
 * Runs the importer's SQL against PGlite: the statements are importSql.ts
 * verbatim, in importEval's order, with COPY replaced by `stage`. Row
 * derivation is importEval's own evalRows, so its guards run here too.
 */
async function runImport(
  json: unknown,
  commitHash: string,
  committedAt: Date,
  system: string,
  nixVersion: string | null = null,
) {
  const rows = evalRows(json, commitHash, committedAt, system);

  await db.exec("BEGIN");

  const already = await db.query<{ seq: number }>(SQL.EXISTING_IMPORT, [commitHash, system]);
  if (already.rows.length > 0) {
    await db.exec("ROLLBACK");
    return { skipped: true, commitSeq: already.rows[0]!.seq, changed: 0, opened: 0, closed: 0 };
  }

  const head = await db.query<{ seq: number; committed_at: Date }>(SQL.HEAD_COMMIT);
  const known = await db.query<{ seq: number }>(SQL.COMMIT_BY_HASH, [commitHash]);
  let commitSeq: number;
  if (known.rows.length > 0) {
    commitSeq = known.rows[0]!.seq;
  } else {
    const headRow = head.rows[0];
    if (headRow !== undefined && committedAt <= new Date(headRow.committed_at)) {
      await db.exec("ROLLBACK");
      throw new Error("refusing commit not newer than DB head");
    }
    commitSeq = (headRow?.seq ?? 0) + 1;
    await db.query(SQL.INSERT_COMMIT, [commitSeq, commitHash, committedAt.toISOString()]);
  }

  const prev = await db.query<{ seq: number }>(SQL.PREV_SYSTEM_SEQ, [system, commitSeq]);
  const prevSeq = prev.rows[0]?.seq ?? null;

  await db.exec(SQL.STAGE_KEYS_DDL);
  await stage(
    "stage_keys",
    SQL.STAGE_KEYS_COLUMNS,
    rows.map((r) => [r.name, packageKey(r.name), r.version, r.pkg.attrPath, r.metaHash, r.contentHash]),
  );
  await db.exec(SQL.STAGE_KEYS_INDEX);

  await db.exec(SQL.INSERT_PACKAGES);

  const missingVersions = await db.query<{ name_key: string; version: string }>(SQL.MISSING_VERSIONS);
  if (missingVersions.rows.length > 0) {
    await db.exec(SQL.STAGE_VERSIONS_DDL);
    await stage(
      "stage_versions",
      SQL.STAGE_VERSIONS_COLUMNS,
      missingVersions.rows.map((r) => {
        const v = toVersionRow(r.name_key, r.version);
        return [
          r.name_key,
          r.version,
          v.sortKey,
          v.prerelease,
          v.semverMajor,
          v.semverMinor,
          v.semverPatch,
          v.semverPre,
        ];
      }),
    );
    await db.exec(SQL.INSERT_VERSIONS);
  }

  const missingMeta = await db.query<{ meta_hash: string }>(SQL.MISSING_META);
  if (missingMeta.rows.length > 0) {
    const wanted = new Set(missingMeta.rows.map((r) => r.meta_hash));
    const seen = new Set<string>();
    const blobs: unknown[][] = [];
    for (const r of rows) {
      if (!wanted.has(r.metaHash) || seen.has(r.metaHash)) continue;
      seen.add(r.metaHash);
      blobs.push([
        r.metaHash,
        r.pkg.summary,
        r.pkg.description,
        r.pkg.homepage,
        r.pkg.license,
        r.pkg.platforms,
      ]);
    }
    await db.exec(SQL.STAGE_META_DDL);
    await stage("stage_meta", SQL.STAGE_META_COLUMNS, blobs);
    await db.exec(SQL.INSERT_META);
  }

  const changed = await db.query<{ name_key: string; version: string; attr_path: string }>(
    SQL.CHANGED_VARIANTS,
    [system],
  );

  if (changed.rows.length > 0) {
    const wanted = new Set(changed.rows.map((r) => `${r.name_key}\t${r.version}\t${r.attr_path}`));
    await db.exec(SQL.STAGE_VARIANTS_DDL);
    await stage(
      "stage_variants",
      SQL.STAGE_VARIANTS_COLUMNS,
      rows
        .filter((r) => wanted.has(`${packageKey(r.name)}\t${r.version}\t${r.pkg.attrPath}`))
        .map((r) => [
          packageKey(r.name),
          r.version,
          r.pkg.attrPath,
          r.metaHash,
          r.pkg.storeHash,
          r.pkg.storeName,
          r.pkg.metaName,
          r.pkg.metaVersion,
          r.pkg.program,
          r.pkg.broken,
          r.pkg.insecure,
          r.pkg.outputs,
          r.contentHash,
        ]),
    );
    await db.query(SQL.UPSERT_VARIANTS, [system, commitSeq]);
  }

  let closed = 0;
  if (prevSeq !== null) {
    const result = await db.query(SQL.CLOSE_RANGES, [system, prevSeq]);
    closed = result.affectedRows ?? 0;
  }

  const opened = await db.query(SQL.OPEN_RANGES, [system, commitSeq]);

  await db.exec(SQL.INSERT_SEARCH_TERMS);
  await db.query(SQL.INSERT_COMMIT_SYSTEM, [commitSeq, system, nixVersion]);
  await db.exec(REFRESH_ROW_COUNTS);
  await db.exec("COMMIT");

  return {
    skipped: false,
    commitSeq,
    changed: changed.rows.length,
    opened: opened.affectedRows ?? 0,
    closed,
  };
}

const HASH = (n: number) => String(n).padStart(2, "0").repeat(20);
const DAY = (n: number) => new Date(Date.UTC(2026, 0, n));

async function rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(sql, params)).rows;
}

describe("first import", () => {
  test("creates packages, versions, meta, variants and open ranges", async () => {
    const result = await runImport(
      evalJson({ hello: { version: "2.12.1" }, go: { version: "1.22.5" } }),
      HASH(1),
      DAY(1),
      "x86_64-linux",
    );
    expect(result.commitSeq).toBe(1);
    expect(result.changed).toBe(2);
    expect(result.opened).toBe(2);

    expect(await rows(`SELECT name FROM packages ORDER BY name`)).toEqual([
      { name: "go" },
      { name: "hello" },
    ]);
    const ranges = await rows<{ first_seq: number; last_seq: number | null }>(
      `SELECT first_seq, last_seq FROM variant_ranges`,
    );
    expect(ranges).toHaveLength(2);
    expect(ranges.every((r) => r.last_seq === null)).toBe(true);
  });

  test("records the row counts /status.json reports", async () => {
    await runImport(evalJson({ hello: { version: "2.12.1" }, go: { version: "1.22.5" } }), HASH(1), DAY(1), "x86_64-linux");
    await runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(1), DAY(1), "aarch64-linux");

    const counts = await rows<{ table_name: string; row_count: string }>(
      `SELECT table_name, row_count::text FROM row_counts ORDER BY table_name`,
    );
    expect(Object.fromEntries(counts.map((r) => [r.table_name, Number(r.row_count)]))).toEqual({
      commits: 1,
      meta: 1,
      packages: 2,
      search_terms: 2,
      variant_ranges: 3,
      variants: 3,
      versions: 2,
    });
  });
});

describe("second import with no changes", () => {
  test("writes no variants and opens no ranges", async () => {
    const json = evalJson({ hello: { version: "2.12.1" } });
    await runImport(json, HASH(1), DAY(1), "x86_64-linux");
    const second = await runImport(json, HASH(2), DAY(2), "x86_64-linux");

    // This is the property that keeps steady-state cost near zero.
    expect(second.changed).toBe(0);
    expect(second.opened).toBe(0);
    expect(second.closed).toBe(0);

    // The variant still points at the commit of its last CONTENT change.
    const [variant] = await rows<{ commit_seq: number }>(`SELECT commit_seq FROM variants`);
    expect(variant!.commit_seq).toBe(1);

    const [range] = await rows<{ first_seq: number; last_seq: number | null }>(
      `SELECT first_seq, last_seq FROM variant_ranges`,
    );
    expect(range).toEqual({ first_seq: 1, last_seq: null });
  });
});

describe("content change", () => {
  test("updates the variant and advances its commit_seq, without touching ranges", async () => {
    await runImport(evalJson({ hello: { version: "2.12.1", summary: "old" } }), HASH(1), DAY(1), "x86_64-linux");
    const second = await runImport(
      evalJson({ hello: { version: "2.12.1", summary: "new" } }),
      HASH(2),
      DAY(2),
      "x86_64-linux",
    );

    expect(second.changed).toBe(1);
    expect(second.opened).toBe(0); // the range stays open and unbroken

    const [variant] = await rows<{ commit_seq: number }>(`SELECT commit_seq FROM variants`);
    expect(variant!.commit_seq).toBe(2);
    expect(await rows(`SELECT count(*)::int AS n FROM meta`)).toEqual([{ n: 2 }]);
  });
});

describe("range lifecycle", () => {
  test("a disappearing variant closes at the PREVIOUS seq, not the current one", async () => {
    await runImport(
      evalJson({ hello: { version: "2.12.1" }, oldpkg: { version: "1.0.0" } }),
      HASH(1),
      DAY(1),
      "x86_64-linux",
    );
    await runImport(
      evalJson({ hello: { version: "2.12.1" }, oldpkg: { version: "1.0.0" } }),
      HASH(2),
      DAY(2),
      "x86_64-linux",
    );
    const third = await runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(3), DAY(3), "x86_64-linux");

    expect(third.closed).toBe(1);
    const closed = await rows<{ attr_path: string; first_seq: number; last_seq: number | null }>(`
      SELECT va.attr_path, r.first_seq, r.last_seq
      FROM variant_ranges r JOIN variants va ON va.id = r.variant_id
      WHERE r.last_seq IS NOT NULL
    `);
    // Last observed at seq 2, so the interval ends there — not at seq 3,
    // where it was already gone.
    expect(closed).toEqual([{ attr_path: "oldpkg", first_seq: 1, last_seq: 2 }]);
  });

  test("a reappearing variant opens a second interval instead of reviving the first", async () => {
    const withPkg = evalJson({ hello: { version: "2.12.1" }, flaky: { version: "1.0.0" } });
    const withoutPkg = evalJson({ hello: { version: "2.12.1" } });

    await runImport(withPkg, HASH(1), DAY(1), "x86_64-linux");
    await runImport(withoutPkg, HASH(2), DAY(2), "x86_64-linux");
    await runImport(withPkg, HASH(3), DAY(3), "x86_64-linux");

    const ranges = await rows<{ first_seq: number; last_seq: number | null }>(`
      SELECT r.first_seq, r.last_seq FROM variant_ranges r
      JOIN variants va ON va.id = r.variant_id
      WHERE va.attr_path = 'flaky' ORDER BY r.first_seq
    `);
    expect(ranges).toEqual([
      { first_seq: 1, last_seq: 1 },
      { first_seq: 3, last_seq: null },
    ]);
  });

  test("closing is scoped per system: another system's ranges are untouched", async () => {
    const both = evalJson({ hello: { version: "2.12.1" }, only: { version: "1.0.0" } });
    await runImport(both, HASH(1), DAY(1), "x86_64-linux");
    await runImport(both, HASH(1), DAY(1), "aarch64-linux");
    await runImport(both, HASH(2), DAY(2), "x86_64-linux");

    // 'only' vanishes from x86_64-linux at seq 3 but is never re-evaluated
    // for aarch64-linux.
    await runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(3), DAY(3), "x86_64-linux");

    const byLinux = await rows<{ system: string; last_seq: number | null }>(`
      SELECT va.system, r.last_seq FROM variant_ranges r
      JOIN variants va ON va.id = r.variant_id
      WHERE va.attr_path = 'only' ORDER BY va.system
    `);
    expect(byLinux).toEqual([
      { system: "aarch64-linux", last_seq: null }, // untouched
      { system: "x86_64-linux", last_seq: 2 },
    ]);
  });
});

describe("guards", () => {
  test("re-importing the same (commit, system) is a no-op", async () => {
    const json = evalJson({ hello: { version: "2.12.1" } });
    await runImport(json, HASH(1), DAY(1), "x86_64-linux");
    const again = await runImport(json, HASH(1), DAY(1), "x86_64-linux");

    expect(again.skipped).toBe(true);
    expect(await rows(`SELECT count(*)::int AS n FROM variants`)).toEqual([{ n: 1 }]);
    expect(await rows(`SELECT count(*)::int AS n FROM variant_ranges`)).toEqual([{ n: 1 }]);
  });

  test("a second system for the same commit reuses its seq", async () => {
    const json = evalJson({ hello: { version: "2.12.1" } });
    const first = await runImport(json, HASH(1), DAY(1), "x86_64-linux");
    const second = await runImport(json, HASH(1), DAY(1), "aarch64-linux");

    expect(second.commitSeq).toBe(first.commitSeq);
    expect(await rows(`SELECT count(*)::int AS n FROM commits`)).toEqual([{ n: 1 }]);
    expect(await rows(`SELECT count(*)::int AS n FROM commit_systems`)).toEqual([{ n: 2 }]);
  });

  test("records the Nix version that produced each archive, null when unknown", async () => {
    const json = evalJson({ hello: { version: "2.12.1" } });
    await runImport(json, HASH(1), DAY(1), "x86_64-linux", "2.35.2");
    await runImport(json, HASH(1), DAY(1), "aarch64-linux");

    expect(await rows(`SELECT system, nix_version FROM commit_systems ORDER BY system`)).toEqual([
      { system: "aarch64-linux", nix_version: null },
      { system: "x86_64-linux", nix_version: "2.35.2" },
    ]);
  });

  test("a commit older than the head is refused", async () => {
    await runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(2), DAY(5), "x86_64-linux");
    await expect(
      runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(1), DAY(1), "x86_64-linux"),
    ).rejects.toThrow(/not newer than DB head/);
  });

  test("an eval with a store-hash-less row is refused before anything is written", async () => {
    await runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(1), DAY(1), "x86_64-linux");
    const json = evalJson({ hello: { version: "2.12.1" }, phantom: { version: "1.0.0" } }) as Record<
      string,
      { outputs: unknown }
    >;
    json["phantom"]!.outputs = {};

    await expect(runImport(json, HASH(2), DAY(2), "x86_64-linux")).rejects.toThrow(/1 of 2 rows have no store hash/);
    expect(await rows(`SELECT count(*)::int AS n FROM commits`)).toEqual([{ n: 1 }]);
    expect(await rows(`SELECT count(*)::int AS n FROM packages`)).toEqual([{ n: 1 }]);
  });

  test("the database refuses an empty store hash even if the importer guard is bypassed", async () => {
    // Same statements importEval runs, with the guard skipped: a hand-run
    // import or a different producer that leaks a stub must still fail.
    await runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(1), DAY(1), "x86_64-linux");
    await db.exec("BEGIN");
    await db.query(SQL.INSERT_COMMIT, [2, HASH(2), DAY(2).toISOString()]);
    await db.exec(SQL.STAGE_KEYS_DDL);
    await stage("stage_keys", SQL.STAGE_KEYS_COLUMNS, [
      ["phantom", "phantom", "1.0.0", "phantom", "1".repeat(64), "2".repeat(64)],
    ]);
    await db.exec(SQL.INSERT_PACKAGES);
    await db.exec(SQL.STAGE_VERSIONS_DDL);
    const v = toVersionRow("phantom", "1.0.0");
    await stage("stage_versions", SQL.STAGE_VERSIONS_COLUMNS, [
      ["phantom", "1.0.0", v.sortKey, v.prerelease, v.semverMajor, v.semverMinor, v.semverPatch, v.semverPre],
    ]);
    await db.exec(SQL.INSERT_VERSIONS);
    await db.exec(SQL.STAGE_META_DDL);
    await stage("stage_meta", SQL.STAGE_META_COLUMNS, [["1".repeat(64), "", "", "", "", []]]);
    await db.exec(SQL.INSERT_META);
    await db.exec(SQL.STAGE_VARIANTS_DDL);
    await stage("stage_variants", SQL.STAGE_VARIANTS_COLUMNS, [
      ["phantom", "1.0.0", "phantom", "1".repeat(64), "", "phantom", "", [], "", false, false, [], "2".repeat(64)],
    ]);

    await expect(db.query(SQL.UPSERT_VARIANTS, ["x86_64-linux", 2])).rejects.toThrow(/variants_store_hash_nonempty/);
    await db.exec("ROLLBACK");
    expect(await rows(`SELECT count(*)::int AS n FROM variants`)).toEqual([{ n: 1 }]);
  });
});

describe("new version of an existing package", () => {
  test("adds a version and a variant, leaving the old one open", async () => {
    await runImport(evalJson({ hello: { version: "2.12.1" } }), HASH(1), DAY(1), "x86_64-linux");
    await runImport(
      evalJson({ hello: { version: "2.12.2" } }),
      HASH(2),
      DAY(2),
      "x86_64-linux",
    );

    expect(await rows(`SELECT count(*)::int AS n FROM packages`)).toEqual([{ n: 1 }]);
    const versions = await rows<{ version: string }>(`SELECT version FROM versions ORDER BY sort_key`);
    expect(versions.map((v) => v.version)).toEqual(["2.12.1", "2.12.2"]);

    // The old version's range closes because that variant is absent from the
    // new eval; the new one opens.
    const ranges = await rows<{ version: string; first_seq: number; last_seq: number | null }>(`
      SELECT v.version, r.first_seq, r.last_seq
      FROM variant_ranges r
      JOIN variants va ON va.id = r.variant_id
      JOIN versions v ON v.id = va.version_id
      ORDER BY v.version
    `);
    expect(ranges).toEqual([
      { version: "2.12.1", first_seq: 1, last_seq: 1 },
      { version: "2.12.2", first_seq: 2, last_seq: null },
    ]);
  });
});

describe("version staging", () => {
  test("date-stamped semver components wider than int4 stage and land as bigint", async () => {
    // nixpkgs-unstable 8b7dc2ca (2026-08-17) carries a 0.1.20260720092025-style
    // version; the staging table used to be integer and rejected it at COPY.
    await runImport(evalJson({ stamped: { version: "0.1.20260720092025" } }), HASH(1), DAY(1), "x86_64-linux");

    expect(
      await rows(`SELECT semver_major::int AS major, semver_minor::int AS minor, semver_patch::text AS patch FROM versions`),
    ).toEqual([{ major: 0, minor: 1, patch: "20260720092025" }]);
  });
});

describe("INCOMPLETE_COMMITS (discover's backfill query)", () => {
  const SYSTEMS = ["x86_64-linux", "aarch64-linux", "aarch64-darwin"];
  async function seedCommit(seq: number, hash: string, systems: string[]): Promise<void> {
    await db.query(`INSERT INTO commits (seq, hash, committed_at) VALUES ($1, $2, $3)`, [seq, hash, new Date(2026, 0, seq)]);
    for (const s of systems) await db.query(`INSERT INTO commit_systems (commit_seq, system) VALUES ($1, $2)`, [seq, s]);
  }

  test("reports each commit missing any expected system, oldest first, with the missing set", async () => {
    await seedCommit(1, "a".repeat(40), [...SYSTEMS, "i686-linux", "x86_64-darwin"]); // seeded: complete
    await seedCommit(2, "b".repeat(40), ["aarch64-darwin"]); // one system landed
    await seedCommit(3, "c".repeat(40), SYSTEMS); // complete
    await seedCommit(4, "d".repeat(40), ["x86_64-linux", "aarch64-linux"]); // darwin missing
    const { rows } = await db.query<{ hash: string; missing: string[] }>(SQL.INCOMPLETE_COMMITS, [SYSTEMS]);
    expect(rows.map((r) => [r.hash[0], [...r.missing].sort()])).toEqual([
      ["b", ["aarch64-linux", "x86_64-linux"]],
      ["d", ["aarch64-darwin"]],
    ]);
  });

  test("extra systems a commit has beyond the expected list do not count as incomplete", async () => {
    await seedCommit(1, "a".repeat(40), [...SYSTEMS, "i686-linux"]);
    const { rows } = await db.query(SQL.INCOMPLETE_COMMITS, [SYSTEMS]);
    expect(rows).toHaveLength(0);
  });
});

describe("backfill (hidden-only evals of already-imported commits)", () => {
  const SYSTEM = "x86_64-linux";

  /** What `eval.nix --arg hiddenOnly true` emits: no version in the name. */
  function hiddenJson(entries: Record<string, { version: string; store?: string }>) {
    const out: Record<string, unknown> = {};
    for (const [attrPath, spec] of Object.entries(entries)) {
      out[attrPath] = {
        name: attrPath,
        pname: attrPath,
        version: "",
        system: SYSTEM,
        outputName: "out",
        outputs: { out: `/nix/store/${(spec.store ?? "b").repeat(32)}-${attrPath}` },
        meta: { description: "a tool", platforms: [SYSTEM], _devboxSearchVersion: spec.version },
      };
    }
    return out;
  }

  /** Forward imports of seqs 1..n, with `extra` in the evals from `fixedFrom` on. */
  async function forward(n: number, fixedFrom = Infinity, extra: Record<string, { version: string }> = {}) {
    for (let seq = 1; seq <= n; seq++) {
      const entries = { hello: { version: "2.12.1" }, ...(seq >= fixedFrom ? extra : {}) };
      await runImport(evalJson(entries), HASH(seq), DAY(seq), SYSTEM);
    }
  }

  function hiddenEval(seq: number, entries: Record<string, { version: string; store?: string }>): BackfillEval {
    return { system: SYSTEM, seq, rows: evalRows(hiddenJson(entries), HASH(seq), DAY(seq), SYSTEM) };
  }

  const pgliteDb: BackfillDb = {
    query: async <R>(sql: string, params?: unknown[]) => {
      const r = await db.query<R>(sql, params);
      return { rows: r.rows, count: r.affectedRows ?? 0 };
    },
    stage: (table, columns, values) => stage(table, columns, values),
  };

  async function backfill(evals: BackfillEval[]) {
    const imported = await rows<{ seq: number }>(
      `SELECT commit_seq AS seq FROM commit_systems WHERE system = $1 ORDER BY commit_seq`,
      [SYSTEM],
    );
    return applyBackfill(pgliteDb, planBackfill(evals, new Map([[SYSTEM, imported.map((r) => r.seq)]])));
  }

  async function rangesOf(attrPath: string) {
    return rows<{ version: string; first_seq: number; last_seq: number | null; commit_seq: number }>(
      `SELECT v.version, r.first_seq, r.last_seq, va.commit_seq
       FROM variant_ranges r JOIN variants va ON va.id = r.variant_id JOIN versions v ON v.id = va.version_id
       WHERE va.attr_path = $1 ORDER BY r.first_seq`,
      [attrPath],
    );
  }

  test("adds the old versions as closed ranges and extends the forward import's open one", async () => {
    // The fixed eval landed at seq 4; seqs 1-3 were imported without gitwatch.
    await forward(5, 4, { gitwatch: { version: "0.6" } });
    const result = await backfill([
      hiddenEval(1, { gitwatch: { version: "0.4" } }),
      hiddenEval(2, { gitwatch: { version: "0.6" } }),
      hiddenEval(3, { gitwatch: { version: "0.6" } }),
    ]);

    expect(await rangesOf("gitwatch")).toEqual([
      { version: "0.4", first_seq: 1, last_seq: 1, commit_seq: 1 },
      // One interval from seq 2, not [2,3] plus [4,open]. The variant row is
      // the forward import's (commit_seq 4), not replaced by older content.
      { version: "0.6", first_seq: 2, last_seq: null, commit_seq: 4 },
    ]);
    expect(result).toMatchObject({ newVersions: 1, newVariants: 1, rangesExtended: 1, rangesInserted: 1 });
    // hello was never in a hidden-only eval and is untouched.
    expect(await rangesOf("hello")).toEqual([{ version: "2.12.1", first_seq: 1, last_seq: null, commit_seq: 1 }]);
  });

  test("a package gone before the fix gets its package, search term and closed range", async () => {
    await forward(4, 4);
    await backfill([hiddenEval(1, { oldtool: { version: "A1" } }), hiddenEval(2, { oldtool: { version: "A1" } })]);

    expect(await rangesOf("oldtool")).toEqual([{ version: "A1", first_seq: 1, last_seq: 2, commit_seq: 1 }]);
    expect(await rows(`SELECT name, attr_path FROM search_terms WHERE name = 'oldtool'`)).toEqual([
      { name: "oldtool", attr_path: "oldtool" },
    ]);
    const counts = await rows<{ table_name: string; row_count: string }>(
      `SELECT table_name, row_count::text FROM row_counts WHERE table_name = 'variants'`,
    );
    expect(counts).toEqual([{ table_name: "variants", row_count: "2" }]);
  });

  test("an existing row older than the backfill's last observation is replaced", async () => {
    // Like the seed-era rows the old service had for a few of these: last
    // seen at seq 1, in nixpkgs again (rebuilt) at seq 3.
    await forward(1, 1, { tool: { version: "1" } });
    await forward(3);
    await backfill([hiddenEval(3, { tool: { version: "1", store: "e" } })]);
    const [variant] = await rows<{ store_hash: string; commit_seq: number }>(
      `SELECT store_hash, commit_seq FROM variants WHERE attr_path = 'tool'`,
    );
    expect(variant).toEqual({ store_hash: "e".repeat(32), commit_seq: 3 });
    expect((await rangesOf("tool")).map((r) => [r.first_seq, r.last_seq])).toEqual([
      [1, 1],
      [3, 3],
    ]);
  });

  test("a commit without an eval does not break a run; an eval without the package does", async () => {
    await forward(6, 7);
    await backfill([
      hiddenEval(1, { tool: { version: "1" } }),
      // seq 2: no eval at all (failed); seq 3 present again → still one run
      hiddenEval(3, { tool: { version: "1" } }),
      hiddenEval(4, {}), // evaluated, tool absent → the run ended at 3
      hiddenEval(5, { tool: { version: "1" } }),
    ]);
    expect((await rangesOf("tool")).map((r) => [r.first_seq, r.last_seq])).toEqual([
      [1, 3],
      [5, 5],
    ]);
  });

  test("the variant row is the last observation, dated where that content first appeared", async () => {
    await forward(4, 5);
    await backfill([
      hiddenEval(1, { tool: { version: "1", store: "c" } }),
      hiddenEval(2, { tool: { version: "1", store: "d" } }),
      hiddenEval(3, { tool: { version: "1", store: "d" } }),
    ]);
    const [variant] = await rows<{ store_hash: string; commit_seq: number }>(
      `SELECT store_hash, commit_seq FROM variants WHERE attr_path = 'tool'`,
    );
    expect(variant).toEqual({ store_hash: "d".repeat(32), commit_seq: 2 });
  });

  test("running the same backfill again writes nothing", async () => {
    await forward(5, 4, { gitwatch: { version: "0.6" } });
    const evals = [hiddenEval(1, { gitwatch: { version: "0.4" } }), hiddenEval(3, { gitwatch: { version: "0.6" } })];
    await backfill(evals);
    const before = await rangesOf("gitwatch");
    const again = await backfill(evals);
    expect(again).toEqual({
      newPackages: 0,
      newVersions: 0,
      newVariants: 0,
      rangesReplaced: 0,
      rangesExtended: 0,
      rangesInserted: 0,
    });
    expect(await rangesOf("gitwatch")).toEqual(before);
  });

  test("a dry run reports the counts and writes nothing", async () => {
    await forward(3, 4);
    const imported = new Map([[SYSTEM, [1, 2, 3]]]);
    const plan = planBackfill([hiddenEval(1, { tool: { version: "1" } })], imported);
    const result = await applyBackfill(pgliteDb, plan, () => {}, { dryRun: true });
    expect(result).toMatchObject({ newPackages: 1, newVariants: 1, rangesInserted: 1 });
    expect(await rows(`SELECT name FROM packages WHERE name = 'tool'`)).toEqual([]);
  });

  test("reaching into commits the fixed eval already imported is refused, writing nothing", async () => {
    await forward(5, 4, { gitwatch: { version: "0.6" } });
    await expect(
      backfill([hiddenEval(3, { gitwatch: { version: "0.6" } }), hiddenEval(4, { gitwatch: { version: "0.6" } })]),
    ).rejects.toThrow(/overlaps ranges the forward import already wrote/);
    expect(await rangesOf("gitwatch")).toEqual([{ version: "0.6", first_seq: 4, last_seq: null, commit_seq: 4 }]);
  });

  describe("seed-era point ranges", () => {
    /**
     * What seed.ts writes: the variant dated at its last content change,
     * with a point range there. `replace` drops the variant's other ranges.
     */
    async function seedPoint(attrPath: string, seq: number, replace = true) {
      if (replace) {
        await db.query(
          `DELETE FROM variant_ranges r USING variants va WHERE va.id = r.variant_id AND va.attr_path = $1`,
          [attrPath],
        );
      }
      await db.query(`UPDATE variants SET commit_seq = $2 WHERE attr_path = $1`, [attrPath, seq]);
      await db.query(
        `INSERT INTO variant_ranges (variant_id, first_seq, last_seq, seeded)
         SELECT id, $2, $2, true FROM variants WHERE attr_path = $1`,
        [attrPath, seq],
      );
    }

    async function seededRangesOf(attrPath: string) {
      return rows<{ first_seq: number; last_seq: number | null; seeded: boolean }>(
        `SELECT r.first_seq, r.last_seq, r.seeded FROM variant_ranges r JOIN variants va ON va.id = r.variant_id
         WHERE va.attr_path = $1 ORDER BY r.first_seq, r.seeded`,
        [attrPath],
      );
    }

    test("a closed run starting at a seeded point replaces it rather than being dropped", async () => {
      await forward(1, 1, { tool: { version: "1" } });
      await forward(4);
      await seedPoint("tool", 2);
      const result = await backfill([hiddenEval(2, { tool: { version: "1" } }), hiddenEval(3, { tool: { version: "1" } })]);
      expect(await seededRangesOf("tool")).toEqual([{ first_seq: 2, last_seq: 3, seeded: false }]);
      expect(result).toMatchObject({ rangesReplaced: 1, rangesInserted: 1 });
    });

    test("a run extending the live range back to a seeded point does not abort", async () => {
      await forward(5, 4, { gitwatch: { version: "0.6" } });
      await seedPoint("gitwatch", 2, false);
      await backfill([hiddenEval(2, { gitwatch: { version: "0.6" } }), hiddenEval(3, { gitwatch: { version: "0.6" } })]);
      expect(await seededRangesOf("gitwatch")).toEqual([{ first_seq: 2, last_seq: null, seeded: false }]);
    });

    test("a seeded point inside a run, not at its start, goes too: the real range covers it", async () => {
      await forward(1, 1, { tool: { version: "1" } });
      await forward(4);
      await seedPoint("tool", 3);
      await backfill([2, 3, 4].map((seq) => hiddenEval(seq, { tool: { version: "1" } })));
      expect(await seededRangesOf("tool")).toEqual([{ first_seq: 2, last_seq: 4, seeded: false }]);
    });
  });

  test("a full rerun moves commit_seq back to where unchanged content first appeared", async () => {
    await forward(6, 7);
    // Allowed partial run: seqs 2-3 missing, so tool is first seen at 4.
    await backfill([hiddenEval(4, { tool: { version: "1" } }), hiddenEval(5, { tool: { version: "1" } })]);
    expect((await rangesOf("tool")).map((r) => r.commit_seq)).toEqual([4]);
    await backfill([2, 3, 4, 5].map((seq) => hiddenEval(seq, { tool: { version: "1" } })));
    expect((await rangesOf("tool")).map((r) => [r.first_seq, r.last_seq, r.commit_seq])).toEqual([[2, 5, 2]]);
  });

  describe("a partial run, repaired by re-running with every eval", () => {
    // The window is seqs 1-6, evaluated in batches of two; the fixed eval
    // landed at seq 7. What each hidden-only eval really lists:
    const TRUTH: Record<number, Record<string, { version: string }>> = {
      1: { gitwatch: { version: "0.4" }, tool: { version: "1" } },
      2: { gitwatch: { version: "0.4" }, tool: { version: "1" }, oldtool: { version: "A1" } },
      // tool and oldtool are absent here: a batch failing over seq 3 must
      // not leave them bridged across it once repaired.
      3: { gitwatch: { version: "0.6" } },
      4: { gitwatch: { version: "0.6" }, tool: { version: "1" } },
      5: { gitwatch: { version: "0.6" }, tool: { version: "1" }, oldtool: { version: "A1" } },
      6: { gitwatch: { version: "0.6" }, tool: { version: "1" } },
    };
    const evalsOf = (seqs: number[]) => seqs.map((seq) => hiddenEval(seq, TRUTH[seq]!));
    const ALL = [1, 2, 3, 4, 5, 6];

    async function setup() {
      await forward(8, 7, { gitwatch: { version: "0.6" }, tool: { version: "1" } });
    }

    /** Every range and variant row, including which part a backfill wrote. */
    async function snapshot() {
      return {
        ranges: await rows(
          `SELECT va.attr_path, v.version, r.first_seq, r.last_seq, r.backfill_last_seq
           FROM variant_ranges r JOIN variants va ON va.id = r.variant_id JOIN versions v ON v.id = va.version_id
           ORDER BY va.attr_path, v.version, r.first_seq`,
        ),
        variants: await rows(
          `SELECT va.attr_path, v.version, va.store_hash, va.commit_seq, va.content_hash
           FROM variants va JOIN versions v ON v.id = va.version_id ORDER BY va.attr_path, v.version`,
        ),
      };
    }

    async function cleanRun() {
      await setup();
      await backfill(evalsOf(ALL));
      return snapshot();
    }

    test("a clean run gives the true history", async () => {
      await setup();
      await backfill(evalsOf(ALL));
      expect((await rangesOf("gitwatch")).map((r) => [r.version, r.first_seq, r.last_seq])).toEqual([
        ["0.4", 1, 2],
        ["0.6", 3, null],
      ]);
      expect((await rangesOf("tool")).map((r) => [r.first_seq, r.last_seq])).toEqual([
        [1, 2],
        [4, null],
      ]);
      expect((await rangesOf("oldtool")).map((r) => [r.first_seq, r.last_seq])).toEqual([
        [2, 2],
        [5, 5],
      ]);
    });

    test("the tail batch failing, then a full rerun, converges to the clean run", async () => {
      const clean = await cleanRun();
      await db.close();
      db = await PGlite.create({ extensions: { pg_trgm } });
      for (const statement of migrationStatements()) await db.exec(statement);

      await setup();
      // Seqs 5-6 missing: the runs close at 4, which doesn't abut seq 7.
      await backfill(evalsOf([1, 2, 3, 4]));
      expect((await rangesOf("gitwatch")).map((r) => [r.first_seq, r.last_seq])).toEqual([
        [1, 2],
        [3, 4],
        [7, null],
      ]);
      await backfill(evalsOf(ALL));
      expect(await snapshot()).toEqual(clean);
      // And from there, the same rerun writes nothing.
      expect(await backfill(evalsOf(ALL))).toEqual({
        newPackages: 0,
        newVersions: 0,
        newVariants: 0,
        rangesReplaced: 0,
        rangesExtended: 0,
        rangesInserted: 0,
      });
      expect(await snapshot()).toEqual(clean);
    });

    test("a middle batch failing, then a full rerun, converges to the clean run", async () => {
      const clean = await cleanRun();
      await db.close();
      db = await PGlite.create({ extensions: { pg_trgm } });
      for (const statement of migrationStatements()) await db.exec(statement);

      await setup();
      // Seqs 3-4 missing: tool is bridged into the live range from seq 1,
      // oldtool into one closed range 2..5.
      await backfill(evalsOf([1, 2, 5, 6]));
      expect((await rangesOf("tool")).map((r) => [r.first_seq, r.last_seq])).toEqual([[1, null]]);
      expect((await rangesOf("oldtool")).map((r) => [r.first_seq, r.last_seq])).toEqual([[2, 5]]);
      await backfill(evalsOf(ALL));
      expect(await snapshot()).toEqual(clean);
    });

    test("a rerun that overlaps a range the forward import wrote is still refused", async () => {
      await setup();
      await backfill(evalsOf([1, 2, 3, 4]));
      const before = await snapshot();
      // seq 7 was imported with the fixed eval: through-seq too high.
      await expect(
        backfill([...evalsOf(ALL), hiddenEval(7, { gitwatch: { version: "0.6" }, tool: { version: "1" } })]),
      ).rejects.toThrow(/overlaps ranges the forward import already wrote/);
      expect(await snapshot()).toEqual(before);
    });

    test("a dry-run repair rolls back", async () => {
      await setup();
      await backfill(evalsOf([1, 2, 5, 6]));
      const before = await snapshot();
      const imported = new Map([[SYSTEM, [1, 2, 3, 4, 5, 6, 7, 8]]]);
      await applyBackfill(pgliteDb, planBackfill(evalsOf(ALL), imported), () => {}, { dryRun: true });
      expect(await snapshot()).toEqual(before);
    });

    test("the gate refuses a window with missing evals unless allowed", async () => {
      await setup();
      const expected = await rows<{ seq: number; hash: string; systems: string[] }>(SQL.BACKFILL_COMMITS, [
        DAY(1),
        6,
        [SYSTEM],
      ]);
      expect(expected.map((r) => r.seq)).toEqual(ALL);
      const evals = evalsOf([1, 2, 3, 4]);
      expect(() => assertEvalsComplete(expected, evals)).toThrow(
        /2 of 6 expected evals are missing[\s\S]*seq 5\/x86_64-linux[\s\S]*--allow-failed-evals/,
      );
      expect(() => assertEvalsComplete(expected, evals, { allowFailedEvals: true })).not.toThrow();
      expect(() => assertEvalsComplete(expected, evalsOf(ALL))).not.toThrow();
    });

    test("the gate refuses evals outside the window, even with the override", async () => {
      await setup();
      // --since from seq 3: a leftover archive of seq 2 must not widen it.
      const expected = await rows<{ seq: number; hash: string; systems: string[] }>(SQL.BACKFILL_COMMITS, [
        DAY(3),
        6,
        [SYSTEM],
      ]);
      expect(expected.map((r) => r.seq)).toEqual([3, 4, 5, 6]);
      for (const allowFailedEvals of [false, true]) {
        expect(() => assertEvalsComplete(expected, evalsOf([2, 3, 4, 5, 6]), { allowFailedEvals })).toThrow(
          /1 eval is outside the window[\s\S]*seq 2\/x86_64-linux/,
        );
      }
    });
  });
});

describe("build status (check-builds)", () => {
  const HADOLINT = "h".repeat(32);
  const HELLO = "e".repeat(32);
  const outOf = (hash: string, name: string) => `/nix/store/${hash}-${name}`;

  /**
   * cache.nixos.org has `cached`; Hydra failed (dependency failed) to build
   * `failed`. Anything else is missing with no Hydra build, like an unfree
   * package. `cacheDown` makes the cache answer 500 to everything.
   */
  function checker(opts: { cached: string[]; failed: string[]; cacheDown?: boolean }) {
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith(".narinfo")) {
        if (opts.cacheDown === true) return new Response(null, { status: 500 });
        const hash = url.slice(url.lastIndexOf("/") + 1, -".narinfo".length);
        return new Response(null, { status: opts.cached.includes(hash) ? 200 : 404 });
      }
      const job = /job=([^&]+)/.exec(url);
      if (job !== null) {
        const attr = decodeURIComponent(job[1]!).replace(/\.x86_64-linux$/, "");
        const path = opts.failed.find((p) => p.includes(`-${attr}-`));
        return Response.json(path === undefined ? [] : [{ id: 7, finished: 1, buildstatus: 2 }]);
      }
      if (url.endsWith("/build/7")) {
        return Response.json({ buildstatus: 2, buildoutputs: { out: { path: opts.failed[0] } } });
      }
      return new Response(null, { status: 404 });
    };
    const deps = { fetch: fetchImpl, sleep: async () => {}, now: () => Date.now(), warn: () => {} };
    const cache = new HttpService({ name: "cache", minIntervalMs: 0, maxAttempts: 1, breakAfter: 100 }, deps);
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0, maxAttempts: 1 }, deps);
    // Fixture commits are dated January 2026: no lookback limit here.
    return new BuildChecker(cache, hydra, null, Date.now, Infinity);
  }

  const pgliteDb: BuildCheckDb = { query: async <R>(sql: string, params?: unknown[]) => db.query<R>(sql, params) };

  const run = (
    c: BuildChecker,
    dbImpl: BuildCheckDb = pgliteDb,
    sleep = async (_ms: number) => {},
    scope: "recent" | "backfill" = "recent",
  ) =>
    runBuildCheck(dbImpl, c, { scope, windowDays: 7, deadline: Date.now() + 60_000, sleep, lockRetryMs: 1 }, () => {});

  const status = () =>
    rows<{ attr_path: string; failed: boolean; checked: boolean }>(
      `SELECT attr_path, build_failed_at IS NOT NULL AS failed, build_checked_at IS NOT NULL AS checked
       FROM variants ORDER BY attr_path`,
    );

  async function importDay(n: number, entries: Parameters<typeof evalJson>[0]) {
    await runImport(evalJson(entries), HASH(n), DAY(n), "x86_64-linux");
  }

  test("marks a failed build, records a cached one, and leaves the inconclusive unchecked", async () => {
    await importDay(1, {
      hadolint: { version: "2.15.1", storeHash: HADOLINT },
      hello: { version: "2.12.1", storeHash: HELLO },
      vscode: { version: "1.99.0", storeHash: "v".repeat(32) },
    });
    const stats = await run(checker({ cached: [HELLO], failed: [outOf(HADOLINT, "hadolint-2.15.1")] }));

    expect(stats.outcomes).toMatchObject({ failed: 1, cached: 1, pending: 1 });
    expect(stats.marked).toBe(1);
    // vscode: missing, no Hydra build, imported just now: asked again next run.
    expect(await status()).toEqual([
      { attr_path: "hadolint", failed: true, checked: true },
      { attr_path: "hello", failed: false, checked: true },
      { attr_path: "vscode", failed: false, checked: false },
    ]);
  });

  test("a cache that doesn't answer writes nothing", async () => {
    await importDay(1, { hadolint: { version: "2.15.1", storeHash: HADOLINT } });
    const stats = await run(checker({ cached: [], failed: [outOf(HADOLINT, "hadolint-2.15.1")], cacheDown: true }));
    expect(stats.outcomes.inconclusive).toBe(1);
    expect(await status()).toEqual([{ attr_path: "hadolint", failed: false, checked: false }]);
  });

  test("a new store path clears the verdict; the same store path keeps it", async () => {
    await importDay(1, {
      hadolint: { version: "2.15.1", storeHash: HADOLINT },
      hello: { version: "2.12.1", storeHash: HELLO },
    });
    await run(checker({ cached: [HELLO], failed: [outOf(HADOLINT, "hadolint-2.15.1")] }));

    // Day 2: hadolint is rebuilt (new store path); hello's content changes
    // but its store path doesn't (only its description moved).
    await importDay(2, {
      hadolint: { version: "2.15.1", storeHash: "n".repeat(32) },
      hello: { version: "2.12.1", storeHash: HELLO, summary: "a friendlier package" },
    });
    expect(await status()).toEqual([
      { attr_path: "hadolint", failed: false, checked: false },
      { attr_path: "hello", failed: false, checked: true },
    ]);
  });

  test("a mark is re-checked, and cleared once the path is in the cache", async () => {
    await importDay(1, { hadolint: { version: "2.15.1", storeHash: HADOLINT } });
    await run(checker({ cached: [], failed: [outOf(HADOLINT, "hadolint-2.15.1")] }));
    const firstMarked = await rows<{ at: string }>(`SELECT build_failed_at::text AS at FROM variants`);

    // Not due yet: checked moments ago.
    const notDue = await run(checker({ cached: [HADOLINT], failed: [] }));
    expect(notDue.scanned).toBe(0);

    // Still failing a day later: stays marked, from the time first marked.
    await db.exec(`UPDATE variants SET build_checked_at = now() - interval '1 day'`);
    await run(checker({ cached: [], failed: [outOf(HADOLINT, "hadolint-2.15.1")] }));
    expect(await rows(`SELECT build_failed_at::text AS at FROM variants`)).toEqual(firstMarked);

    // Hydra's retry succeeded: the path is in the cache now.
    await db.exec(`UPDATE variants SET build_checked_at = now() - interval '1 day'`);
    const stats = await run(checker({ cached: [HADOLINT], failed: [] }));
    expect(stats.cleared).toBe(1);
    expect(await status()).toEqual([{ attr_path: "hadolint", failed: false, checked: true }]);
  });

  test("a verdict for a store path an import has since replaced is not written", async () => {
    await importDay(1, { hadolint: { version: "2.15.1", storeHash: HADOLINT } });
    const [variant] = await rows<{ id: number }>(`SELECT id FROM variants`);
    await db.query(WRITE_VERDICTS, [[variant!.id], ["n".repeat(32)], [true], [null]]);
    expect(await status()).toEqual([{ attr_path: "hadolint", failed: false, checked: false }]);
  });

  test("a verdict read before another run wrote is not written over the newer one", async () => {
    await importDay(1, { hadolint: { version: "2.15.1", storeHash: HADOLINT } });
    const [variant] = await rows<{ id: number }>(`SELECT id FROM variants`);
    // Another run cleared the row after this one read it (checked_at null).
    await db.query(WRITE_VERDICTS, [[variant!.id], [HADOLINT], [false], [null]]);
    // This run's stale "failed", read when the row was unchecked, is dropped.
    await db.query(WRITE_VERDICTS, [[variant!.id], [HADOLINT], [true], [null]]);
    expect(await status()).toEqual([{ attr_path: "hadolint", failed: false, checked: true }]);
  });

  test("a verdict another run superseded is not counted as written", async () => {
    await importDay(1, { hadolint: { version: "2.15.1", storeHash: HADOLINT } });
    // Another run writes "not failed" after this run read the row.
    const racing: BuildCheckDb = {
      query: async <R>(sql: string, params?: unknown[]) => {
        if (sql === WRITE_VERDICTS) {
          await db.exec(`UPDATE variants SET build_checked_at = now() - interval '1 minute'`);
        }
        return db.query<R>(sql, params);
      },
    };
    const stats = await run(checker({ cached: [], failed: [outOf(HADOLINT, "hadolint-2.15.1")] }), racing);
    expect(stats.outcomes.failed).toBe(1);
    expect(stats.marked).toBe(0);
    expect(stats.written).toBe(0);
    expect(stats.superseded).toBe(1);
    expect(await status()).toEqual([{ attr_path: "hadolint", failed: false, checked: true }]);
  });

  test("waits for an import holding the index lock, then writes", async () => {
    await importDay(1, { hello: { version: "2.12.1", storeHash: HELLO } });
    let busy = 2;
    const sleeps: number[] = [];
    const locking: BuildCheckDb = {
      query: async <R>(sql: string, params?: unknown[]) =>
        sql === LOCK_TRY && busy-- > 0 ? { rows: [{ locked: false } as R] } : db.query<R>(sql, params),
    };
    await run(checker({ cached: [HELLO], failed: [] }), locking, async (ms: number) => {
      sleeps.push(ms);
    });
    expect(sleeps).toHaveLength(2);
    expect(await status()).toEqual([{ attr_path: "hello", failed: false, checked: true }]);
  });

  test("the backfill walks commits imported over 3 days ago, newest first, and leaves younger ones", async () => {
    await importDay(1, { hello: { version: "2.12.1", storeHash: HELLO } });
    await importDay(2, { hello: { version: "2.12.2", storeHash: "2".repeat(32) } });
    await importDay(3, { hello: { version: "2.12.3", storeHash: "3".repeat(32) } });
    await db.exec(`UPDATE commits SET imported_at = now() - make_interval(days => 40 - seq)`);
    await db.exec(`UPDATE commits SET imported_at = now() WHERE seq = 3`);

    const seen: string[] = [];
    const c = checker({ cached: [HELLO, "2".repeat(32), "3".repeat(32)], failed: [] });
    const check = c.check.bind(c);
    c.check = async (row) => {
      seen.push(row.commitHash);
      return check(row);
    };
    const stats = await run(c, pgliteDb, async () => {}, "backfill");

    expect(stats.scanned).toBe(2);
    expect(seen).toEqual([HASH(2), HASH(1)]);
    expect(
      await rows(
        `SELECT v.version, va.build_checked_at IS NOT NULL AS checked
         FROM variants va JOIN versions v ON v.id = va.version_id ORDER BY v.version`,
      ),
    ).toEqual([
      { version: "2.12.1", checked: true },
      { version: "2.12.2", checked: true },
      { version: "2.12.3", checked: false },
    ]);

    // A second run has nothing left to do.
    expect((await run(c, pgliteDb, async () => {}, "backfill")).scanned).toBe(0);
  });

  test("a backfill that runs out of time leaves the rest for the next run", async () => {
    await importDay(1, { hello: { version: "2.12.1", storeHash: HELLO }, go: { version: "1.22.5", storeHash: "g".repeat(32) } });
    await db.exec(`UPDATE commits SET imported_at = now() - interval '10 days'`);
    const c = checker({ cached: [HELLO, "g".repeat(32)], failed: [] });
    // The time budget runs out while the first row is being checked.
    let late = false;
    const check = c.check.bind(c);
    c.check = async (row) => {
      late = true;
      return check(row);
    };
    const deadline = Date.now() + 60_000;
    const out = await runBuildCheck(
      pgliteDb,
      c,
      { scope: "backfill", windowDays: 7, deadline, batchSize: 1, now: () => (late ? deadline : Date.now()) },
      () => {},
    );
    c.check = check;
    expect(out.scanned).toBe(1);
    expect(out.stoppedEarly).toBe("time budget used up");
    expect((await run(c, pgliteDb, async () => {}, "backfill")).scanned).toBe(1);
    expect(await rows(`SELECT count(*)::int AS n FROM variants WHERE build_checked_at IS NULL`)).toEqual([{ n: 0 }]);
  });

  test("no row starts after the deadline, and the rows already checked are written", async () => {
    await importDay(1, {
      a: { version: "1", storeHash: "1".repeat(32) },
      b: { version: "1", storeHash: "2".repeat(32) },
      c: { version: "1", storeHash: "3".repeat(32) },
    });
    const c = checker({ cached: ["1".repeat(32), "2".repeat(32), "3".repeat(32)], failed: [] });
    let checked = 0;
    const check = c.check.bind(c);
    c.check = async (row) => {
      checked++;
      return check(row);
    };
    const deadline = Date.now() + 60_000;
    const stats = await runBuildCheck(
      pgliteDb,
      c,
      { windowDays: 7, deadline, concurrency: 1, now: () => (checked > 0 ? deadline : Date.now()) },
      () => {},
    );
    expect(checked).toBe(1);
    expect(stats).toMatchObject({ scanned: 1, written: 1, stoppedEarly: "time budget used up" });
    expect(await rows(`SELECT count(*)::int AS n FROM variants WHERE build_checked_at IS NOT NULL`)).toEqual([{ n: 1 }]);
  });

  test("a failed rebuild is pointed back at the earlier commit that built the same version", async () => {
    // Day 1: hadolint 2.15.1 builds (OLD). Day 2: nixpkgs rebuilds the same
    // version and Hydra fails it (NEW): grass 8.5.0 on aarch64-darwin.
    const OLD = "o".repeat(32);
    const NEW = "n".repeat(32);
    await importDay(1, { hadolint: { version: "2.15.1", storeHash: OLD } });
    await importDay(2, { hadolint: { version: "2.15.1", storeHash: NEW } });
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith(".narinfo")) return new Response(null, { status: url.includes(OLD) ? 200 : 404 });
      if (url.includes("/api/latestbuilds")) {
        return Response.json([
          { id: 8, finished: 1, buildstatus: 2, nixname: "hadolint-2.15.1" },
          { id: 6, finished: 1, buildstatus: 0, nixname: "hadolint-2.15.1" },
        ]);
      }
      if (url.endsWith("/build/8")) {
        return Response.json({ buildstatus: 2, buildoutputs: { out: { path: outOf(NEW, "hadolint-2.15.1") } } });
      }
      if (url.endsWith("/build/6")) {
        return Response.json({
          buildstatus: 0,
          buildoutputs: { out: { path: outOf(OLD, "hadolint-2.15.1") } },
          jobsetevals: [99],
        });
      }
      if (url.endsWith("/eval/99")) return Response.json({ jobsetevalinputs: { nixpkgs: { revision: HASH(1) } } });
      return new Response(null, { status: 404 });
    };
    const deps = { fetch: fetchImpl, sleep: async () => {}, now: () => Date.now(), warn: () => {} };
    const c = new BuildChecker(
      new HttpService({ name: "cache", minIntervalMs: 0, maxAttempts: 1 }, deps),
      new HttpService({ name: "hydra", minIntervalMs: 0, maxAttempts: 1 }, deps),
      null,
      Date.now,
      Infinity,
    );
    const variant = () =>
      rows<{ commit_seq: number; store_hash: string; path: string; repaired: boolean; failed: boolean; checked: boolean }>(
        `SELECT commit_seq, store_hash, outputs->0->>'path' AS path,
                coalesce((outputs->0->>'repaired')::boolean, false) AS repaired,
                build_failed_at IS NOT NULL AS failed, build_checked_at IS NOT NULL AS checked
         FROM variants`,
      );

    const stats = await run(c);
    expect(stats).toMatchObject({ repaired: 1, marked: 0, written: 1 });
    expect(await variant()).toEqual([
      { commit_seq: 1, store_hash: OLD, path: outOf(OLD, "hadolint-2.15.1"), repaired: true, failed: false, checked: true },
    ]);

    // Day 3: nixpkgs still has the broken derivation. The import sees no
    // change, so the repair stands.
    await importDay(3, { hadolint: { version: "2.15.1", storeHash: NEW } });
    expect((await variant())[0]).toMatchObject({ commit_seq: 1, store_hash: OLD, repaired: true, checked: true });

    // Day 4: nixpkgs fixes it (a new store path). The import takes it, and
    // it goes back on the queue to be checked.
    await importDay(4, { hadolint: { version: "2.15.1", storeHash: "f".repeat(32) } });
    expect(await variant()).toEqual([
      { commit_seq: 4, store_hash: "f".repeat(32), path: outOf("f".repeat(32), "hadolint-2.15.1"), repaired: false, failed: false, checked: false },
    ]);
  });

  test("only commits imported inside the window are checked", async () => {
    await importDay(1, { hello: { version: "2.12.1", storeHash: HELLO } });
    await db.exec(`UPDATE commits SET imported_at = now() - interval '30 days'`);
    const stats = await run(checker({ cached: [HELLO], failed: [] }));
    expect(stats.scanned).toBe(0);
  });
});
