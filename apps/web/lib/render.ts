/**
 * Response builders, ported line-by-line from the Go handlers
 * (internal/api/handler.go, resolve.go, legacy/handler.go, legacy/types.go).
 *
 * The response shapes are frozen: shipped devbox CLIs parse them. The two
 * things that most easily break compatibility are handled centrally here:
 *
 *   - Go's `omitempty` omits zero values ENTIRELY. It never emits null,
 *     false, "" or [] for an omitempty field. {@link omitEmpty} reproduces
 *     that; anything not marked omitempty in the Go struct is always present.
 *   - Timestamps: v1 uses unix seconds (a number), v2 uses RFC 3339 WITHOUT
 *     fractional seconds.
 */

import type { ResultPackage } from "./search";

/**
 * Drops keys whose values Go would have omitted under `omitempty`:
 * undefined, null, "", false, 0, and empty arrays. Nested objects are left
 * alone (Go omitempty does not recurse into structs).
 */
export function omitEmpty<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    if (value === "" || value === false || value === 0) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out as Partial<T>;
}

/** RFC 3339 without fractional seconds, as Go's time.Time marshals here. */
export function rfc3339(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Unix seconds, as the v1 API's last_updated. */
export function unixSeconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

// ---------------------------------------------------------------------------
// Grouping (port of nixpkgs.Group)
// ---------------------------------------------------------------------------

/**
 * Groups *consecutive* runs of packages sharing a key, preserving order.
 * Faithful port of Go's Group: it does not sort, so a key that recurs
 * non-consecutively produces multiple groups — behavior the response shapes
 * depend on.
 */
export function group<T>(items: T[], key: (item: T) => string): T[][] {
  if (items.length === 0) return [];
  const groups: T[][] = [];
  let start = 0;
  let current = key(items[0]!);
  for (const [i, item] of items.entries()) {
    const k = key(item);
    if (k === current) continue;
    groups.push(items.slice(start, i));
    start = i;
    current = k;
  }
  groups.push(items.slice(start));
  return groups;
}

export const byName = (p: ResultPackage): string => p.name;
export const byVersion = (p: ResultPackage): string => p.version;
export const bySystem = (p: ResultPackage): string => p.system;

// ---------------------------------------------------------------------------
// v2 responses
// ---------------------------------------------------------------------------

/**
 * The v2 shapes, as TypeScript. These are the JSON contract (openapi.yaml
 * is the source of truth for it), written out here so the pages in
 * lib/site can render the same objects the API serves without re-deriving
 * anything or casting. Optional fields are the ones Go omitted.
 */
export interface V2Output {
  name?: string;
  path?: string;
  default?: boolean;
}

export interface V2ResolveSystem {
  flake_installable: { ref: { type: string; owner: string; repo: string; rev: string }; attr_path: string };
  last_updated: string;
  outputs?: V2Output[];
}

export interface V2Resolve {
  name: string;
  version: string;
  summary: string;
  systems: Record<string, V2ResolveSystem>;
}

export interface V2SearchResult {
  name: string;
  summary: string;
  last_updated: string;
  version: string;
  attribute_path: string;
  systems: string[];
  releases?: Array<{ version: string; systems: string[] }>;
}

export interface V2Search {
  query: string;
  total_results: number;
  results: V2SearchResult[];
}

export interface V2Platform {
  arch: string;
  os: string;
  system: string;
  attribute_path: string;
  commit_hash: string;
  date: string;
  outputs: V2Output[];
  broken: boolean;
  build_failed: boolean;
  insecure: boolean;
}

export interface V2Release {
  version: string;
  last_updated: string;
  platforms: V2Platform[];
  platforms_summary: string;
  outputs_summary: string;
  prerelease: boolean;
  broken: boolean;
  build_failed: boolean;
  insecure: boolean;
}

export interface V2Pkg {
  name: string;
  summary: string;
  description: string;
  homepage_url: string;
  license: string;
  attribute_paths: string[];
  releases: V2Release[];
}

/**
 * /v2/resolve. `outputs` is omitempty; everything else is always present.
 *
 * Sanctioned change #2 (single-hash resolution) is applied by the caller
 * choosing one commit for all systems; the shape is unchanged either way.
 */
export function renderV2Resolve(pkgs: ResultPackage[]): V2Resolve {
  const systems: Record<string, V2ResolveSystem> = {};
  for (const pkg of pkgs) {
    // There can be more than one attribute path per name+version+system.
    // Always use the first (rows arrive sorted by attribute path).
    if (systems[pkg.system] !== undefined) continue;
    systems[pkg.system] = {
      flake_installable: {
        ref: { type: "github", owner: "NixOS", repo: "nixpkgs", rev: pkg.commitHash },
        attr_path: pkg.attrPath,
      },
      last_updated: rfc3339(pkg.lastUpdated),
      ...(pkg.outputs.length > 0 ? { outputs: pkg.outputs.map(renderOutput) } : {}),
    };
  }
  return {
    name: pkgs[0]!.name,
    version: pkgs[0]!.version,
    summary: pkgs[0]!.summary,
    systems,
  };
}

/** nixpkgs.Output with omitempty on every field. */
function renderOutput(o: { name: string; path: string; default: boolean }): V2Output {
  return omitEmpty({ name: o.name, path: o.path, default: o.default });
}

/**
 * /v2/search.
 *
 * `version`, `attribute_path` and `systems` describe the release the row
 * already is (the searcher returns one row per package, at its `latest`);
 * they were added so a result can be acted on without a second request.
 * Adding fields is safe for shipped CLIs: Go's encoding/json ignores
 * unknown ones, and nothing that was here moved or changed meaning.
 */
export function renderV2Search(query: string, pkgs: ResultPackage[]): V2Search {
  return {
    query,
    total_results: pkgs.length,
    results: pkgs.map((p) => ({
      name: p.name,
      summary: p.summary,
      last_updated: rfc3339(p.lastUpdated),
      version: p.version,
      attribute_path: p.attrPath,
      systems: p.versionSystems ?? [p.system],
      ...(p.releases === undefined ? {} : { releases: p.releases }),
    })),
  };
}

/** /v2/pkg. */
export function renderV2Pkg(pkgs: ResultPackage[]): V2Pkg {
  const releases: V2Release[] = group(pkgs, byVersion).map((groupPkgs) => {
    const platforms: V2Platform[] = [];
    let lastUpdated = new Date(0);
    // Failures count from every attribute path on a system, not just the one
    // shown, because hasBuildFailure (search.ts) skips the version on any.
    const failedOn = new Set(groupPkgs.filter((p) => p.buildFailed).map((p) => p.system));
    for (const pkg of groupPkgs) {
      const { arch, os } = archOs(pkg.system);
      // More than one package per system is possible when a package has
      // multiple attribute paths; only the first is used.
      if (platforms.some((p) => p.arch === arch && p.os === os)) continue;
      if (pkg.lastUpdated > lastUpdated) lastUpdated = pkg.lastUpdated;
      platforms.push({
        arch,
        os,
        system: pkg.system,
        attribute_path: pkg.attrPath,
        commit_hash: pkg.commitHash,
        date: rfc3339(pkg.lastUpdated),
        outputs: pkg.outputs.map(renderOutput),
        broken: pkg.broken,
        build_failed: failedOn.has(pkg.system),
        insecure: pkg.insecure,
      });
    }
    return {
      version: groupPkgs[0]!.version,
      last_updated: rfc3339(lastUpdated),
      platforms,
      platforms_summary: summarizePlatforms(groupPkgs),
      outputs_summary: summarizeOutputs(groupPkgs),
      prerelease: groupPkgs[0]!.prerelease,
      // A release is only called broken when nixpkgs marks it broken
      // *everywhere* it exists. `broken` is a per-variant fact, and a
      // version that still builds on some system is not a broken release;
      // which systems those are is in `platforms`.
      broken: groupPkgs.every((p) => p.broken),
      // Unlike `broken`, any one system is enough: resolution picks one
      // version for every system, so it skips a version that failed to
      // build anywhere (search.ts, hasBuildFailure). Same rows as
      // `platforms`: the first attribute path per system.
      build_failed: platforms.some((p) => p.build_failed),
      insecure: groupPkgs.every((p) => p.insecure),
    };
  });

  return {
    name: pkgs[0]!.name,
    summary: pkgs[0]!.summary,
    description: pkgs[0]!.description,
    homepage_url: pkgs[0]!.homepage,
    license: pkgs[0]!.license,
    // Every attribute path that yields this package, across all of its
    // versions and systems — the names it can be asked for by.
    attribute_paths: [...new Set(pkgs.map((p) => p.attrPath))].sort(),
    releases,
  };
}

function archOs(system: string): { arch: string; os: string } {
  switch (system) {
    case "x86_64-linux":
      return { arch: "x86-64", os: "Linux" };
    case "x86_64-darwin":
      return { arch: "x86-64", os: "macOS" };
    case "aarch64-linux":
      return { arch: "arm64", os: "Linux" };
    case "aarch64-darwin":
      return { arch: "arm64", os: "macOS" };
    default:
      // Go leaves both empty for unknown systems.
      return { arch: "", os: "" };
  }
}

/**
 * Summarizes supported platforms for display, e.g.
 * "Linux and macOS (Intel only)". Port of summarizePlatforms.
 */
export function summarizePlatforms(pkgs: ResultPackage[]): string {
  let aarch64Darwin = false;
  let x86_64Darwin = false;
  let linux = false;
  for (const pkg of pkgs) {
    switch (pkg.system) {
      case "aarch64-darwin":
        aarch64Darwin = true;
        break;
      case "x86_64-darwin":
        x86_64Darwin = true;
        break;
      case "aarch64-linux":
      case "x86_64-linux":
        linux = true;
        break;
    }
  }

  const platforms: string[] = [];
  if (linux) platforms.push("Linux");
  if (aarch64Darwin && x86_64Darwin) platforms.push("macOS");
  else if (aarch64Darwin) platforms.push("macOS (Apple Silicon only)");
  else if (x86_64Darwin) platforms.push("macOS (Intel only)");

  if (platforms.length === 1) return platforms[0]!;
  if (platforms.length === 2) return platforms[0] + " and " + platforms[1];
  return "";
}

/**
 * Summarizes outputs for display, e.g. "out, bin, debug (Linux only)".
 * Port of summarizeOutputs, including the rule that an all-default set is
 * summarized as "" (nothing worth telling the user).
 */
export function summarizeOutputs(pkgs: ResultPackage[]): string {
  const byOutputName = new Map<string, Map<string, { default: boolean }>>();
  for (const pkg of pkgs) {
    for (const out of pkg.outputs) {
      let bySystem = byOutputName.get(out.name);
      if (bySystem === undefined) {
        bySystem = new Map();
        byOutputName.set(out.name, bySystem);
      }
      bySystem.set(pkg.system, { default: out.default });
    }
  }

  const unique = [...byOutputName].map(([name, systems]) => {
    let linux = false;
    let darwin = false;
    let isDefault = false;
    for (const [system, out] of systems) {
      const os = system.split("-")[1] ?? "";
      linux ||= os === "linux";
      darwin ||= os === "darwin";
      isDefault ||= out.default;
    }
    return { name, linux, darwin, default: isDefault };
  });
  unique.sort((a, b) => {
    if (a.default !== b.default) return a.default ? -1 : 1; // defaults first
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  let allDefault = true;
  const summary = unique.map((out) => {
    allDefault &&= out.default;
    if (out.darwin && out.linux) return out.name;
    if (out.darwin) return out.name + " (macOS only)";
    if (out.linux) return out.name + " (Linux only)";
    return "";
  });

  // Don't show the outputs if they're all installed by default anyway.
  if (allDefault) return "";
  return summary.join(", ");
}

// ---------------------------------------------------------------------------
// v1 (legacy) responses
// ---------------------------------------------------------------------------

/** Platforms devbox supports; others are filtered from v1 responses. */
function supportedPlatform(p: string): boolean {
  return p === "aarch64-darwin" || p === "aarch64-linux" || p === "x86_64-darwin" || p === "x86_64-linux";
}

/** legacy packageInfo, every field omitempty. */
function renderPackageInfo(pkg: ResultPackage, opts: { withSystem: boolean; group?: ResultPackage[] }): unknown {
  const base: Record<string, unknown> = {
    commit_hash: pkg.commitHash,
    last_updated: unixSeconds(pkg.lastUpdated),
    version: pkg.version,
    platforms: pkg.platforms.filter(supportedPlatform),
    summary: pkg.summary,
    description: pkg.description,
    homepage: pkg.homepage,
    license: pkg.license,
  };
  if (opts.withSystem) {
    base["system"] = pkg.system;
    base["store_hash"] = pkg.storeHash;
    base["store_name"] = pkg.storeName;
    base["store_version"] = pkg.storeVersion;
    base["meta_name"] = pkg.metaName;
    base["meta_version"] = pkg.metaVersion;
    base["attr_paths"] = opts.group!.map((p) => p.attrPath);
    const programs = opts.group!.filter((p) => p.program !== "").map((p) => p.program);
    base["programs"] = programs;
    base["broken"] = pkg.broken;
    base["insecure"] = pkg.insecure;
  }
  return omitEmpty(base);
}

/**
 * legacy packageVersion list: one entry per version, each with a per-system
 * map. Port of pkgsToLegacyPackageVersions.
 */
export function renderLegacyVersions(pkgs: ResultPackage[]): unknown[] {
  return group(pkgs, byVersion).map((versionGroup) => {
    const first = versionGroup[0]!;
    const systems: Record<string, unknown> = {};
    for (const systemGroup of group(versionGroup, bySystem)) {
      systems[systemGroup[0]!.system] = renderPackageInfo(systemGroup[0]!, {
        withSystem: true,
        group: systemGroup,
      });
    }
    return {
      ...omitEmpty({
        commit_hash: first.commitHash,
        last_updated: unixSeconds(first.lastUpdated),
        version: first.version,
        platforms: first.platforms.filter(supportedPlatform),
        summary: first.summary,
        description: first.description,
        homepage: first.homepage,
        license: first.license,
      }),
      // `name` is NOT omitempty in the Go struct.
      name: first.name,
      ...(Object.keys(systems).length > 0 ? { systems } : {}),
    };
  });
}

/** /v1/search. */
export function renderV1Search(pkgs: ResultPackage[]): unknown {
  const packages = group(pkgs, byName).map((nameGroup) => {
    const versions = renderLegacyVersions(nameGroup);
    return {
      name: nameGroup[0]!.name,
      num_versions: versions.length,
      ...(versions.length > 0 ? { versions } : {}),
    };
  });
  return {
    num_results: packages.length,
    ...(packages.length > 0 ? { packages } : {}),
  };
}
