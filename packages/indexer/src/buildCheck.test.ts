import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import {
  BuildChecker,
  HttpService,
  ReleaseStorePaths,
  derivationName,
  drvNameVersion,
  hydraVerdict,
  nameMayMatch,
  paceFromEnv,
  xzDecompress,
  type ServiceDeps,
} from "./buildCheck.js";

const OUT = "/nix/store/8a6z6fqj6r1xhxz2z3x0vh6f6mfrzf1h-hadolint-2.15.1";
const HASH = "8a6z6fqj6r1xhxz2z3x0vh6f6mfrzf1h";

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** Fake clock and fetch: sleeps advance time instantly, warnings are kept. */
function harness(route: Route, { advanceClock = true } = {}) {
  let clock = 1_000_000;
  const sleeps: number[] = [];
  const warnings: string[] = [];
  const calls: string[] = [];
  const deps: ServiceDeps = {
    fetch: async (input, init) => {
      const url = String(input);
      calls.push(url);
      return route(url, init);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      if (advanceClock) clock += ms;
    },
    now: () => clock,
    warn: (m) => warnings.push(m),
  };
  return { deps, sleeps, warnings, calls, now: () => clock };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("HttpService", () => {
  test("a 429 is retried after Retry-After, slows the pace, and warns", async () => {
    let n = 0;
    const h = harness(() => (++n === 1 ? new Response("", { status: 429, headers: { "retry-after": "7" } }) : json([])));
    const s = new HttpService({ name: "hydra", minIntervalMs: 1000 }, h.deps);

    const res = await s.request("https://hydra.example/x");
    expect(res?.status).toBe(200);
    expect(h.sleeps).toContain(7000);
    expect(s.currentIntervalMs).toBe(1800); // doubled to 2000, eased 10% by the answer
    expect(h.warnings.some((w) => w.includes("rate limited"))).toBe(true);
    expect(h.warnings.some((w) => w.includes("HTTP 429") && w.includes("attempt 1/4"))).toBe(true);
    expect(s.stats).toEqual({ requests: 2, retries: 1, gaveUp: 0 });
  });

  test("persistent errors end inconclusive, then trip the breaker", async () => {
    const h = harness(() => new Response("", { status: 502 }));
    const s = new HttpService({ name: "hydra", minIntervalMs: 0, maxAttempts: 2, breakAfter: 2 }, h.deps);

    expect(await s.request("https://hydra.example/a")).toBeNull();
    expect(s.disabled).toBe(false);
    expect(await s.request("https://hydra.example/b")).toBeNull();
    expect(s.disabled).toBe(true);
    const before = h.calls.length;
    expect(await s.request("https://hydra.example/c")).toBeNull();
    expect(h.calls.length).toBe(before); // no request once switched off
    expect(h.warnings.some((w) => w.includes("not calling it again this run"))).toBe(true);
  });

  test("network errors are retried like 5xx", async () => {
    let n = 0;
    const h = harness(() => {
      if (++n < 3) throw new Error("ECONNRESET");
      return new Response("", { status: 404 });
    });
    const s = new HttpService({ name: "cache", minIntervalMs: 0 }, h.deps);
    expect((await s.request("https://cache.example/x.narinfo"))?.status).toBe(404);
    expect(h.warnings.filter((w) => w.includes("ECONNRESET"))).toHaveLength(2);
  });

  test("requests are spaced by the interval", async () => {
    // A still clock: all three reserve their start slot at the same moment.
    const h = harness(() => json([]), { advanceClock: false });
    const s = new HttpService({ name: "hydra", minIntervalMs: 1000 }, h.deps);
    await Promise.all([s.request("u1"), s.request("u2"), s.request("u3")]);
    expect(h.sleeps).toEqual([1000, 2000]);
  });

  test("an unexpected status is not an answer", async () => {
    const h = harness(() => new Response("blocked", { status: 403 }));
    const s = new HttpService({ name: "hydra", minIntervalMs: 0, maxAttempts: 1 }, h.deps);
    expect(await s.request("u")).toBeNull();
  });
});

/** Hydra with a job's latest builds and their details. */
function hydraRoute(builds: unknown[], details: Record<number, unknown | number>): Route {
  return (url) => {
    if (url.includes("/api/latestbuilds")) return json(builds);
    const m = /\/build\/(\d+)$/.exec(url);
    if (m !== null) {
      const d = details[Number(m[1])];
      if (typeof d === "number") return new Response("", { status: d });
      return d === undefined ? new Response("", { status: 404 }) : json(d);
    }
    return new Response("", { status: 404 });
  };
}

const failedBuild = { id: 354498752, finished: 1, buildstatus: 2, nixname: "hadolint-2.15.1" };
const goodBuild = { id: 352377625, finished: 1, buildstatus: 0, nixname: "hadolint-2.14.0" };
const detail = (status: number, path: string) => ({ buildstatus: status, buildoutputs: { out: { path } } });

describe("hydraVerdict", () => {
  test("hadolint: a dependency-failed build of exactly this path is a failure", async () => {
    const h = harness(hydraRoute([failedBuild, goodBuild], { 354498752: detail(2, OUT) }));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0 }, h.deps);
    expect(await hydraVerdict(hydra, "hadolint", "x86_64-linux", OUT)).toBe("failed");
    expect(h.calls[0]).toContain("job=hadolint.x86_64-linux");
    // Successful builds are never fetched.
    expect(h.calls.some((c) => c.endsWith("/build/352377625"))).toBe(false);
  });

  test("a failed build of another path is not evidence", async () => {
    const h = harness(hydraRoute([failedBuild], { 354498752: detail(2, OUT.replace("8a6z", "zzzz")) }));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0 }, h.deps);
    expect(await hydraVerdict(hydra, "hadolint", "x86_64-linux", OUT)).toBe("not-failed");
  });

  test("aborted, timed-out and unfinished builds are not failures", async () => {
    const builds = [
      { id: 1, finished: 1, buildstatus: 3 },
      { id: 2, finished: 1, buildstatus: 7 },
      { id: 3, finished: 0, buildstatus: null },
    ];
    const h = harness(hydraRoute(builds, {}));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0 }, h.deps);
    expect(await hydraVerdict(hydra, "hadolint", "x86_64-linux", OUT)).toBe("not-failed");
    expect(h.calls).toHaveLength(1);
  });

  test("failed builds of other versions are skipped without fetching them", async () => {
    // vscode's latest Hydra build is a 2016 failure of 0.10.10, from before it went unfree.
    const old = { id: 34475368, finished: 1, buildstatus: 1, nixname: "vscode-0.10.10" };
    const h = harness(hydraRoute([old], {}));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0 }, h.deps);
    expect(await hydraVerdict(hydra, "vscode", "x86_64-linux", "/nix/store/" + "1".repeat(32) + "-vscode-1.99.0")).toBe(
      "not-failed",
    );
    expect(h.calls).toHaveLength(1);
  });

  test("nameMayMatch allows output suffixes and unknown names only", () => {
    expect(nameMayMatch("hadolint-2.15.1", OUT)).toBe(true);
    expect(nameMayMatch("foo-1.0", "/nix/store/abc-foo-1.0-bin")).toBe(true);
    expect(nameMayMatch("foo-1.0", "/nix/store/abc-foo-1.01")).toBe(false);
    expect(nameMayMatch(undefined, OUT)).toBe(true);
  });

  test("a job Hydra never built (unfree) is not a failure", async () => {
    const h = harness(hydraRoute([], {}));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0 }, h.deps);
    expect(await hydraVerdict(hydra, "vscode", "x86_64-linux", OUT)).toBe("not-failed");
  });

  test("a restarted build that now succeeded is not a failure", async () => {
    const h = harness(hydraRoute([failedBuild], { 354498752: detail(0, OUT) }));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0 }, h.deps);
    expect(await hydraVerdict(hydra, "hadolint", "x86_64-linux", OUT)).toBe("not-failed");
  });

  test("a failed build whose details can't be read is inconclusive", async () => {
    const h = harness(hydraRoute([failedBuild], { 354498752: 500 }));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0, maxAttempts: 1 }, h.deps);
    expect(await hydraVerdict(hydra, "hadolint", "x86_64-linux", OUT)).toBe("unknown");
  });

  test("error pages served with status 200 trip the breaker", async () => {
    const h = harness(() => new Response("<html>challenge</html>", { status: 200 }));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0, breakAfter: 2 }, h.deps);
    for (const job of ["a", "b", "c"]) expect(await hydraVerdict(hydra, job, "x86_64-linux", OUT)).toBe("unknown");
    expect(hydra.disabled).toBe(true);
    expect(h.calls).toHaveLength(2);
    expect(h.warnings.some((w) => w.includes("unreadable JSON"))).toBe(true);
  });

  test("garbage instead of a build list is inconclusive", async () => {
    const h = harness(() => new Response("<html>challenge</html>", { status: 200 }));
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0 }, h.deps);
    expect(await hydraVerdict(hydra, "hadolint", "x86_64-linux", OUT)).toBe("unknown");
  });
});

