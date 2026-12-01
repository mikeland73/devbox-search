import { describe, expect, test } from "vitest";
import fc from "fast-check";
import {
  compareVersions,
  compareSortKeys,
  isPrerelease,
  parseLaxSemver,
  parseSemver,
  prerelease,
  sortKey,
} from "./version.js";

/**
 * Comparator vectors, checked in both directions and, where the version
 * starts with a digit, with and without a "v" prefix.
 */
const cases: Array<[string, string, number]> = [
  // Semver-shaped.
  ["1.0.0", "1.0.0", 0],
  ["1.0.0", "2.0.0", -1],
  ["1", "2", -1],
  ["1", "2.0.0", -1],
  ["1.0.0", "2", -1],
  ["0.0.1", "1", -1],
  ["0.0.1-alpha", "1", -1],
  ["1", "1.0-prerelease", -1],
  ["1", "1.0", -1], // trailing zeros are significant (Nix: "1" < "1.0")

  // Python-shaped.
  ["1", "01", 0],
  ["1a", "1b", -1],
  ["1a", "1pre", -1],
  ["1a", "1foo", -1],
  ["1a", "1", -1], // a trailing prerelease tag sorts below the bare release
  ["1a", "1.0a", -1], // tag < numeric at position 2
  ["1.0.0a", "1.0.0b", -1],
  ["1.0.0b", "1.0.0rc", -1],
  ["1.0.0rc", "1.2.0rc", -1],
  ["3.11.0a2", "3.11.0a4", -1],
  ["3.11.0-a2", "3.11.0-a4", -1],
  ["3.11.0-a2", "3.11.0-b2", -1],

  // Neither.
  ["abc", "abc", 0],
  ["ab", "abc", -1],
  ["a.1", "a.11", -1],
  ["a.b", "a.1", -1], // numbers sort above letters
  ["a.b.c", "a.b", -1], // "c" is a prerelease tag
];

function check(v: string, w: string, want: number) {
  // `want || 0` avoids -0 (from negating a zero expectation) failing Object.is.
  expect(compareVersions(v, w), `compare(${JSON.stringify(v)}, ${JSON.stringify(w)})`).toBe(want || 0);
}

describe("compareVersions", () => {
  test("vectors", () => {
    for (const [v, w, want] of cases) {
      // Every combination of v/no-v prefixes, in both directions. Prefixing
      // only applies where the version starts with a digit: "v" is stripped
      // only when a digit follows it.
      const vForms = /^[0-9]/.test(v) ? [v, "v" + v] : [v];
      const wForms = /^[0-9]/.test(w) ? [w, "v" + w] : [w];
      for (const vf of vForms) {
        for (const wf of wForms) {
          check(vf, wf, want);
          if (v !== w) check(wf, vf, -want);
        }
      }
    }
  });

  test("Nix-style ordering", () => {
    // From the Nix manual's compareVersions examples (which agree with the
    // clean order except where prerelease tags apply).
    check("1.0", "2.3", -1);
    check("2.1", "2.3", -1);
    check("2.3", "2.3", 0);
    check("2.5", "2.3", 1);
    check("3.1", "2.3", 1);
    check("2.3.1", "2.3", 1);
    check("2.3.1", "2.3a", 1);
    check("2.3pre1", "2.3", -1);
    check("2.3pre3", "2.3pre12", -1);
    check("2.3a", "2.3c", -1);
    // Divergence from Nix (which special-cases "pre" below everything):
    // known tags compare lexicographically, so "c" < "pre".
    check("2.3pre1", "2.3c", 1);
    check("2.3pre1", "2.3q", -1);
    // Divergence from Nix: known prerelease tags sort below release.
    check("2.3a", "2.3", -1);
    // But unknown alpha components sort above, as in Nix.
    check("2.3q", "2.3", 1);
  });

  test("semver-style prerelease ordering", () => {
    check("1.0.0-alpha", "1.0.0", -1);
    check("1.0.0-alpha", "1.0.0-alpha.1", -1);
    check("1.0.0-alpha", "1.0.0-beta", -1);
    check("1.0.0-beta", "1.0.0-rc.1", -1);
    check("1.0.0-rc.1", "1.0.0", -1);
    check("1.0.0", "1.0.1", -1);
  });

  test("real-world nixpkgs version shapes", () => {
    check("2024-01-05", "2024-1-6", -1); // date versions, mixed zero padding
    // A date snapshot compares above any numeric release; this is by
    // design (the order is a total order over strings, and mod_python's
    // 2022-10-18 really is newer than its 3.5.0). Which one `latest` returns
    // is decided from nixpkgs history in apps/web/lib/search.ts, not here
    // (#44: go-font 2.010, age 1.3.2 and alejandra 4.0.0 are all "older"
    // than their snapshots by this comparator).
    check("2.010", "2017-03-30", -1);
    check("1.3.2", "2020-03-25", -1);
    check("4.0.0", "2022-02-12", -1);
    check("1.1.1w", "1.1.1v", 1); // openssl patch letters
    check("0.0.0+date=2023-01-13", "0.0.0+date=2023-01-14", -1);
    check("5.15.108", "6.1.25", -1);
    check("unstable-2023-04-01", "unstable-2023-04-02", -1);
    check("v1.2.3", "1.2.3", 0); // leading v is insignificant
    check("1.0", "1.0.0", -1); // more components sorts later
  });
});

