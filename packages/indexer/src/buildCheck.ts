/**
 * check-builds: marks variants whose store path Hydra failed to build (#120).
 *
 * An eval says what nixpkgs *defines*, not whether it builds. When a build
 * fails on Hydra (hadolint 2.15.1: a dependency stopped compiling), nothing
 * in the eval changes, the store path never reaches cache.nixos.org, and
 * devbox ends up building it locally, which fails with a long Nix error.
 *
 * The verdict is conservative by construction. A variant is marked failed
 * only when all three hold:
 *
 *   1. its output path is missing from cache.nixos.org;
 *   2. Hydra has a finished build whose outputs include exactly that path
 *      (the same output path is the same derivation, so nothing is guessed);
 *   3. that build's status is 1 "failed" or 2 "dependency failed".
 *
 * Every other outcome leaves the variant unmarked. An unfree package, a
 * system Hydra skips and a job name Hydra doesn't use all have no matching
 * build. A timeout, an abort or a cancelled build has another status. A
 * Hydra or cache error, a rate limit or an unexpected response is
 * "inconclusive", and the row stays unchecked for the next run. So an
 * outage or a bug in here can only miss a failure; it can't invent one.
 *
 * Cost, per variant, cheapest first:
 *
 *   - the release's store-paths.xz (one download per commit, from the same
 *     bucket discover lists) holds every output Hydra built for it. A path
 *     in it is fine, with no request at all. That's most of them;
 *   - otherwise a HEAD of the path's .narinfo on cache.nixos.org;
 *   - only a path missing from both asks Hydra: one call for the job's
 *     latest builds, and one per failed build of the same name among them
 *     to read its output paths. Hydra is slow and rate-limits, so it gets one request
 *     at a time and backs off on any sign of trouble (HttpService).
 *
 * Repair. A failed variant is often a regression: the same version built at
 * an earlier commit, then a rebuild (a dependency changed) broke. The index
 * keeps one store path per (version, system, attribute), so the import has
 * already replaced the working path. Hydra still has it: findRepair looks
 * for an earlier successful build of the same derivation name among the
 * job's latest builds, checks the cache has its outputs, and walks the
 * build's evaluations (newest first) to a nixpkgs revision we imported. The
 * variant is then pointed at that commit and path (REPAIR_VARIANTS) instead
 * of being marked, so `latest` stays on the version and devbox installs the
 * build that works. No match leaves the mark, and resolution skips it.
 *
 * Writes take the import's advisory lock, one short transaction per batch,
 * so they never interleave with an import's upserts (which clear the
 * verdict when a store path changes: see RESET_BUILD_STATUS in importSql.ts).
 */

import { spawn } from "node:child_process";
import { listUnstableReleases, NIX_RELEASES_URL, type Release } from "./discover.js";

export const CACHE_URL = "https://cache.nixos.org/";
export const HYDRA_URL = "https://hydra.nixos.org/";
/** The Hydra project/jobset that nixpkgs-unstable releases come from. */
export const HYDRA_PROJECT = "nixpkgs";
export const HYDRA_JOBSET = "unstable";
/** Hydra buildstatus values that count as a failed build. */
export const FAILED_STATUSES: ReadonlySet<number> = new Set([1, 2]);
/** How many of a job's latest finished builds to look through. */
export const HYDRA_BUILDS_PER_JOB = 5;
/**
 * A path missing from the cache with no failed build yet may still be
 * queued on Hydra. Within this many days of the commit's import such a row
 * stays unchecked and is asked about again on the next run.
 */
export const PENDING_DAYS = 3;
/**
 * Hydra lists a job's latest builds, and HYDRA_BUILDS_PER_JOB of them reach
 * back a few weeks for a package that mass rebuilds touch. A build from a
 * commit older than this is out of reach, so a missing path there isn't
 * worth a Hydra request: it is recorded unmarked ("not-asked"). This is
 * what keeps the backfill's Hydra traffic to the recent past.
 */
export const HYDRA_LOOKBACK_DAYS = 90;
/** A generic client name: requests carry nothing about who runs this. */
const USER_AGENT = "devbox-search-indexer";

export type Log = (message: string) => void;

/**
 * A warning that shows up as an annotation on the GitHub Actions run, and
 * as a plain line anywhere else. Every retry, back-off and give-up goes
 * through here, so a run that hit trouble says so where people look.
 */
export function warn(message: string): void {
  if (process.env["GITHUB_ACTIONS"] === "true") console.log(`::warning title=check-builds::${message}`);
  else console.warn(`warning: ${message}`);
}

// ---------------------------------------------------------------------------
// HTTP with pacing, back-off and a circuit breaker
// ---------------------------------------------------------------------------

export interface ServiceOptions {
  name: string;
  /** Minimum gap between request starts, across all concurrent callers. */
  minIntervalMs: number;
  /** Attempts per request before it is reported inconclusive. */
  maxAttempts?: number;
  /** Ceiling for both the back-off and the slowed-down interval. */
  maxBackoffMs?: number;
  /**
   * After this many requests in a row end inconclusive, the service is
   * switched off for the rest of the run: every later call returns null at
   * once instead of hammering something that is down or blocking us.
   */
  breakAfter?: number;
  /** Statuses that are an answer (returned to the caller) rather than trouble. */
  answers?: ReadonlySet<number>;
  /** Per-attempt timeout. */
  timeoutMs?: number;
}

export interface ServiceDeps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  warn: (message: string) => void;
}