describe("BuildChecker", () => {
  const row = (
    overrides: Partial<{ importedAt: Date; committedAt: Date; outPath: string; buildFailedAt: Date | null }> = {},
  ) => ({
    id: 1,
    storeHash: HASH,
    outPath: overrides.outPath ?? OUT,
    attrPath: "hadolint",
    system: "x86_64-linux",
    outputs: [{ name: "out", path: overrides.outPath ?? OUT, default: true }],
    commitSeq: 2,
    commitHash: "332be32d7d0c" + "0".repeat(28),
    committedAt: overrides.committedAt ?? overrides.importedAt ?? new Date(0),
    importedAt: overrides.importedAt ?? new Date(0),
    buildFailedAt: overrides.buildFailedAt ?? null,
    checkedAtText: null,
  });

  function checker(route: Route, listed: string[] | null = null) {
    const h = harness(route);
    const cache = new HttpService({ name: "cache", minIntervalMs: 0, maxAttempts: 1 }, h.deps);
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0, maxAttempts: 1 }, h.deps);
    const storePaths =
      listed === null
        ? null
        : ({ get: async () => new Set(listed) } as unknown as ReleaseStorePaths);
    return { c: new BuildChecker(cache, hydra, storePaths, h.now), h };
  }

  const cacheThen = (cacheStatus: number, hydra: Route = hydraRoute([], {})): Route => (url, init) =>
    url.endsWith(".narinfo") ? new Response(null, { status: cacheStatus }) : hydra(url, init);

  test("a path in the release's list needs no request", async () => {
    const { c, h } = checker(cacheThen(404), [OUT]);
    expect(await c.check(row())).toBe("listed");
    expect(h.calls).toEqual([]);
  });

  test("a cached path is fine without asking Hydra", async () => {
    const { c, h } = checker(cacheThen(200));
    expect(await c.check(row())).toBe("cached");
    expect(h.calls).toEqual([`https://cache.nixos.org/${HASH}.narinfo`]);
  });

  test("a mark stands while the path is still not built, without asking Hydra", async () => {
    // Hydra's recent builds no longer include the failed one: no evidence
    // either way, so the mark is kept rather than cleared.
    const { c, h } = checker(cacheThen(404, hydraRoute([], {})), []);
    expect(await c.check(row({ buildFailedAt: new Date(0) }))).toBe("failed");
    expect(h.calls).toEqual([`https://cache.nixos.org/${HASH}.narinfo`]);
  });

  test("a mark is cleared once the path is cached", async () => {
    const { c } = checker(cacheThen(200));
    expect(await c.check(row({ buildFailedAt: new Date(0) }))).toBe("cached");
  });

  test("missing from the cache and failed on Hydra is a failure", async () => {
    const { c } = checker(cacheThen(404, hydraRoute([failedBuild], { 354498752: detail(2, OUT) })), []);
    expect(await c.check(row())).toBe("failed");
  });

  test("a cache that doesn't answer is inconclusive, and Hydra isn't asked", async () => {
    const { c, h } = checker(cacheThen(500));
    expect(await c.check(row())).toBe("inconclusive");
    expect(h.calls.some((u) => u.includes("hydra"))).toBe(false);
  });

  test("missing with no failed build: pending while recent, not built after", async () => {
    const { c, h } = checker(cacheThen(404));
    expect(await c.check(row({ importedAt: new Date(h.now() - 3600_000) }))).toBe("pending");
    expect(await c.check(row({ importedAt: new Date(h.now() - 10 * 86_400_000) }))).toBe("not-built");
  });

  test("a missing path older than Hydra's build list reaches is recorded without asking Hydra", async () => {
    const { c, h } = checker(cacheThen(404, hydraRoute([failedBuild], { 354498752: detail(2, OUT) })));
    const old = new Date(h.now() - 120 * 86_400_000);
    expect(await c.check(row({ importedAt: old, committedAt: old }))).toBe("not-asked");
    expect(h.calls.some((u) => u.includes("hydra"))).toBe(false);
  });

  test("a marked row past the lookback keeps its mark rather than being recorded not-asked", async () => {
    const { c } = checker(cacheThen(404));
    const old = new Date(-120 * 86_400_000);
    expect(await c.check(row({ importedAt: old, committedAt: old, buildFailedAt: old }))).toBe("failed");
  });

  test("a variant with no output path is never judged", async () => {
    const { c, h } = checker(cacheThen(404));
    expect(await c.check(row({ outPath: "" }))).toBe("inconclusive");
    expect(h.calls).toEqual([]);
  });
});

