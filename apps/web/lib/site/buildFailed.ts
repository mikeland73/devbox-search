/**
 * How a release that failed to build on Hydra is shown. `build_failed` on a
 * release means any platform failed (render.ts); the per-platform flags say
 * which, and a partial failure names them so a reader on another system
 * can see the version is fine for them.
 */

import type { V2Release } from "../render";
import { esc } from "./format";

/** The systems this release failed to build on. */
export function failedSystems(release: V2Release): string[] {
  return release.platforms.filter((p) => p.build_failed).map((p) => p.system);
}

/** A badge for a release row or heading; empty when nothing failed. */
export function buildFailedBadge(release: V2Release): string {
  if (!release.build_failed) return "";
  const systems = failedSystems(release);
  const everywhere = systems.length === release.platforms.length;
  const title = `Hydra failed to build ${everywhere ? "this version" : `this version on ${systems.join(", ")}`}; it is not in the binary cache`;
  const label = everywhere ? "build failed" : `build failed: ${systems.join(", ")}`;
  return `<span class="badge broken" title="${esc(title)}">${esc(label)}</span>`;
}

/** One sentence for a warning box: what failed, and what that means. */
export function buildFailedNote(release: V2Release): string {
  const systems = failedSystems(release);
  const where =
    systems.length === release.platforms.length
      ? "on every system it exists on"
      : `on ${systems.map((s) => `<code>${esc(s)}</code>`).join(", ")}`;
  return `<b>Build failed</b> ${where}: nixpkgs’ Hydra could not build ${esc(release.version)}, so it is not in the binary cache and installing it means building it from source, which fails the same way.`;
}