describe("sortKey", () => {
  test("bytewise order matches compareVersions on hand-picked versions", () => {
    const versions = [
      "",
      "0.0.1-alpha",
      "1",
      "01",
      "1.0",
      "1.0.0",
      "2.3pre1",
      "2.3a",
      "2.3",
      "2.3q",
      "2.3.1",
      "3.11.0a2",
      "3.11.0-a4",
      "3.11.0",
      "1.1.1w",
      "2024-01-05",
      "unstable-2023-04-01",
      "v2.0.0",
      "20240105",
    ];
    for (const v of versions) {
      for (const w of versions) {
        expect(
          compareSortKeys(sortKey(v), sortKey(w)),
          `sortKey order for (${JSON.stringify(v)}, ${JSON.stringify(w)})`,
        ).toBe(compareVersions(v, w));
      }
    }
  });

  test("property: sort key order is exactly comparator order", () => {
    const versionish = fc.oneof(
      fc.string(),
      fc.string({ unit: "binary" }),
      fc.stringMatching(/^v?[0-9]{1,4}(\.[0-9]{1,4}){0,3}(-?(a|b|c|rc|alpha|beta|pre|preview|q|dev)[0-9]{0,3})?$/),
    );
    fc.assert(
      fc.property(versionish, versionish, (v, w) => {
        expect(compareSortKeys(sortKey(v), sortKey(w))).toBe(compareVersions(v, w));
      }),
      { numRuns: 5000 },
    );
  });

  test("property: comparator is transitive and antisymmetric (total order)", () => {
    // Total order follows from the bytewise key equivalence, but check the
    // comparator directly on triples as documentation.
    const versionish = fc.stringMatching(/^v?[0-9]{1,3}(\.[0-9]{1,3}){0,3}[a-z]{0,5}[0-9]{0,2}$/);
    fc.assert(
      fc.property(versionish, versionish, versionish, (a, b, c) => {
        // Written as a sum rather than `toBe(-cmp(b, a))`: when a == b both
        // sides are 0, and `toBe` (Object.is) distinguishes -0 from +0.
        expect(compareVersions(a, b) + compareVersions(b, a)).toBe(0);
        if (compareVersions(a, b) <= 0 && compareVersions(b, c) <= 0) {
          expect(compareVersions(a, c)).toBeLessThanOrEqual(0);
        }
      }),
      { numRuns: 5000 },
    );
  });
});