describe("findRepair", () => {
  // hadolint 2.15.1 built at an earlier commit (build 200, path GOOD), then
  // a rebuild of the same version failed (build 300, path OUT).
  const GOOD_HASH = "g".repeat(32);
  const GOOD = `/nix/store/${GOOD_HASH}-hadolint-2.15.1`;
  const OLD_REV = "a".repeat(40);
  const NEWER_REV = "b".repeat(40);
  const row = (outputs = [{ name: "out", path: OUT, default: true }]) => ({
    id: 1,
    storeHash: HASH,
    outPath: outputs[0]!.path,
    outputs,
    attrPath: "hadolint",
    system: "x86_64-linux",
    commitSeq: 5,
    commitHash: "c".repeat(40),
    committedAt: new Date(0),
    importedAt: new Date(0),
    buildFailedAt: new Date(0),
    checkedAtText: null,
  });

  function setup(
    opts: {
      builds?: unknown[];
      good?: Record<string, unknown>;
      cached?: string[];
      evals?: Record<number, string>;
    } = {},
  ) {
    const builds = opts.builds ?? [
      { id: 300, finished: 1, buildstatus: 2, nixname: "hadolint-2.15.1" },
      { id: 200, finished: 1, buildstatus: 0, nixname: "hadolint-2.15.1" },
      { id: 150, finished: 1, buildstatus: 0, nixname: "hadolint-2.14.0" },
    ];
    const good = opts.good ?? { buildstatus: 0, buildoutputs: { out: { path: GOOD } }, jobsetevals: [10, 11] };
    const evals = opts.evals ?? { 10: OLD_REV, 11: NEWER_REV };
    const cached = opts.cached ?? [GOOD_HASH];
    const h = harness((url) => {
      if (url.endsWith(".narinfo")) {
        return new Response(null, { status: cached.some((c) => url.endsWith(`/${c}.narinfo`)) ? 200 : 404 });
      }
      if (url.includes("/api/latestbuilds")) return json(builds);
      if (url.endsWith("/build/200")) return json(good);
      const ev = /\/eval\/(\d+)$/.exec(url);
      if (ev !== null && evals[Number(ev[1])] !== undefined) {
        return json({ id: Number(ev[1]), jobsetevalinputs: { nixpkgs: { revision: evals[Number(ev[1])] } } });
      }
      return new Response(null, { status: 404 });
    });
    const cache = new HttpService({ name: "cache", minIntervalMs: 0, maxAttempts: 1 }, h.deps);
    const hydra = new HttpService({ name: "hydra", minIntervalMs: 0, maxAttempts: 1, breakAfter: 100 }, h.deps);
    return { c: new BuildChecker(cache, hydra, null, h.now), h };
  }

  test("points at the newest imported commit whose evaluation built the same version", async () => {
    const { c, h } = setup();
    // Eval 11 (newer) evaluated a commit we never imported; eval 10 is ours.
    const repair = await c.findRepair(row(), new Map([[OLD_REV, 3]]));
    expect(repair).toEqual({
      commitSeq: 3,
      commitHash: OLD_REV,
      storeHash: GOOD_HASH,
      outputs: [{ name: "out", path: GOOD, default: true, repaired: true }],
      buildId: 200,
    });
    expect(h.calls.filter((u) => u.includes("/eval/"))).toEqual([
      "https://hydra.nixos.org/eval/11",
      "https://hydra.nixos.org/eval/10",
    ]);
    // Another version's build (2.14.0) is never fetched.
    expect(h.calls.some((u) => u.endsWith("/build/150"))).toBe(false);
  });

  test("eval revisions are looked up once per run", async () => {
    const { c, h } = setup();
    await c.findRepair(row(), new Map([[OLD_REV, 3]]));
    await c.findRepair(row(), new Map([[OLD_REV, 3]]));
    expect(h.calls.filter((u) => u.endsWith("/eval/10"))).toHaveLength(1);
  });

  test("no repair when the earlier build is gone from the cache", async () => {
    const { c } = setup({ cached: [] });
    expect(await c.findRepair(row(), new Map([[OLD_REV, 3]]))).toBeNull();
  });

  test("no repair when none of the build's evaluations is a commit we imported", async () => {
    const { c } = setup();
    expect(await c.findRepair(row(), new Map([["f".repeat(40), 3]]))).toBeNull();
  });

  test("no repair from a build of another version", async () => {
    const { c } = setup({ builds: [{ id: 200, finished: 1, buildstatus: 0, nixname: "hadolint-2.14.0" }] });
    expect(await c.findRepair(row(), new Map([[OLD_REV, 3]]))).toBeNull();
  });

  test("no repair when the build's outputs differ from the variant's", async () => {
    const { c } = setup({
      good: {
        buildstatus: 0,
        buildoutputs: { out: { path: GOOD }, doc: { path: `/nix/store/${"d".repeat(32)}-hadolint-2.15.1-doc` } },
        jobsetevals: [10],
      },
    });
    expect(await c.findRepair(row(), new Map([[OLD_REV, 3]]))).toBeNull();
  });

  test("every output must be cached, and a non-out default output is matched by name", async () => {
    const BIN = `/nix/store/${GOOD_HASH}-hadolint-2.15.1-bin`;
    const MAN = `/nix/store/${"m".repeat(32)}-hadolint-2.15.1-man`;
    const outputs = [
      { name: "bin", path: OUT + "-bin", default: true },
      { name: "man", path: OUT + "-man", default: false },
    ];
    const good = { buildstatus: 0, buildoutputs: { bin: { path: BIN }, man: { path: MAN } }, jobsetevals: [10] };
    expect(await setup({ good }).c.findRepair(row(outputs), new Map([[OLD_REV, 3]]))).toBeNull();
    const repair = await setup({ good, cached: [GOOD_HASH, "m".repeat(32)] }).c.findRepair(
      row(outputs),
      new Map([[OLD_REV, 3]]),
    );
    expect(repair?.outputs).toEqual([
      { name: "bin", path: BIN, default: true, repaired: true },
      { name: "man", path: MAN, default: false, repaired: true },
    ]);
  });

  test("no repair when the derivation name doesn't carry the version", async () => {
    // gitwatch's name is just "gitwatch": every version shares it, so an
    // older build of another version would pass every other check.
    const GITWATCH = `/nix/store/${HASH}-gitwatch`;
    const { c, h } = setup({
      builds: [{ id: 200, finished: 1, buildstatus: 0, nixname: "gitwatch" }],
      good: { buildstatus: 0, buildoutputs: { out: { path: `/nix/store/${GOOD_HASH}-gitwatch` } }, jobsetevals: [10] },
    });
    expect(await c.findRepair(row([{ name: "out", path: GITWATCH, default: true }]), new Map([[OLD_REV, 3]]))).toBeNull();
    expect(h.calls).toEqual([]);
  });

  test("drvNameVersion splits like Nix's parseDrvName", () => {
    expect(drvNameVersion("grass-8.5.0")).toBe("8.5.0");
    expect(drvNameVersion("python3.13-epitran-1.35.2")).toBe("1.35.2");
    expect(drvNameVersion("gitwatch")).toBe("");
    expect(drvNameVersion("dotacat-v0.3.0")).toBe("");
    expect(drvNameVersion("nix-info")).toBe("");
  });

  test("derivationName strips the hash and a non-out output's suffix", () => {
    expect(derivationName([{ name: "out", path: OUT, default: true }])).toBe("hadolint-2.15.1");
    expect(derivationName([{ name: "bin", path: "/nix/store/abc-foo-1.0-bin", default: true }])).toBe("foo-1.0");
    expect(derivationName([{ name: "bin", path: "/nix/store/abc-foo-1.0", default: true }])).toBeNull();
    expect(derivationName([])).toBeNull();
  });
});

