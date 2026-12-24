import { posix } from "node:path";
import type { Artifact, GenerationInfo, Inventory, Options } from "../types.js";
import { closesFence, type Fence, fenceOpen, rebaseLinks } from "./markdown.js";

/** A line that could be the *content* of a setext heading (plain prose). */
function isSetextContent(s: string): boolean {
  const t = s.trim();
  return t !== "" && !/^[#>\-*+|=]/.test(t) && !/^\d+[.)]/.test(t);
}

/**
 * Shift every heading in a markdown string down by `by` levels, capped at h6, so
 * an embedded document folds under the bundle's own headings. Handles:
 *  - ATX headings (`## x`), with the standard ≤3-space indent (4-space-indented
 *    `#` lines are code per CommonMark and left alone),
 *  - setext H1 (`Title` underlined with `===`) → converted to ATX so it can't
 *    leak a second top-level H1 into the single-H1 bundle (the ambiguous `---`
 *    underline is left as-is to avoid clashing with thematic breaks),
 *  - fenced code blocks (``` / ~~~) and a leading YAML/TOML front-matter block,
 *    both passed through verbatim so a `#` inside them is never demoted.
 */
export function demoteHeadings(md: string, by = 1): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let i = 0;

  // Leading front matter (--- … --- or +++ … +++): copy through verbatim.
  const fm = lines[0]?.match(/^(---|\+\+\+)\s*$/);
  if (fm) {
    out.push(lines[0] as string);
    i = 1;
    while (i < lines.length && (lines[i] as string).trim() !== fm[1]) out.push(lines[i++] as string);
    if (i < lines.length) out.push(lines[i++] as string); // closing fence
  }

  let fence: Fence | null = null;
  // Index in `out` of the last line that belongs to a fenced block (its
  // opener, content or closer): never the content of a setext heading.
  let lastCode = -1;
  for (; i < lines.length; i++) {
    const line = lines[i] as string;
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      out.push(line);
      lastCode = out.length - 1;
      continue;
    }
    fence = fenceOpen(line);
    if (fence !== null) {
      out.push(line);
      lastCode = out.length - 1;
      continue;
    }
    // setext H1: a `===` underline directly under a plain-text line.
    if (/^\s{0,3}=+\s*$/.test(line) && out.length && out.length - 1 !== lastCode && isSetextContent(out[out.length - 1] as string)) {
      const level = Math.min(6, 1 + by);
      out[out.length - 1] = `${"#".repeat(level)} ${(out[out.length - 1] as string).trim()}`;
      continue; // drop the underline
    }
    const h = line.match(/^(\s{0,3})(#{1,6})(\s[^\n]*)?$/);
    if (h?.[2]) {
      const hashes = "#".repeat(Math.min(6, h[2].length + by));
      out.push(`${h[1] ?? ""}${hashes}${h[3] ?? ""}`);
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

function generationOf(inv: Inventory, opts: Options): GenerationInfo {
  return (
    inv.generation ?? {
      mode: opts.mode,
      level: opts.level,
      fidelity: opts.fidelity,
      granularity: opts.granularity,
    }
  );
}

function metaLine(inv: Inventory, opts: Options): string {
  const g = generationOf(inv, opts);
  return `> Generated with \`${inv.generatedWith}\` · mode \`${g.mode}\` · level \`${g.level}\` · fidelity \`${g.fidelity}\``;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/\.md$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

interface Section {
  relPath: string;
  title: string;
  anchor: string;
}

/** The relPaths the bundle must never inline (it would duplicate or recurse). */
const BUNDLE_EXCLUDE = new Set(["inventory.json", "SUMMARY.md", "RECONSTRUCTION.md", "FEATURES.md", "SPECS.md"]);

/** Ordered sections of the merged document, built from what the tree contains. */
function orderedSections(artifacts: Artifact[], inv: Inventory): Section[] {
  const have = new Set(artifacts.map((a) => a.relPath));
  const sections: Section[] = [];
  const push = (relPath: string, title: string, anchor: string) => {
    if (have.has(relPath)) sections.push({ relPath, title, anchor });
  };

  push("00-overview/PRD.md", "Overview", "overview");
  push("architecture/ARCHITECTURE.md", "Architecture", "architecture");
  push("architecture/INTERFACES.md", "Interfaces", "interfaces");
  push("architecture/DATA-MODEL.md", "Data model", "data-model");
  push("architecture/DESIGN-SYSTEM.md", "Design system", "design-system");
  push("architecture/diagram.md", "Diagram", "diagram");
  for (const f of inv.features) {
    push(`features/${f.slug}/PRD.md`, f.name, `feature-${f.slug}`);
  }
  push("REBUILD.md", "Build order", "build-order");

  // Any other markdown not already placed and not excluded, appended sorted.
  const placed = new Set(sections.map((s) => s.relPath));
  const extra = artifacts
    .map((a) => a.relPath)
    .filter((p) => p.endsWith(".md") && !placed.has(p) && !BUNDLE_EXCLUDE.has(p))
    .sort();
  for (const relPath of extra) {
    sections.push({ relPath, title: relPath.replace(/\.md$/, ""), anchor: slugify(relPath) });
  }
  return sections;
}

interface MergeVariant {
  /** Suffix after `# <repo> — ` in the bundle title. */
  heading: string;
  /** Intro sentence under the title. */
  intro: string;
  /** Strip each document's `## Source material` (embedded code) section. */
  stripSource: boolean;
}

/** Shared core for the whole-tree bundles (`mergeArtifacts` / `mergeSpecs`). */
function mergeTree(artifacts: Artifact[], inv: Inventory, opts: Options, variant: MergeVariant): string {
  const byPath = new Map(artifacts.map((a) => [a.relPath, a.content]));
  const sections = orderedSections(artifacts, inv);

  const parts: string[] = [];
  parts.push(`# ${inv.repoName} — ${variant.heading}`);
  parts.push("");
  parts.push(metaLine(inv, opts));
  parts.push("");
  parts.push(variant.intro);
  parts.push("");
  parts.push("## Contents");
  parts.push("");
  for (const s of sections) parts.push(`- [${s.title}](#${s.anchor})`);

  for (const s of sections) {
    const raw = rebaseLinks(byPath.get(s.relPath) ?? "", posix.dirname(s.relPath));
    const content = variant.stripSource ? stripSourceMaterial(raw) : raw;
    parts.push("");
    parts.push("---");
    parts.push("");
    parts.push(`<a id="${s.anchor}"></a>`);
    parts.push("");
    parts.push(demoteHeadings(content).trimEnd());
  }

  return parts.join("\n") + "\n";
}

/**
 * Bundle the whole reconstruction tree into a single, coherent markdown
 * document: one H1 title, a metadata line, a linked table of contents, then
 * every document (overview → architecture → features → build order) with its
 * headings demoted one level so the result reads as one file.
 */
export function mergeArtifacts(artifacts: Artifact[], inv: Inventory, opts: Options): string {
  return mergeTree(artifacts, inv, opts, {
    heading: "Reconstruction",
    intro: "Single-file bundle of the full reconstruction. Each section below is one document from the reconstruction tree.",
    stripSource: false,
  });
}

/**
 * Remove the `## Source material` section (the embedded source code) from a
 * feature PRD, leaving the spec prose. The section runs from its `## Source
 * material` heading to the next `##` heading (or end of file); fenced code
 * blocks inside it are tracked so a `##` line *within* embedded code never ends
 * the section early.
 */
export function stripSourceMaterial(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let skipping = false;
  let fence: Fence | null = null;
  for (const line of lines) {
    if (skipping) {
      if (fence !== null) {
        if (closesFence(line, fence)) fence = null;
        continue;
      }
      fence = fenceOpen(line); // opening fence inside the stripped section
      if (fence !== null) continue;
      if (/^##\s/.test(line))
        skipping = false; // next section heading ends the skip
      else continue;
    }
    if (!skipping && /^##\s+Source material\b/i.test(line)) {
      skipping = true;
      continue;
    }
    out.push(line);
  }
  return (
    out
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd() + "\n"
  );
}

/**
 * Bundle only the feature PRDs — the product functionality — into a single
 * markdown document, in build order, each feature's headings demoted one level
 * so the result reads as one file. Excludes the overview, architecture, and
 * build-order docs; for the whole tree use `mergeArtifacts` (`RECONSTRUCTION.md`).
 */
export function mergeFeatures(artifacts: Artifact[], inv: Inventory, opts: Options): string {
  const byPath = new Map(artifacts.map((a) => [a.relPath, a.content]));
  const have = new Set(artifacts.map((a) => a.relPath));
  const sections: Section[] = [];
  for (const f of inv.features) {
    const relPath = `features/${f.slug}/PRD.md`;
    if (have.has(relPath)) sections.push({ relPath, title: f.name, anchor: `feature-${f.slug}` });
  }
  // PRDs the author split out or renamed are not in the inventory; they are features all the same.
  const listed = new Set(sections.map((s) => s.relPath));
  for (const relPath of [...have].filter((p) => /^features\/.+\/PRD\.md$/.test(p) && !listed.has(p)).sort()) {
    const slug = relPath.slice("features/".length, -"/PRD.md".length);
    sections.push({ relPath, title: slug, anchor: `feature-${slugify(slug)}` });
  }

  const parts: string[] = [];
  parts.push(`# ${inv.repoName} — Features`);
  parts.push("");
  parts.push(metaLine(inv, opts));
  parts.push("");
  parts.push(
    "Single-file bundle of every feature PRD (the product functionality), in build order. " +
      "For the full reconstruction — architecture, interfaces, data model, build order — see `RECONSTRUCTION.md`.",
  );
  parts.push("");
  parts.push("## Contents");
  parts.push("");
  if (sections.length === 0) parts.push("_No features detected._");
  for (const s of sections) parts.push(`- [${s.title}](#${s.anchor})`);

  for (const s of sections) {
    const content = rebaseLinks(byPath.get(s.relPath) ?? "", posix.dirname(s.relPath));
    parts.push("");
    parts.push("---");
    parts.push("");
    parts.push(`<a id="${s.anchor}"></a>`);
    parts.push("");
    parts.push(demoteHeadings(content).trimEnd());
  }

  return parts.join("\n") + "\n";
}

/**
 * The implement-from spec: the whole reconstruction tree (overview, architecture
 * — interfaces & data model —, every feature PRD, build order) bundled like
 * `mergeArtifacts`, but with each document's `## Source material` section (the
 * embedded original source code) stripped. Self-sufficient — it carries the data
 * model and interface contracts the feature PRDs reference — yet code-free, so it
 * is the file you hand an agent to (re)implement the project from. For the same
 * tree *with* the original source, use `mergeArtifacts` (`RECONSTRUCTION.md`).
 */
export function mergeSpecs(artifacts: Artifact[], inv: Inventory, opts: Options): string {
  return mergeTree(artifacts, inv, opts, {
    heading: "Specs",
    intro:
      "Single-file **specification** to (re)build this project from: overview, architecture " +
      "(interfaces & data model), every feature PRD, and the build order — with the embedded " +
      "original source code (`## Source material`) stripped. Self-sufficient and code-free, so " +
      "an agent can implement from it directly. For the same tree *with* the original source, " +
      "see `RECONSTRUCTION.md`.",
    stripSource: true,
  });
}

/**
 * A one-page digest of the reconstruction, derived deterministically from the
 * inventory: stack, libraries, size, features in build order, interface/data
 * counts, locales, unknowns, and next steps.
 */
export function summarize(inv: Inventory, opts: Options): string {
  // A greenfield inventory carries no files/lines/routes by construction — its
  // surface is the pre-filled plan (operations/entities/enums), so the digest
  // counts those instead of reporting a misleading "0 files · 0 lines" plan.
  const isScratch = generationOf(inv, opts).mode === "scratch";
  const lines: string[] = [];
  lines.push(`# ${inv.repoName} — reconstruction summary`);
  lines.push("");
  lines.push(metaLine(inv, opts));
  lines.push("");

  lines.push("## Project");
  const frameworks = inv.stack.frameworks.length ? `${inv.stack.primaryLanguage} · ${inv.stack.frameworks.join(", ")}` : inv.stack.primaryLanguage;
  lines.push(`- **Stack:** ${frameworks}`);
  lines.push(`- **Notable libraries:** ${inv.stack.libraries.length ? inv.stack.libraries.join(", ") : "—"}`);
  if (isScratch) {
    lines.push(`- **Surface:** ${inv.interfaces?.length ?? 0} operation(s) · ${inv.dataModel?.length ?? 0} entit(y/ies) · ${inv.enums?.length ?? 0} enum(s)`);
  } else {
    lines.push(`- **Size:** ${inv.fileCount} files · ${inv.totalLines} lines`);
  }
  if (inv.stack.packageManagers.length) {
    lines.push(`- **Package manager(s):** ${inv.stack.packageManagers.join(", ")}`);
  }
  if (inv.runtime?.node) lines.push(`- **Runtime:** Node ${inv.runtime.node}`);
  if (inv.i18n) {
    lines.push(`- **Locales:** ${inv.i18n.locales.join(", ")} (${inv.i18n.locales.length})`);
  }
  if (isScratch) {
    lines.push(`- **Operations:** ${inv.interfaces?.length ?? 0} · **Features:** ${inv.features.length}`);
  } else {
    lines.push(`- **Routes:** ${inv.routes.length} · **Features:** ${inv.features.length}`);
  }
  if (inv.workspaces?.length) {
    const names = inv.workspaces.map((w) => `\`${w.name}\`${w.dependsOn?.length ? ` → ${w.dependsOn.map((d) => `\`${d}\``).join(", ")}` : ""}`).join(" · ");
    lines.push(`- **Monorepo:** ${inv.workspaces.length} workspace(s) — ${names}`);
  }
  lines.push("");

  lines.push("## Features (build order)");
  if (inv.features.length === 0) {
    lines.push("_No features detected._");
  } else {
    inv.features.forEach((f, i) => {
      const desc = f.description ? ` — ${f.description}` : "";
      const scope = isScratch ? `${f.interfaces?.length ?? 0} operation(s) · ${f.entities?.length ?? 0} entit(y/ies)` : `${f.files.length} file(s)`;
      lines.push(`${i + 1}. **${f.name}**${desc} → \`features/${f.slug}/PRD.md\` (${scope})`);
    });
  }
  lines.push("");

  lines.push("## Interface & data surface");
  if (isScratch) {
    lines.push(`- Operations (pre-filled from the plan): ${inv.interfaces?.length ?? 0}`);
    lines.push(`- Entities (pre-filled from the plan): ${inv.dataModel?.length ?? 0}`);
    lines.push(`- Enums (full member lists): ${inv.enums?.length ?? 0}`);
  } else {
    lines.push(`- Routes resolved: ${inv.routes.length}`);
    lines.push(`- Route candidates to verify: ${inv.hints.routeCandidates.length}`);
    lines.push(`- API candidates (RPC / GraphQL / gRPC / OpenAPI): ${inv.hints.apiCandidates.length}`);
    lines.push(`- Schema / data-model candidates: ${inv.hints.schemaCandidates.length}`);
  }
  lines.push("");

  lines.push("## Unknowns to resolve");
  if (inv.unknowns.length === 0) {
    lines.push("_None — the engine resolved everything it looks for._");
  } else {
    for (const u of inv.unknowns) lines.push(`- ${u}`);
  }
  lines.push("");

  lines.push("## Next steps");
  lines.push(
    "Open `REBUILD.md` for the dependency-ordered build order and validation checklist, then feed each `features/<slug>/PRD.md` to an agent, using `data/` and `source/` as ground truth.",
  );
  lines.push("");

  return lines.join("\n");
}