describe("prerelease", () => {
  test('"v"-prefixed lax semver', () => {
    expect(prerelease("v2.1.0-pre")).toBe("pre");
    expect(prerelease("v2.1.0-pre+meta")).toBe("pre");
    expect(prerelease("v27.0.0-alpha.0.2.0")).toBe("alpha.0.2.0");
    expect(prerelease("v1.2.3")).toBe("");
    expect(prerelease("v1")).toBe("");
  });

  test("PEP 440 pre-release and dev segments", () => {
    expect(prerelease("3.11.0a2")).toBe("a2");
    expect(prerelease("3.11.0-a2")).toBe("a2");
    expect(prerelease("1.0.0rc1")).toBe("rc1");
    expect(prerelease("1.0-rc.1")).toBe("rc.1");
    expect(prerelease("1.5.0-RC.1")).toBe("rc.1");
    expect(prerelease("1.1.1a")).toBe("a"); // openssl-style patch letter reads as a tag
    expect(prerelease("1.0a1.dev2")).toBe("a1");
    expect(prerelease("1.0.0.dev1")).toBe("dev1");
    expect(prerelease("0.9.dev0")).toBe("dev0");
    expect(prerelease("2.1-dev")).toBe("dev");
    expect(prerelease("2.1.DEV3")).toBe("dev3");
    expect(prerelease("1.0.post1.dev2")).toBe("dev2");
    expect(prerelease("1.0.0-dev")).toBe("dev");
  });

  test("strict semver whose prerelease starts with a known tag", () => {
    // nodejs_27: the shape that resolved nodejs@latest to an alpha.
    expect(prerelease("27.0.0-alpha.0.2.0")).toBe("alpha.0.2.0");
    expect(prerelease("27.0.0-alpha.0.1.1")).toBe("alpha.0.1.1");
    expect(prerelease("2.0.0-beta1.2")).toBe("beta1.2");
    expect(prerelease("1.0.0-rc.1.x-y")).toBe("rc.1.x-y");
    expect(prerelease("1.0.0-ALPHA.1.2+build.5")).toBe("ALPHA.1.2");
    expect(prerelease("1.0.0-preview.3.1")).toBe("preview.3.1");
    expect(prerelease("1.0.0-dev.1")).toBe("dev.1");
  });

  test("trailing prerelease words", () => {
    expect(prerelease("foo-alpha")).toBe("alpha");
    expect(prerelease("foo-rc")).toBe("rc");
  });

  test("releases, including nixpkgs suffixes that are not prereleases", () => {
    for (const v of [
      "1.2.3",
      "26.13.1",
      "0.9.0-unstable-2025-10-03", // snapshot newer than 0.9.0
      "unstable-2023-04-01",
      "4.0.0-1", // packaging revision
      "2.3.1-r2",
      "3.2.0-nightly",
      "0.20.1-git",
      "1.0.0-alphax", // a tag must be followed by digits, a dot or the end
      "1.0.0-devel",
      "1.0.0-developer",
      "1.1.1w", // "w" is not a tag
      "2024-01-05", // parses as release + post-release
      "abc",
    ]) {
      expect(prerelease(v), v).toBe("");
      expect(isPrerelease(v), v).toBe(false);
    }
  });

  test("isPrerelease", () => {
    expect(isPrerelease("3.11.0a2")).toBe(true);
    expect(isPrerelease("3.11.0")).toBe(false);
  });
});

describe("parseLaxSemver", () => {
  test('requires "v", allows partial versions, and checks identifiers', () => {
    expect(parseLaxSemver("v1")).toEqual({ major: 1, minor: 0, patch: 0, prerelease: "", build: "" });
    expect(parseLaxSemver("v1.2")).toEqual({ major: 1, minor: 2, patch: 0, prerelease: "", build: "" });
    expect(parseLaxSemver("v1.2.3-rc.1+build.5")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: "rc.1",
      build: "build.5",
    });
    expect(parseLaxSemver("1.2.3")).toBeNull(); // no leading v
    expect(parseLaxSemver("v01.2.3")).toBeNull(); // leading zero
    expect(parseLaxSemver("v1.2.3-01")).toBeNull(); // numeric identifier leading zero
    expect(parseLaxSemver("v1.2.3-")).toBeNull();
    expect(parseLaxSemver("v1.2.3+")).toBeNull();
    expect(parseLaxSemver("v1.2.3-rc..1")).toBeNull();
    expect(parseLaxSemver("v1.2.3.4")).toBeNull();
  });
});

describe("parseSemver", () => {
  test("strict SemVer 2.0.0 with optional v", () => {
    expect(parseSemver("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: "" });
    expect(parseSemver("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: "" });
    expect(parseSemver("1.2.3-rc.1")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: "rc.1" });
    expect(parseSemver("1.2.3+build")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: "" });
    expect(parseSemver("1.2")).toBeNull(); // partial versions are not semver
    expect(parseSemver("1.02.3")).toBeNull(); // leading zero
    expect(parseSemver("2024-01-05")).toBeNull();
    expect(parseSemver("1.2.3-01")).toBeNull();
    expect(parseSemver("1.1.1w")).toBeNull();
  });
});