describe("ReleaseStorePaths", () => {
  const release = { name: "nixpkgs-26.11pre1128667.332be32d7d0c", commitCount: 1128667, abbrevHash: "332be32d7d0c" };

  test("finds the commit's release and reads its list", async () => {
    const h = harness((url) => {
      expect(url).toBe(`https://nix-releases.s3.eu-west-1.amazonaws.com/nixpkgs/${release.name}/store-paths.xz`);
      return new Response("compressed");
    });
    const paths = new ReleaseStorePaths({
      listReleases: async () => [release],
      releases: new HttpService({ name: "nix-releases", minIntervalMs: 0 }, h.deps),
      decompress: async () => Buffer.from(`${OUT}\n/nix/store/x-other\n`),
      log: () => {},
      warn: h.deps.warn,
    });
    const set = await paths.get("332be32d7d0c" + "f".repeat(28));
    expect(set?.has(OUT)).toBe(true);
    // Cached: the second lookup doesn't download again.
    await paths.get("332be32d7d0c" + "f".repeat(28));
    expect(h.calls).toHaveLength(1);
    expect(await paths.get("0".repeat(40))).toBeNull();
  });

  test("any trouble means no list, with a warning", async () => {
    const h = harness(() => new Response("x"));
    const paths = new ReleaseStorePaths({
      listReleases: async () => {
        throw new Error("S3 down");
      },
      releases: new HttpService({ name: "nix-releases", minIntervalMs: 0 }, h.deps),
      decompress: async () => Buffer.from(""),
      log: () => {},
      warn: h.deps.warn,
    });
    expect(await paths.get("332be32d7d0c" + "f".repeat(28))).toBeNull();
    expect(h.warnings[0]).toContain("listing failed");
  });

  test("xzDecompress round-trips through the system xz", async () => {
    const data = Buffer.from(`${OUT}\n`);
    const compressed = execFileSync("xz", ["-zc"], { input: data });
    expect((await xzDecompress(compressed)).toString()).toBe(data.toString());
  });
});

describe("paceFromEnv", () => {
  test("defaults, scales, and refuses nonsense", () => {
    expect(paceFromEnv({})).toEqual({ cacheIntervalMs: 20, hydraIntervalMs: 1000 });
    expect(paceFromEnv({ BUILD_CHECK_SPEED: "" })).toEqual({ cacheIntervalMs: 20, hydraIntervalMs: 1000 });
    expect(paceFromEnv({ BUILD_CHECK_SPEED: "0.25" })).toEqual({ cacheIntervalMs: 80, hydraIntervalMs: 4000 });
    expect(paceFromEnv({ BUILD_CHECK_SPEED: "2" })).toEqual({ cacheIntervalMs: 10, hydraIntervalMs: 500 });
    for (const bad of ["0", "-1", "fast", "11"]) {
      expect(() => paceFromEnv({ BUILD_CHECK_SPEED: bad })).toThrow(/BUILD_CHECK_SPEED/);
    }
  });
});
