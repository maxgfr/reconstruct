import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Inventory } from "./types.js";

/** One feature PRD of the tree, as the semantic ledgers see it. */
export interface PrdUnit {
  slug: string;
  prd: string;
  /** The inventory feature it was scaffolded from; absent for a PRD the author split out or renamed. */
  feature?: Inventory["features"][number];
}

/** Every `features/<slug>/` holding a PRD.md, at any depth, sorted. Symlinked directories are never followed. */
function prdSlugs(outDir: string): string[] {
  const out: string[] = [];
  const visit = (rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(outDir, "features", rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) visit(rel ? `${rel}/${e.name}` : e.name);
      else if (rel && e.name === "PRD.md") out.push(rel);
    }
  };
  visit("");
  return out.sort();
}

/**
 * The feature PRDs a tree really holds: the inventory's features in build
 * order, then every other PRD on disk.
 *
 * The method asks the author to split and rename the path-based features, and
 * the inventory does not follow. Walking the inventory alone left those PRDs out
 * of `--review`, `--verify` and the final gate while the bundles shipped them:
 * an invented requirement in a split-out PRD was never offered to anyone.
 */
export function prdUnits(outDir: string, inv: Inventory): PrdUnit[] {
  const features = new Map((inv.features ?? []).map((f) => [f.slug, f]));
  const units: PrdUnit[] = [];
  for (const slug of new Set([...features.keys(), ...prdSlugs(outDir)])) {
    try {
      const feature = features.get(slug);
      units.push({ slug, prd: readFileSync(join(outDir, "features", slug, "PRD.md"), "utf8"), ...(feature ? { feature } : {}) });
    } catch {
      // a feature merged into a neighbour has no PRD of its own (`--check` names it)
    }
  }
  return units;
}