export const realDeps: ServiceDeps = {
  fetch: (input, init) => fetch(input, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  warn,
};

export interface ServiceStats {
  requests: number;
  retries: number;
  /** Requests that ended inconclusive after every attempt. */
  gaveUp: number;
}

/**
 * One remote service, paced and defensive.
 *
 * Pacing: request starts are spaced at least `interval` apart, by handing
 * out start slots, so concurrent callers queue rather than burst.
 *
 * Trouble (429, 408, any 5xx, any status outside `answers`, a network error
 * or a timeout) is retried with exponential back-off, honouring Retry-After.
 * A 429 or 503 also doubles the interval for the rest of the run (up to
 * maxBackoffMs); every answered request eases it back by 10% towards the
 * configured one. Each of those steps is a warning, with the URL and the
 * new pace, so a slow or partial run can be read from its log.
 */
export class HttpService {
  readonly name: string;
  readonly stats: ServiceStats = { requests: 0, retries: 0, gaveUp: 0 };
  private readonly baseIntervalMs: number;
  private intervalMs: number;
  private nextStart = 0;
  private consecutiveFailures = 0;
  private broken = false;
  private readonly maxAttempts: number;
  private readonly maxBackoffMs: number;
  private readonly breakAfter: number;
  private readonly answers: ReadonlySet<number>;
  private readonly timeoutMs: number;

  constructor(
    options: ServiceOptions,
    private readonly deps: ServiceDeps = realDeps,
  ) {
    this.name = options.name;
    this.baseIntervalMs = Math.max(0, options.minIntervalMs);
    this.intervalMs = this.baseIntervalMs;
    this.maxAttempts = options.maxAttempts ?? 4;
    this.maxBackoffMs = options.maxBackoffMs ?? 120_000;
    this.breakAfter = options.breakAfter ?? 5;
    this.answers = options.answers ?? new Set([200, 404]);
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  /** True once the circuit breaker has tripped. */
  get disabled(): boolean {
    return this.broken;
  }

  /** The current gap between requests, after any slow-down. */
  get currentIntervalMs(): number {
    return this.intervalMs;
  }

  /**
   * The response when the service answered (a status in `answers`), or null
   * when it didn't after every attempt: the caller treats null as
   * "inconclusive", never as an answer.
   */
  async request(url: string, init: RequestInit = {}, { countAnswer = true } = {}): Promise<Response | null> {
    if (this.broken) return null;
    let last = "";
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      await this.waitForSlot();
      if (this.broken) return null;
      this.stats.requests++;
      let res: Response | undefined;
      try {
        res = await this.deps.fetch(url, {
          ...init,
          headers: { "User-Agent": USER_AGENT, ...(init.headers ?? {}) },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
      if (res !== undefined && this.answers.has(res.status)) {
        this.onAnswer(countAnswer);
        return res;
      }
      if (res !== undefined) {
        last = `HTTP ${res.status}`;
        // Drain the body so the connection can be reused.
        await res.arrayBuffer().catch(() => undefined);
        if (res.status === 429 || res.status === 503) this.slowDown();
      }
      if (attempt === this.maxAttempts) break;
      this.stats.retries++;
      const wait = this.backoffMs(attempt, res);
      this.deps.warn(
        `${this.name}: ${last} from ${url} (attempt ${attempt}/${this.maxAttempts}); ` +
          `retrying in ${Math.round(wait / 1000)} s, ${this.intervalMs} ms between requests`,
      );
      await this.deps.sleep(wait);
    }
    this.onGiveUp(url, `after ${this.maxAttempts} attempts (${last})`);
    return null;
  }

  /**
   * A 200 response whose JSON passes `isValid`, else undefined. Only a
   * usable body counts as an answer for the circuit breaker: an HTML error
   * or challenge page served with status 200 counts as a failure, so a
   * service that keeps sending one is switched off like one sending 5xx.
   */
  async requestJson(url: string, isValid: (value: unknown) => boolean): Promise<unknown> {
    const res = await this.request(url, { headers: { Accept: "application/json" } }, { countAnswer: false });
    if (res === null) return undefined;
    let problem: string | null = null;
    let value: unknown;
    if (res.status !== 200) {
      problem = `HTTP ${res.status}`;
      await res.arrayBuffer().catch(() => undefined);
    } else {
      try {
        value = await res.json();
        if (!isValid(value)) problem = "unexpected JSON";
      } catch {
        problem = "unreadable JSON";
      }
    }
    if (problem !== null) {
      this.onGiveUp(url, `(${problem})`);
      return undefined;
    }
    this.consecutiveFailures = 0;
    return value;
  }

  private async waitForSlot(): Promise<void> {
    const now = this.deps.now();
    const start = Math.max(now, this.nextStart);
    this.nextStart = start + this.intervalMs;
    if (start > now) await this.deps.sleep(start - now);
  }

  private backoffMs(attempt: number, res: Response | undefined): number {
    const retryAfter = res?.headers.get("retry-after");
    if (retryAfter !== null && retryAfter !== undefined) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(this.maxBackoffMs, seconds * 1000);
      const at = Date.parse(retryAfter);
      if (Number.isFinite(at)) return Math.min(this.maxBackoffMs, Math.max(0, at - this.deps.now()));
    }
    return Math.min(this.maxBackoffMs, 2000 * 2 ** (attempt - 1));
  }

  private slowDown(): void {
    const next = Math.min(this.maxBackoffMs, Math.max(this.intervalMs * 2, 1000));
    if (next !== this.intervalMs) {
      this.intervalMs = next;
      this.deps.warn(`${this.name}: rate limited; slowing to ${this.intervalMs} ms between requests`);
    }
  }

  private onAnswer(resetFailures: boolean): void {
    if (resetFailures) this.consecutiveFailures = 0;
    if (this.intervalMs > this.baseIntervalMs) {
      this.intervalMs = Math.max(this.baseIntervalMs, Math.floor(this.intervalMs * 0.9));
    }
  }

  private onGiveUp(url: string, why: string): void {
    this.stats.gaveUp++;
    this.consecutiveFailures++;
    this.deps.warn(`${this.name}: giving up on ${url} ${why}; left for the next run`);
    if (this.consecutiveFailures >= this.breakAfter && !this.broken) {
      this.broken = true;
      this.deps.warn(
        `${this.name}: ${this.consecutiveFailures} requests in a row failed; not calling it again this run. ` +
          `Everything that needed it stays unchecked and is retried next run.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// The three sources
// ---------------------------------------------------------------------------

/** "present" / "absent" from cache.nixos.org, "unknown" when it didn't answer. */
export async function cachePresence(cache: HttpService, storeHash: string): Promise<"present" | "absent" | "unknown"> {
  const res = await cache.request(`${CACHE_URL}${storeHash}.narinfo`, { method: "HEAD" });
  if (res === null) return "unknown";
  return res.status === 200 ? "present" : "absent";
}

interface HydraBuildSummary {
  id?: unknown;
  finished?: unknown;
  buildstatus?: unknown;
  nixname?: unknown;
}

/**
 * Whether a build named `nixname` can have produced `outPath`. A store path
 * is `<hash>-<derivation name>[-<output>]`, so a different name is a
 * different derivation and its details needn't be fetched. Unknown names
 * can't be ruled out.
 */
export function nameMayMatch(nixname: unknown, outPath: string): boolean {
  if (typeof nixname !== "string" || nixname === "") return true;
  const base = outPath.slice(outPath.lastIndexOf("/") + 1);
  const name = base.slice(base.indexOf("-") + 1);
  return name === nixname || name.startsWith(nixname + "-");
}

interface HydraBuild {
  buildstatus?: unknown;
  buildoutputs?: Record<string, { path?: unknown }>;
}

const isObject = (v: unknown): boolean => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Whether Hydra failed to build exactly `outPath`. "failed" only on the
 * evidence described at the top of this file; "not-failed" when Hydra
 * answered and has no such build; "unknown" when any request needed for the
 * answer went unanswered.
 */
export async function hydraVerdict(
  hydra: HttpService,
  attrPath: string,
  system: string,
  outPath: string,
): Promise<"failed" | "not-failed" | "unknown"> {
  const job = `${attrPath}.${system}`;
  const listUrl =
    `${HYDRA_URL}api/latestbuilds?nr=${HYDRA_BUILDS_PER_JOB}` +
    `&project=${HYDRA_PROJECT}&jobset=${HYDRA_JOBSET}&job=${encodeURIComponent(job)}`;
  const builds = await hydra.requestJson(listUrl, Array.isArray);
  if (!Array.isArray(builds)) return "unknown";

  for (const b of builds as HydraBuildSummary[]) {
    if (b.finished !== 1 || typeof b.buildstatus !== "number" || !FAILED_STATUSES.has(b.buildstatus)) continue;
    if (typeof b.id !== "number" || !nameMayMatch(b.nixname, outPath)) continue;
    const detail = (await hydra.requestJson(`${HYDRA_URL}build/${b.id}`, isObject)) as HydraBuild | undefined;
    // A failed build whose outputs we couldn't read might be ours: no answer.
    if (detail === undefined) return "unknown";
    const paths = Object.values(detail.buildoutputs ?? {}).map((o) => o?.path);
    if (paths.includes(outPath) && typeof detail.buildstatus === "number" && FAILED_STATUSES.has(detail.buildstatus)) {
      return "failed";
    }
  }
  return "not-failed";
}

// ---------------------------------------------------------------------------
// Repair: an earlier build of the same version that Hydra did build
// ---------------------------------------------------------------------------

/** One of a variant's outputs, as variants.outputs stores them. */
export interface VariantOutput {
  name: string;
  path: string;
  default: boolean;
  /**
   * Set on every output of a variant the build checker repaired: its
   * commit_seq is pinned to an earlier commit than its presence ranges
   * suggest, so the web resolver must not move it to a newer shared commit
   * (apps/web/lib/singleHash.ts). The next import that changes the variant
   * rewrites outputs and drops the marker with the pin.
   */
  repaired?: boolean;
}

/**
 * A working store path of the same derivation name (so the same version)
 * from an earlier nixpkgs commit we imported: Hydra built it, the cache has
 * every output, and `nix shell github:NixOS/nixpkgs/<commitHash>#<attr>`
 * gives exactly these paths.
 */
export interface Repair {
  commitSeq: number;
  commitHash: string;
  storeHash: string;
  outputs: VariantOutput[];
  /** The Hydra build it came from, for the log. */
  buildId: number;
}

/** Successful builds of the job tried per failed variant. */
export const REPAIR_BUILDS_PER_JOB = 2;
/** Evaluations of one build looked up, newest first, to find an imported commit. */
export const REPAIR_EVALS_PER_BUILD = 10;

/** The hash part of a store path: `/nix/store/<hash>-<name>`. */
export function storeHashOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.slice(0, base.indexOf("-"));
}

/**
 * The derivation name (`grass-8.5.0`) behind a variant's outputs: the
 * default output's path minus its hash, minus the `-<output>` suffix every
 * output but `out` carries. Null when the outputs don't say.
 */
export function derivationName(outputs: VariantOutput[]): string | null {
  const first = outputs[0];
  if (first === undefined || first.path === "" || first.name === "") return null;
  const base = first.path.slice(first.path.lastIndexOf("/") + 1);
  const name = base.slice(base.indexOf("-") + 1);
  if (first.name === "out") return name;
  const suffix = `-${first.name}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
}

/**
 * The version part of a derivation name, as Nix's `builtins.parseDrvName`
 * splits it: everything after the first `-` not followed by a letter
 * (`grass-8.5.0` → `8.5.0`, `gitwatch` → "", `dotacat-v0.3.0` → "").
 */
export function drvNameVersion(drvName: string): string {
  for (let i = 0; i < drvName.length - 1; i++) {
    if (drvName[i] === "-" && !/[A-Za-z]/.test(drvName[i + 1]!)) return drvName.slice(i + 1);
  }
  return "";
}

interface HydraBuildWithEvals extends HydraBuild {
  jobsetevals?: unknown;
}

/** Decompresses with the system `xz`, which every runner image ships. */
export function xzDecompress(data: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("xz", ["-dc"], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`xz exited ${code}: ${stderr.trim()}`)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(data);
  });
}

export interface StorePathsDeps {
  listReleases: () => Promise<Release[]>;
  releases: HttpService;
  decompress: (data: Uint8Array) => Promise<Buffer>;
  log: Log;
  warn: (message: string) => void;
}

/**
 * Each nixpkgs release's store-paths.xz: the output paths Hydra built for
 * that release. A path listed there is fine with no further request. Any
 * failure here (no listing, no file for an old release, xz missing) just
 * means "no list", and the cache is asked instead.
 *
 * Keeps the last two lists in memory (~30 MB each); candidates arrive
 * grouped by commit, so that's enough.
 */
export class ReleaseStorePaths {
  private releaseList: Promise<Release[] | null> | undefined;
  private readonly lists = new Map<string, Promise<Set<string> | null>>();

  constructor(private readonly deps: StorePathsDeps) {}

  async get(commitHash: string): Promise<Set<string> | null> {
    const releases = await (this.releaseList ??= this.deps.listReleases().catch((err: unknown) => {
      this.deps.warn(`nix-releases: listing failed (${String(err)}); checking every path against the cache instead`);
      return null;
    }));
    if (releases === null) return null;
    let release: Release | undefined;
    for (const r of releases) if (commitHash.startsWith(r.abbrevHash)) release = r;
    if (release === undefined) return null;

    let list = this.lists.get(release.name);
    if (list === undefined) {
      list = this.load(release.name);
      this.lists.set(release.name, list);
      while (this.lists.size > 2) this.lists.delete(this.lists.keys().next().value!);
    }
    return list;
  }

  private async load(name: string): Promise<Set<string> | null> {
    const url = `${NIX_RELEASES_URL}nixpkgs/${name}/store-paths.xz`;
    const res = await this.deps.releases.request(url);
    if (res === null) return null;
    if (res.status !== 200) {
      this.deps.log(`no store-paths.xz for ${name}; checking its paths against the cache`);
      return null;
    }
    try {
      const text = (await this.deps.decompress(new Uint8Array(await res.arrayBuffer()))).toString("utf8");
      const paths = new Set(text.split("\n").filter((l) => l !== ""));
      this.deps.log(`${name}: ${paths.size} built store paths`);
      return paths;
    } catch (err) {
      this.deps.warn(`nix-releases: could not read ${url} (${String(err)}); checking its paths against the cache`);
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// One variant
// ---------------------------------------------------------------------------

export interface CheckRow {
  id: number;
  storeHash: string;
  /** The default output's full store path. */
  outPath: string;
  attrPath: string;
  system: string;
  /** variants.outputs; the first is the default output (outPath). */
  outputs: VariantOutput[];
  /** The commit of the variant's last content change. */
  commitSeq: number;
  commitHash: string;
  committedAt: Date;
  importedAt: Date;
  buildFailedAt: Date | null;
  /**
   * build_checked_at as Postgres printed it when the row was read, so the
   * write can tell whether another check-builds run wrote in between.
   */
  checkedAtText: string | null;
}

/**
 * listed / cached: built. failed: all three conditions hold. not-built:
 * missing from the cache, and Hydra has no failed build of it (unfree, not
 * a Hydra platform, or a job name Hydra doesn't use). pending: like
 * not-built but recent enough that Hydra may still be working on it.
 * not-asked: missing from the cache, in a commit older than Hydra's build
 * list reaches (HYDRA_LOOKBACK_DAYS), so recorded unmarked without asking.
 * inconclusive: a source didn't answer.
 */
export type Outcome = "listed" | "cached" | "failed" | "not-built" | "not-asked" | "pending" | "inconclusive";

export class BuildChecker {
  constructor(
    readonly cache: HttpService,
    readonly hydra: HttpService,
    private readonly storePaths: ReleaseStorePaths | null,
    private readonly now: () => number = Date.now,
    private readonly hydraLookbackDays: number = HYDRA_LOOKBACK_DAYS,
  ) {}

  async check(row: CheckRow): Promise<Outcome> {
    if (row.outPath === "" || row.storeHash === "") return "inconclusive";
    const listed = await this.storePaths?.get(row.commitHash);
    if (listed?.has(row.outPath) === true) return "listed";

    const cached = await cachePresence(this.cache, row.storeHash);
    if (cached === "present") return "cached";
    if (cached === "unknown") return "inconclusive";
    // Already marked and still not built: the mark stands. Hydra's job list
    // only reaches its last few builds, so once newer builds push the
    // failed one out, its silence is not evidence the path was ever built.
    // Only the path turning up (release list or cache) clears a mark.
    if (row.buildFailedAt !== null) return "failed";
    const old = this.now() - row.committedAt.getTime() > this.hydraLookbackDays * 86_400_000;
    if (old) return "not-asked";

    const verdict = await hydraVerdict(this.hydra, row.attrPath, row.system, row.outPath);
    if (verdict === "failed") return "failed";
    if (verdict === "unknown") return "inconclusive";
    const ageMs = this.now() - row.importedAt.getTime();
    return ageMs < PENDING_DAYS * 86_400_000 ? "pending" : "not-built";
  }

  /** Eval id → the nixpkgs revision it evaluated; evals repeat across jobs. */
  private readonly evalRevisions = new Map<number, Promise<string | null>>();

  /**
   * For a variant whose store path failed: the newest earlier build of the
   * same derivation name (same package, same version) that Hydra built and
   * the cache still has, at a commit we imported (`commits`, hash → seq).
   * Null when there is none, or any lookup went unanswered (the row stays
   * marked, and the next re-check of the mark tries again).
   *
   * Hydra's job list only reaches its last few builds, so this finds
   * recent regressions (a version that built, then broke on a rebuild),
   * which are what a new failure usually is.
   */
  async findRepair(row: CheckRow, commits: ReadonlyMap<string, number>): Promise<Repair | null> {
    const drvName = derivationName(row.outputs);
    // The same derivation name means the same version only when the name
    // carries one. For names that don't (`gitwatch`, `dotacat-v0.3.0`,
    // unversioned tools), eval.nix passes the version separately in
    // meta._devboxSearchVersion and every version shares the name, so an
    // older build could pass every check below. Those are never repaired.
    if (drvName === null || drvNameVersion(drvName) === "") return null;
    const job = `${row.attrPath}.${row.system}`;
    const listUrl =
      `${HYDRA_URL}api/latestbuilds?nr=${HYDRA_BUILDS_PER_JOB}` +
      `&project=${HYDRA_PROJECT}&jobset=${HYDRA_JOBSET}&job=${encodeURIComponent(job)}`;
    const builds = await this.hydra.requestJson(listUrl, Array.isArray);
    if (!Array.isArray(builds)) return null;

    const candidates = (builds as HydraBuildSummary[])
      .filter((b) => b.finished === 1 && b.buildstatus === 0 && b.nixname === drvName && typeof b.id === "number")
      .map((b) => b.id as number)
      .sort((a, b) => b - a)
      .slice(0, REPAIR_BUILDS_PER_JOB);

    for (const id of candidates) {
      const detail = (await this.hydra.requestJson(`${HYDRA_URL}build/${id}`, isObject)) as
        | HydraBuildWithEvals
        | undefined;
      if (detail === undefined || detail.buildstatus !== 0) continue;

      // Same outputs, each with a path, none of them the failed one.
      const built = detail.buildoutputs ?? {};
      if (Object.keys(built).length !== row.outputs.length) continue;
      const outputs = row.outputs.map((o): Omit<VariantOutput, "path"> & { path: unknown } => ({
        ...o,
        path: built[o.name]?.path,
        repaired: true,
      }));
      if (!outputs.every((o): o is VariantOutput => typeof o.path === "string" && o.path.startsWith("/nix/store/"))) {
        continue;
      }
      if (outputs[0]!.path === row.outPath) continue;

      let allCached = true;
      for (const o of outputs) {
        if ((await cachePresence(this.cache, storeHashOf(o.path))) !== "present") {
          allCached = false;
          break;
        }
      }
      if (!allCached) continue;

      const evals = Array.isArray(detail.jobsetevals)
        ? (detail.jobsetevals as unknown[]).filter((e): e is number => typeof e === "number").sort((a, b) => b - a)
        : [];
      for (const evalId of evals.slice(0, REPAIR_EVALS_PER_BUILD)) {
        const revision = await this.evalRevision(evalId);
        const seq = revision === null ? undefined : commits.get(revision);
        if (seq !== undefined) {
          return { commitSeq: seq, commitHash: revision!, storeHash: storeHashOf(outputs[0]!.path), outputs, buildId: id };
        }
      }
    }
    return null;
  }

  private evalRevision(evalId: number): Promise<string | null> {
    let revision = this.evalRevisions.get(evalId);
    if (revision === undefined) {
      revision = this.hydra.requestJson(`${HYDRA_URL}eval/${evalId}`, isObject).then((e) => {
        const rev = (e as { jobsetevalinputs?: { nixpkgs?: { revision?: unknown } } } | undefined)?.jobsetevalinputs
          ?.nixpkgs?.revision;
        return typeof rev === "string" && /^[0-9a-f]{40}$/.test(rev) ? rev : null;
      });
      // An unanswered lookup isn't remembered, so a later row can retry it.
      void revision.then((r) => {
        if (r === null) this.evalRevisions.delete(evalId);
      });
      this.evalRevisions.set(evalId, revision);
    }
    return revision;
  }
}

/** Whether an outcome is a verdict to record. The rest leave the row alone. */
export function isVerdict(outcome: Outcome): boolean {
  return outcome !== "pending" && outcome !== "inconclusive";
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export const LOCK_TRY = "SELECT pg_try_advisory_xact_lock(hashtext('devbox-search-index')) AS locked";

const ROW_COLUMNS = `
  va.id, va.commit_seq, va.store_hash, coalesce(va.outputs->0->>'path', '') AS out_path, va.outputs,
  va.attr_path, va.system,
  c.hash AS commit_hash, c.committed_at, c.imported_at, va.build_failed_at,
  va.build_checked_at::text AS checked_at_text
`;

/** $1 days. The lowest seq imported in the last $1 days (int max when none). */
export const WINDOW_START = `
  SELECT coalesce(min(seq), 2147483647) AS seq FROM commits
  WHERE imported_at > now() - make_interval(days => $1)
`;

/**
 * $1 days. The newest seq imported at least $1 days ago (0 when none): the
 * backfill starts there and walks back to the first commit. Younger commits
 * are the index workflow's, whose pending rows need asking again daily.
 */
export const BACKFILL_HEAD = `
  SELECT coalesce(max(seq), 0) AS seq FROM commits
  WHERE imported_at <= now() - make_interval(days => $1)
`;

/**
 * $1 lowest commit_seq, $2/$3 keyset cursor (commit_seq, id), $4 limit.
 * Unchecked rows, newest content first, along variants_build_unchecked_idx.
 * The cursor moves past rows a run leaves unchecked, so a run never asks
 * about the same row twice.
 */
export const UNCHECKED_ROWS = `
  SELECT ${ROW_COLUMNS}
  FROM variants va JOIN commits c ON c.seq = va.commit_seq
  WHERE va.build_checked_at IS NULL AND va.commit_seq >= $1
    AND (va.commit_seq < $2 OR (va.commit_seq = $2 AND va.id > $3))
  ORDER BY va.commit_seq DESC, va.id
  LIMIT $4
`;

/**
 * $1 days, $2 hours, $3 limit. Rows marked failed in the last $1 days whose
 * verdict is older than $2 hours: asked again, so a build Hydra fixes (or
 * a path that turns up in the cache) gets unmarked.
 */
export const RECHECK_ROWS = `
  SELECT ${ROW_COLUMNS}
  FROM variants va JOIN commits c ON c.seq = va.commit_seq
  WHERE va.build_failed_at IS NOT NULL
    AND va.build_failed_at > now() - make_interval(days => $1)
    AND va.build_checked_at < now() - make_interval(hours => $2)
  ORDER BY va.build_failed_at DESC
  LIMIT $3
`;

/**
 * $1 ids, $2 store hashes, $3 failed flags, $4 build_checked_at as read
 * (text, null for never checked). Only where the row is as it was read:
 * the same store path (an import that replaced it has already cleared the
 * row for a fresh check), and no other check-builds run has written since
 * (the hourly backfill and the index workflow's run can overlap, and the
 * one that asked first must not overwrite the newer answer). A skipped row
 * keeps the newer verdict. A row that stays failed keeps the time it was
 * first marked. Returns the ids actually written.
 */
export const WRITE_VERDICTS = `
  UPDATE variants va SET
    build_checked_at = now(),
    build_failed_at = CASE WHEN d.failed THEN coalesce(va.build_failed_at, now()) END
  FROM unnest($1::int[], $2::text[], $3::bool[], $4::text[]) AS d(id, store_hash, failed, checked_at)
  WHERE va.id = d.id AND va.store_hash = d.store_hash
    AND va.build_checked_at::text IS NOT DISTINCT FROM d.checked_at
  RETURNING va.id
`;

/**
 * $1 ids, $2 store hashes as read, $3 build_checked_at as read, $4 new
 * commit seqs, $5 new store hashes, $6 new outputs (jsonb). Points a failed
 * variant at the earlier commit whose build of the same version worked
 * (BuildChecker.findRepair), and records it as checked and not failed.
 * Same guard as WRITE_VERDICTS: only where the row is as it was read.
 *
 * content_hash is deliberately left alone. It is the import's change
 * detector, computed from the newest eval, so the next import of an
 * unchanged (still broken) derivation sees no change and keeps the repair;
 * when nixpkgs changes the package (a fix, or any rebuild) the content
 * differs, the import writes the new store path, and it is checked afresh.
 */
export const REPAIR_VARIANTS = `
  UPDATE variants va SET
    commit_seq = d.commit_seq,
    store_hash = d.new_store_hash,
    outputs = d.outputs::jsonb,
    build_failed_at = NULL,
    build_checked_at = now()
  FROM unnest($1::int[], $2::text[], $3::text[], $4::int[], $5::text[], $6::text[])
    AS d(id, store_hash, checked_at, commit_seq, new_store_hash, outputs)
  WHERE va.id = d.id AND va.store_hash = d.store_hash
    AND va.build_checked_at::text IS NOT DISTINCT FROM d.checked_at
  RETURNING va.id
`;

/** Every imported commit, hash → seq: where a repair may point. */
export const COMMIT_SEQS = `SELECT seq, hash FROM commits`;

/** A verdict to write: failed or not, and for a failed row, its repair if found. */
interface Verdict {
  row: CheckRow;
  failed: boolean;
  repair: Repair | null;
}

export interface BuildCheckDb {
  query<R>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface RunOptions {
  /**
   * "recent": variants whose content changed in commits imported in the
   * last `windowDays` (the index workflow, right after an import).
   * "backfill": every variant from commits imported more than PENDING_DAYS
   * ago, from the newest back to the first (build-check.yml).
   */
  scope?: "recent" | "backfill";
  /** Check variants whose content changed in commits imported this many days back. */
  windowDays: number;
  /** Stop starting new work at this time (ms since epoch). */
  deadline: number;
  batchSize?: number;
  /** Rows checked at once; the services' pacing still applies. */
  concurrency?: number;
  /** Re-check marks younger than this many days. */
  recheckDays?: number;
  /** ...whose last verdict is at least this many hours old. */
  recheckAfterHours?: number;
  /** How long to wait for an import to release the lock between tries. */
  lockRetryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface RunStats {
  scanned: number;
  outcomes: Record<Outcome, number>;
  /** Rows newly marked failed. */
  marked: number;
  /** Rows whose mark was cleared. */
  cleared: number;
  /** Failed rows pointed at an earlier commit whose build of the same version worked. */
  repaired: number;
  /** Rows whose verdict was written. */
  written: number;
  /** Verdicts not written because the row changed after it was read. */
  superseded: number;
  /** Why the run ended before running out of rows, if it did. */
  stoppedEarly: string | null;
}

interface RawRow {
  id: number;
  commit_seq: number;
  store_hash: string;
  out_path: string;
  outputs: VariantOutput[] | string | null;
  attr_path: string;
  system: string;
  commit_hash: string;
  committed_at: Date | string;
  imported_at: Date | string;
  build_failed_at: Date | string | null;
  checked_at_text: string | null;
}

function toCheckRow(r: RawRow): CheckRow {
  return {
    id: r.id,
    storeHash: r.store_hash,
    outPath: r.out_path,
    outputs: (typeof r.outputs === "string" ? (JSON.parse(r.outputs) as VariantOutput[]) : r.outputs) ?? [],
    attrPath: r.attr_path,
    system: r.system,
    commitSeq: r.commit_seq,
    commitHash: r.commit_hash,
    committedAt: new Date(r.committed_at),
    importedAt: new Date(r.imported_at),
    buildFailedAt: r.build_failed_at === null ? null : new Date(r.build_failed_at),
    checkedAtText: r.checked_at_text,
  };
}

function emptyStats(): RunStats {
  return {
    scanned: 0,
    outcomes: { listed: 0, cached: 0, failed: 0, "not-built": 0, "not-asked": 0, pending: 0, inconclusive: 0 },
    marked: 0,
    cleared: 0,
    repaired: 0,
    written: 0,
    superseded: 0,
    stoppedEarly: null,
  };
}

/**
 * Re-checks recent marks, then works through unchecked variants in scope
 * from the newest commit back, until it runs out of rows or time. Everything it leaves undone is still unchecked in the database, so
 * the next run carries on from there.
 */
export async function runBuildCheck(
  db: BuildCheckDb,
  checker: BuildChecker,
  options: RunOptions,
  log: Log = console.log,
): Promise<RunStats> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realDeps.sleep;
  const batchSize = options.batchSize ?? 200;
  const concurrency = options.concurrency ?? 8;
  const stats = emptyStats();

  const stop = (): string | null => {
    if (now() >= options.deadline) return "time budget used up";
    if (checker.cache.disabled) return "cache.nixos.org stopped answering";
    return null;
  };

  // Where a repair may point: every imported commit, hash → seq. Loaded
  // once; a commit imported during the run just isn't a candidate yet.
  let commits: Map<string, number> | undefined;
  const commitSeqs = async (): Promise<Map<string, number>> =>
    (commits ??= new Map(
      (await db.query<{ seq: number; hash: string }>(COMMIT_SEQS)).rows.map((r) => [r.hash, Number(r.seq)]),
    ));

  /**
   * Checks a batch and writes what it found. No row starts once the
   * deadline has passed: those are left for the next run, and the rows
   * already checked are still written. A failed row gets a repair if Hydra
   * has an earlier working build of the same version (findRepair). False
   * when the run should stop.
   */
  async function checkBatch(rows: CheckRow[]): Promise<boolean> {
    const outcomes = new Array<Outcome | undefined>(rows.length);
    const repairs = new Array<Repair | null>(rows.length).fill(null);
    const known = await commitSeqs();
    let next = 0;
    let late = false;
    const worker = async () => {
      while (next < rows.length) {
        if (now() >= options.deadline) {
          late = true;
          return;
        }
        const i = next++;
        const outcome = await checker.check(rows[i]!);
        outcomes[i] = outcome;
        if (outcome === "failed" && !checker.hydra.disabled) repairs[i] = await checker.findRepair(rows[i]!, known);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));

    const verdicts: Verdict[] = [];
    rows.forEach((row, i) => {
      const outcome = outcomes[i];
      if (outcome === undefined) return;
      stats.scanned++;
      stats.outcomes[outcome]++;
      if (!isVerdict(outcome)) return;
      verdicts.push({ row, failed: outcome === "failed", repair: repairs[i] ?? null });
    });
    return (await write(verdicts)) && !late;
  }

  /** Counts and logs the changes a write actually made. */
  function record(verdicts: Verdict[], writtenIds: Set<number>): void {
    for (const { row, failed, repair } of verdicts) {
      if (!writtenIds.has(row.id)) {
        stats.superseded++;
        continue;
      }
      stats.written++;
      if (repair !== null) {
        stats.repaired++;
        if (row.buildFailedAt === null) log(`build failed: ${row.attrPath} on ${row.system} (${row.outPath})`);
        log(
          `repaired: ${row.attrPath} on ${row.system} now points at ${repair.commitHash.slice(0, 12)} ` +
            `(${repair.outputs[0]!.path}, Hydra build ${repair.buildId}) instead of ${row.outPath}`,
        );
        continue;
      }
      if (failed && row.buildFailedAt === null) {
        stats.marked++;
        log(`build failed: ${row.attrPath} on ${row.system} (${row.outPath})`);
      }
      if (!failed && row.buildFailedAt !== null) {
        stats.cleared++;
        log(`no longer failed: ${row.attrPath} on ${row.system} (${row.outPath})`);
      }
    }
  }

  /** False when the deadline passed while an import held the lock. */
  async function write(verdicts: Verdict[]): Promise<boolean> {
    if (verdicts.length === 0) return true;
    const plain = verdicts.filter((v) => v.repair === null);
    const repaired = verdicts.filter((v) => v.repair !== null);
    for (;;) {
      await db.query("BEGIN");
      try {
        const lock = await db.query<{ locked: boolean }>(LOCK_TRY);
        if (lock.rows[0]?.locked !== true) {
          await db.query("ROLLBACK");
          if (now() >= options.deadline) {
            warn(`an import held the index lock past the time budget; ${verdicts.length} verdicts not written, rechecked next run`);
            return false;
          }
          log("an import holds the index lock; waiting to write");
          await sleep(options.lockRetryMs ?? 30_000);
          continue;
        }
        const ids: number[] = [];
        if (plain.length > 0) {
          const written = await db.query<{ id: number }>(WRITE_VERDICTS, [
            plain.map((v) => v.row.id),
            plain.map((v) => v.row.storeHash),
            plain.map((v) => v.failed),
            plain.map((v) => v.row.checkedAtText),
          ]);
          ids.push(...written.rows.map((r) => Number(r.id)));
        }
        if (repaired.length > 0) {
          const written = await db.query<{ id: number }>(REPAIR_VARIANTS, [
            repaired.map((v) => v.row.id),
            repaired.map((v) => v.row.storeHash),
            repaired.map((v) => v.row.checkedAtText),
            repaired.map((v) => v.repair!.commitSeq),
            repaired.map((v) => v.repair!.storeHash),
            repaired.map((v) => JSON.stringify(v.repair!.outputs)),
          ]);
          ids.push(...written.rows.map((r) => Number(r.id)));
        }
        await db.query("COMMIT");
        record(verdicts, new Set(ids));
        return true;
      } catch (err) {
        await db.query("ROLLBACK").catch(() => undefined);
        throw err;
      }
    }
  }

  // 1. Marks that may have been fixed. A handful of rows.
  const recheck = await db.query<RawRow>(RECHECK_ROWS, [
    options.recheckDays ?? 14,
    options.recheckAfterHours ?? 12,
    1000,
  ]);
  if (recheck.rows.length > 0) {
    log(`re-checking ${recheck.rows.length} variants marked failed`);
    const all = recheck.rows.map(toCheckRow);
    for (let i = 0; i < all.length; i += batchSize) {
      if (!(await checkBatch(all.slice(i, i + batchSize)))) {
        stats.stoppedEarly = "time budget used up";
        warn(`stopped early (${stats.stoppedEarly}) after ${stats.scanned} variants; the rest stay unchecked for the next run`);
        return stats;
      }
    }
  }

  // 2. Unchecked rows in scope, newest first. The cursor starts just above
  // the newest commit in scope; an id of int max excludes that seq itself.
  const INT_MAX = 2147483647;
  let lowest: number;
  let cursor: { seq: number; id: number };
  if (options.scope === "backfill") {
    const head = (await db.query<{ seq: number }>(BACKFILL_HEAD, [PENDING_DAYS])).rows[0]?.seq ?? 0;
    lowest = 0;
    cursor = { seq: head + 1, id: INT_MAX };
    log(`backfill: unchecked variants from commit seq ${head} back to the first`);
  } else {
    lowest = (await db.query<{ seq: number }>(WINDOW_START, [options.windowDays])).rows[0]?.seq ?? INT_MAX;
    cursor = { seq: INT_MAX, id: INT_MAX };
  }
  for (;;) {
    const reason = stop();
    if (reason !== null) {
      stats.stoppedEarly = reason;
      break;
    }
    const batch = await db.query<RawRow>(UNCHECKED_ROWS, [lowest, cursor.seq, cursor.id, batchSize]);
    if (batch.rows.length === 0) break;
    const lastRow = batch.rows[batch.rows.length - 1]!;
    cursor = { seq: lastRow.commit_seq, id: lastRow.id };
    if (!(await checkBatch(batch.rows.map(toCheckRow)))) {
      stats.stoppedEarly = "time budget used up";
      break;
    }
  }

  if (stats.stoppedEarly !== null) {
    warn(`stopped early (${stats.stoppedEarly}) after ${stats.scanned} variants; the rest stay unchecked for the next run`);
  }
  return stats;
}

/** The run's counts as a markdown table, for the job summary. */
export function summarize(stats: RunStats, services: HttpService[]): string {
  const lines = [
    "## Build check",
    "",
    "| outcome | variants |",
    "|---|---|",
    `| in the release's built paths | ${stats.outcomes.listed} |`,
    `| on cache.nixos.org | ${stats.outcomes.cached} |`,
    `| **build failed on Hydra** | ${stats.outcomes.failed} |`,
    `| not built by Hydra (unfree, unsupported, …) | ${stats.outcomes["not-built"]} |`,
    `| not cached, too old to ask Hydra | ${stats.outcomes["not-asked"]} |`,
    `| not built yet, asked again next run | ${stats.outcomes.pending} |`,
    `| inconclusive, asked again next run | ${stats.outcomes.inconclusive} |`,
    "",
    `Newly marked failed: ${stats.marked}. Marks cleared: ${stats.cleared}. ` +
      `Repaired (pointed at an earlier working build of the same version): ${stats.repaired}. ` +
      `Verdicts written: ${stats.written}.` +
      (stats.superseded > 0 ? ` Skipped (changed by another run or an import meanwhile): ${stats.superseded}.` : ""),
    "",
    "| service | requests | retries | gave up | pace at end |",
    "|---|---|---|---|---|",
    ...services.map(
      (s) =>
        `| ${s.name} | ${s.stats.requests} | ${s.stats.retries} | ${s.stats.gaveUp} | ` +
        `${s.disabled ? "switched off" : `${s.currentIntervalMs} ms`} |`,
    ),
  ];
  if (stats.stoppedEarly !== null) lines.push("", `Stopped early: ${stats.stoppedEarly}.`);
  return lines.join("\n") + "\n";
}

/** Speeds for the three services. */
export interface Pace {
  cacheIntervalMs: number;
  hydraIntervalMs: number;
}

export const DEFAULT_PACE: Pace = { cacheIntervalMs: 20, hydraIntervalMs: 1000 };

/**
 * DEFAULT_PACE scaled by BUILD_CHECK_SPEED: 0.25 is a quarter of the
 * default request rate to Hydra and the cache (4 s between Hydra
 * requests), 2 is twice it. Unset or empty means 1. The knob for when a
 * run's warnings show rate limiting: set the repository variable
 * BUILD_CHECK_SPEED, or the dispatch input, lower.
 */
export function paceFromEnv(env: NodeJS.ProcessEnv = process.env): Pace {
  const raw = env["BUILD_CHECK_SPEED"];
  if (raw === undefined || raw.trim() === "") return DEFAULT_PACE;
  const speed = Number(raw);
  if (!Number.isFinite(speed) || speed <= 0 || speed > 10) {
    throw new Error(`BUILD_CHECK_SPEED must be a number above 0 and at most 10, got ${JSON.stringify(raw)}`);
  }
  return {
    cacheIntervalMs: Math.round(DEFAULT_PACE.cacheIntervalMs / speed),
    hydraIntervalMs: Math.round(DEFAULT_PACE.hydraIntervalMs / speed),
  };
}

/** The production wiring: real fetch, the release bucket, system xz. */
export function createChecker(pace: Pace = DEFAULT_PACE, log: Log = console.log): BuildChecker {
  const cache = new HttpService({ name: "cache.nixos.org", minIntervalMs: pace.cacheIntervalMs });
  const hydra = new HttpService({ name: "hydra.nixos.org", minIntervalMs: pace.hydraIntervalMs });
  const releases = new HttpService({ name: "nix-releases", minIntervalMs: 0, timeoutMs: 300_000 });
  const storePaths = new ReleaseStorePaths({
    listReleases: () => listUnstableReleases(),
    releases,
    decompress: xzDecompress,
    log,
    warn,
  });
  return new BuildChecker(cache, hydra, storePaths);
}
