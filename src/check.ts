import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { sha256Hex, staleEvidence } from "./evidence.js";
import { fencedLines, isSectionHeading } from "./prd/markdown.js";
import { foldUnknowns } from "./unknowns.js";
import { hasUI } from "./design.js";
import type { Inventory } from "./types.js";
import { prdUnits } from "./units.js";
import { unverifiableLines } from "./verify.js";

export interface CheckResult {
  errors: string[];
  warnings: string[];
}

/** Required documents every reconstruction tree must carry. */
const REQUIRED_DOCS = ["REBUILD.md", "00-overview/PRD.md", "architecture/ARCHITECTURE.md", "architecture/INTERFACES.md", "architecture/DATA-MODEL.md"];

/** The spine every feature PRD must keep after enrichment. */
const FEATURE_SPINE = ["## Functional requirements", "## Acceptance criteria", "## Definition of done"];

// Top-level directories that hold copied ground truth or original source — never
// scanned for scaffolding, since they legitimately contain arbitrary text.
// `orchestration` holds the artifacts `--orchestrate` emits (contracts, runbook,
// subagent scratch), regenerated deterministically from the worklists — harness
// plumbing, not spec prose. Deeper down the same names are features: a
// `features/data/` PRD is spec like any other.
const SKIP_ROOT_DIRS = new Set(["data", "source", "orchestration"]);
const SKIP_DIRS = new Set(["node_modules", ".git"]);

interface Doc {
  rel: string;
  content: string;
}

function collectMarkdown(dir: string, base = dir): Doc[] {
  const out: Doc[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      // A symlinked directory is never descended: a link back up the tree
      // would recurse forever, and one pointing outside isn't the tree.
      if (SKIP_DIRS.has(name) || (dir === base && SKIP_ROOT_DIRS.has(name)) || lstatSync(full).isSymbolicLink()) continue;
      out.push(...collectMarkdown(full, base));
    } else if (name.endsWith(".md")) {
      out.push({ rel: relative(base, full).split("\\").join("/"), content: readFileSync(full, "utf8") });
    }
  }
  return out;
}

/**
 * Flag unresolved scaffolding in a set of docs. Scans PROSE only — code
 * spans/blocks AND quoted examples are stripped, because both a 🧠 and the words
 * "fill this in" legitimately appear in code or quotes (a Definition-of-done line
 * naming the callout marker inside backticks, embedded source under
 * "## Source material", or a PRD that documents the gate and quotes the
 * placeholder). A real callout is always the bare `> 🧠 …` blockquote. The 🧠 and
 * placeholder scans use the SAME stripped prose so a quoted example is exempted
 * symmetrically. Shared by the reconstruction gate and the brainstorm-only gate.
 */
function scanScaffolding(docs: Doc[], errors: string[]): void {
  for (const d of docs) {
    const prose = stripQuotes(stripCode(d.content));
    const callouts = prose.split("🧠").length - 1;
    if (callouts > 0) {
      errors.push(`${d.rel}: ${callouts} unresolved \`🧠\` agent callout(s) — resolve them exhaustively and delete the callout`);
    }
    if (/fill this in/i.test(prose)) {
      errors.push(`${d.rel}: contains unresolved "fill this in" placeholder text`);
    }
  }
}

/** Gather every file path (relative to the first `dir`) under a directory tree. */
function fileNames(dir: string, base = dir): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!lstatSync(full).isSymbolicLink()) out.push(...fileNames(full, base));
    } else out.push(relative(base, full).split("\\").join("/"));
  }
  return out;
}

/**
 * Statically verify that a reconstruction output tree is *buildable*: no
 * unresolved scaffolding remains, the contract spine (architecture docs +
 * feature PRDs) is filled, every entity/operation a feature references is
 * documented, and every declared locale is covered. Mode-agnostic — it reads
 * the generated tree + `inventory.json`, so it works whether the tree came from
 * the code path or the scratch path.
 */
export function checkOutput(outDir: string, opts: { repo?: string } = {}): CheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const invPath = join(outDir, "inventory.json");
  if (!existsSync(invPath)) {
    // A brainstorm-only directory (a BRAINSTORM.md with no reconstruction) is
    // still gatable on the scaffolding scan alone: unresolved 🧠 callouts or
    // "fill this in" mean the brainstorm isn't finished. Everything else (the
    // required-docs / spine / contract checks) needs an inventory, so skip them.
    if (existsSync(join(outDir, "BRAINSTORM.md"))) {
      scanScaffolding(collectMarkdown(outDir), errors);
      return { errors, warnings };
    }
    errors.push(`no inventory.json in ${outDir} — not a reconstruction output (run the analyzer first)`);
    return { errors, warnings };
  }
  let inv: Inventory;
  try {
    inv = JSON.parse(readFileSync(invPath, "utf8")) as Inventory;
  } catch (e) {
    errors.push(`inventory.json is not valid JSON: ${(e as Error).message}`);
    return { errors, warnings };
  }

  const docs = collectMarkdown(outDir);
  const byRel = new Map(docs.map((d) => [d.rel, d]));
  // Exact tree paths only: a suffix match let `features/x/REBUILD.md` (or a
  // nested sub-tree's architecture/) satisfy the root's required documents.
  const findDoc = (rel: string): Doc | undefined => byRel.get(rel);

  // 1. Required structure.
  for (const req of REQUIRED_DOCS) {
    if (!findDoc(req)) errors.push(`missing required document: ${req}`);
  }

  // 2. Unresolved scaffolding — the #1 cause of an unbuildable PRD is an
  //    architecture doc or feature spec left as a 🧠 skeleton.
  scanScaffolding(docs, errors);

  // 3. Reference integrity: every entity/operation a feature references must be
  //    documented in the architecture docs. (Inventory carries these on the
  //    scratch path; on the code path the agent fills the docs by hand and the
  //    scaffolding scan above is the primary gate.)
  // Undefined = missing (reported above); an empty document is there, and must fail.
  const dataModelDoc = findDoc("architecture/DATA-MODEL.md")?.content;
  const interfacesDoc = findDoc("architecture/INTERFACES.md")?.content;

  const referencedEntities = new Set<string>();
  // A hand-edited inventory may carry anything: only string names are references.
  const names = (xs: unknown[]): string[] => xs.filter((x): x is string => typeof x === "string" && x !== "");
  for (const e of names((inv.dataModel ?? []).map((x) => x?.entity))) referencedEntities.add(e);
  for (const f of inv.features ?? []) for (const e of names(f?.entities ?? [])) referencedEntities.add(e);
  if (dataModelDoc !== undefined) {
    for (const e of referencedEntities) {
      if (!documents(dataModelDoc, e)) {
        errors.push(`architecture/DATA-MODEL.md does not document entity \`${e}\` referenced by the plan/features`);
      }
    }
  }

  const referencedOps = new Set<string>();
  for (const i of names((inv.interfaces ?? []).map((x) => x?.path))) referencedOps.add(i);
  for (const f of inv.features ?? []) for (const i of names(f?.interfaces ?? [])) referencedOps.add(i);
  if (interfacesDoc !== undefined) {
    for (const op of referencedOps) {
      if (!documents(interfacesDoc, op)) {
        errors.push(`architecture/INTERFACES.md does not document operation \`${op}\` referenced by the plan/features`);
      }
    }
  }

  // 3b. Link integrity (warning): every relative link resolves inside the tree.
  warnings.push(...brokenLinks(outDir, docs));

  // 3b'. Source citations: a `path:line` the original never had is a fabricated
  //      reference, wherever the PRD writes it. Needs the walked files, so the
  //      greenfield path (no source) has nothing to compare against.
  if (inv.files?.length) {
    const cited = badCitations(docs, inv.files);
    errors.push(...cited.errors);
    warnings.push(...cited.warnings);
  }

  // 3b''. PRD coverage: a feature whose PRD is gone, and requirements written
  //       where `--verify` does not look.
  const units = prdUnits(outDir, inv);
  const present = new Set(units.map((u) => u.slug));
  for (const f of inv.features ?? []) {
    if (typeof f?.slug === "string" && !present.has(f.slug)) {
      warnings.push(`features/${f.slug}/PRD.md: no such document — if the feature was merged or renamed, check that another PRD covers its source files`);
    }
  }
  for (const u of units) {
    const lines = unverifiableLines(u.prd);
    if (lines.length) {
      const first = (lines[0] as string).slice(0, 80);
      warnings.push(
        `features/${u.slug}/PRD.md: ${lines.length} line(s) under the requirement headings are not list items of at least two words, so --verify never offers them (first: ${first})`,
      );
    }
  }

  // 3c. Evidence freshness (warning, only when the original repo is named): a
  //     cited file whose content hash moved means the PRD describes code that
  //     no longer exists in that form.
  if (opts.repo && !isDirectory(opts.repo)) {
    // A mistyped path used to read as "every cited file is gone".
    errors.push(`--repo is not a directory: ${opts.repo} — evidence freshness was not checked`);
  } else if (opts.repo && inv.evidence?.length) {
    const repo = opts.repo;
    const cache = new Map<string, string | null>();
    const hashOf = (file: string): string | null => {
      if (!cache.has(file)) {
        try {
          cache.set(file, sha256Hex(readFileSync(join(repo, file))).slice(0, 16));
        } catch {
          cache.set(file, null);
        }
      }
      return cache.get(file) ?? null;
    };
    for (const s of staleEvidence(inv.evidence, hashOf)) {
      warnings.push(`stale evidence ${s.id} (${s.subject}): ${s.file} — ${s.reason}; re-run the analyzer and re-verify`);
    }
  }

  // 4. Feature PRD spine — enrichment must keep the demanding sections, and the
  //    sections must carry content (a spine of bare headings is not a PRD).
  for (const d of docs) {
    if (!d.rel.includes("features/") || !d.rel.endsWith("PRD.md")) continue;
    for (const h of FEATURE_SPINE) {
      if (!d.content.split(/\r?\n/).some((l) => isSectionHeading(l, h))) {
        errors.push(`${d.rel}: missing required section "${h}"`);
      } else if (!sectionHasContent(d.content, h)) {
        // A heading whose body is empty (or only its scaffold callout) is not a
        // filled PRD section — the auto-generated DoD/Routes/Source elsewhere in
        // the doc must not mask an unwritten requirements/criteria section.
        errors.push(`${d.rel}: section "${h}" has no content — fill it (a heading alone is not a PRD section)`);
      }
    }
  }

  // 5. Contract substance — the decisive gate on the code path, where the
  //    inventory carries no dataModel/interfaces so the reference checks above are
  //    vacuous. An architecture doc emptied of its contract (no callouts left, but
  //    no entities/operations either) must still fail: a hollow tree is not buildable.
  if (dataModelDoc !== undefined && !declaresEntities(dataModelDoc)) {
    errors.push("architecture/DATA-MODEL.md declares no entities — the data model is empty; fill it before the tree is buildable");
  }
  if (interfacesDoc !== undefined && !declaresOperations(interfacesDoc)) {
    errors.push("architecture/INTERFACES.md declares no operations — the interface surface is empty; enumerate it before the tree is buildable");
  }

  // 5b. Design-system contract — CONDITIONAL on UI presence and WARNING-only. A
  //     backend / CLI / library has no design system; demanding the doc there
  //     would be a false failure. An *un-enriched* DESIGN-SYSTEM.md still hard-
  //     fails via the 🧠-callout scan above; this only catches an enriched-but-
  //     emptied one, and only when the inventory actually shows a UI surface.
  if (hasUI(inv)) {
    const ds = findDoc("architecture/DESIGN-SYSTEM.md");
    if (!ds) {
      warnings.push(
        "architecture/DESIGN-SYSTEM.md is missing but UI was detected — capture the visual contract (tokens, theming, typography, components, a11y).",
      );
    } else if (!declaresDesignSystem(stripSection(stripMetaTable(ds.content), "Design-system source files"))) {
      warnings.push("architecture/DESIGN-SYSTEM.md captures no tokens/components — fill the design-system contract for a faithful visual rebuild.");
    }
  }

  // 5. i18n locale coverage (warning): every declared locale should have a
  //    messages file under data/translations/ OR appear in the message catalog.
  if (inv.i18n?.locales?.length) {
    const transDir = join(outDir, "data", "translations");
    const names = existsSync(transDir) ? fileNames(transDir) : [];
    const catalog =
      (findDoc("architecture/ARCHITECTURE.md")?.content ?? "") +
      "\n" +
      (dataModelDoc ?? "") +
      "\n" +
      (interfacesDoc ?? "") +
      "\n" +
      docs
        .filter((d) => /international|i18n|messages|locale/i.test(d.rel))
        .map((d) => d.content)
        .join("\n");
    for (const loc of inv.i18n.locales) {
      // `it` is a locale AND an English word, and `item.json` contains it: match
      // a path segment (`it.json`, `it/`) or a code-ish mention (`it`, "it",
      // | it |, it-IT), never a bare substring of prose.
      const inFiles = names.some((n) => n.split("/").some((seg) => localeTag(seg.replace(/\.[^.]+$/, ""), loc)));
      const inCatalog = mentionsLocale(catalog, loc);
      if (!inFiles && !inCatalog) {
        warnings.push(`locale \`${loc}\` has no messages file under data/translations/ and is not covered in the message catalog`);
      }
    }
  }

  // 6. Residual unknowns: an unsettled blocker in UNKNOWNS.json is an unbuildable gap.
  const result = { errors, warnings };
  foldUnknowns(outDir, result);
  return result;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a doc documents a token — as a word, not an incidental substring. */
function documents(doc: string, token: string): boolean {
  // `Item` must not pass because `OrderItem` is documented.
  return new RegExp(`(?<!\\w)${escapeRe(token)}(?!\\w)`).test(doc);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `seg` names locale `loc` (`en`, `en-US`, `en_GB` all name `en`). */
function localeTag(seg: string, loc: string): boolean {
  return seg === loc || seg.startsWith(`${loc}-`) || seg.startsWith(`${loc}_`);
}

/** A code-ish mention of a locale tag — never a bare word of prose. */
function mentionsLocale(text: string, loc: string): boolean {
  const l = escapeRe(loc);
  const forms = [
    `\`${l}(?:[-_][A-Za-z]{2,4})?\``, // `en`, `en-US`
    `["']${l}["']`, // "en"
    `[/[(]${l}[/\\])]`, // /en/, (en)
    `(?<!\\w)${l}\\.json\\b`, // en.json
    `\\|\\s*${l}\\s*\\|`, // | en |
    `(?<!\\w)${l}[-_][A-Z]{2}\\b`, // en-US
  ];
  return new RegExp(forms.join("|")).test(text);
}

/** Markdown with fenced code blocks and inline code spans removed. */
function stripCode(s: string): string {
  return fencedLines(s)
    .filter((l) => !l.code)
    .map((l) => l.line)
    .join("\n")
    .replace(/`[^`\n]*`/g, "");
}

/**
 * Relative links in tree docs that point at nothing. A bundle inlining a PRD
 * without rebasing its links, or a PRD naming a source file that was never
 * copied, leaves a builder following a dead reference.
 */
function brokenLinks(outDir: string, docs: Doc[]): string[] {
  const out: string[] = [];
  for (const d of docs) {
    const dir = posix.dirname(d.rel);
    const prose = fencedLines(d.content)
      .filter((l) => !l.code)
      .map((l) => l.line.replace(/`[^`\n]*`/g, ""))
      .join("\n");
    for (const m of prose.matchAll(/\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g)) {
      const target = (m[1] ?? m[2] ?? "").split("#")[0] as string;
      if (target === "" || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(target)) continue;
      let decoded = target;
      try {
        decoded = decodeURI(target);
      } catch {
        /* keep the raw target */
      }
      if (!existsSync(join(outDir, posix.normalize(posix.join(dir, decoded))))) out.push(`${d.rel}: broken link → ${target}`);
    }
  }
  return out;
}

/** Worklists and bundles repeat the PRDs: a bad citation is reported where it is written. */
const DERIVED_DOCS = new Set(["VERIFY.md", "REVIEW.md", "SUMMARY.md", "RECONSTRUCTION.md", "FEATURES.md", "SPECS.md"]);

// The number may be followed by punctuation (`x.ts:9.`, `_x.ts:9_`) but not by
// more of the number or a word (`x.ts:9.5`, `x.ts:9px`).
const CITATION_RE =
  /(?<![\p{L}\p{M}\p{N}_/.:@-])([\p{L}\p{M}\p{N}_@.$()[\]{}+~-]+(?:\/[\p{L}\p{M}\p{N}_@.$()[\]{}+~-]+)*\.([A-Za-z][A-Za-z0-9_]{0,9})):(\d+)(?:[-–](\d+))?(?!_*[\p{L}\p{N}]|\.\d)/gu;

/**
 * `path:line` citations that cannot be right: a line past the end of a file the
 * inventory measured (error), or a path no analyzed file answers to (warning,
 * since a walk may have excluded it). A citation may name the copy under
 * `source/`; one that shortens the path only warns, because it may mean a file
 * that was excluded. Only extensions the repo really has are read as files:
 * `example.com:8080` is a host.
 */
function badCitations(docs: Doc[], files: Inventory["files"]): CheckResult {
  const errors = new Set<string>();
  const warnings = new Set<string>();
  const byName = new Map<string, Inventory["files"]>();
  for (const f of files) {
    const name = posix.basename(f.path);
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  const exts = new Set(files.map((f) => f.ext.toLowerCase()));
  for (const d of docs) {
    if (DERIVED_DOCS.has(d.rel)) continue;
    const prose = fencedLines(d.content)
      .filter((l) => !l.code)
      .map((l) => l.line)
      .join("\n");
    for (const m of prose.matchAll(CITATION_RE)) {
      if (!exts.has(`.${(m[2] as string).toLowerCase()}`)) continue;
      const opened = (m[1] as string).replace(/^[([{]+(?=[\p{L}\p{N}_@.])/u, "").replace(/^\.\//, "");
      // `_x.ts:9_` is an emphasised `x.ts:9`, unless the repo has a `_x.ts`.
      const path = !opened.startsWith("_") || files.some((f) => f.path === opened || f.path.endsWith(`/${opened}`)) ? opened : opened.replace(/^_+/, "");
      const copy = /(?:^|\/)(?:source|data)\//.test(path);
      const same = byName.get(posix.basename(path)) ?? [];
      const exact = same.filter((f) => f.path === path || (copy && path.endsWith(`/${f.path}`)));
      const named = exact.length ? exact : same.filter((f) => f.path.endsWith(`/${path}`));
      const ref = m[4] ? `${path}:${m[3]}-${m[4]}` : `${path}:${m[3]}`;
      if (!named.length) {
        warnings.add(`${d.rel}: cites ${ref}, a file the analyzer did not see — check the path`);
        continue;
      }
      const from = Number(m[3]);
      const to = Math.max(from, Number(m[4] ?? 0));
      // An unmeasured file (0 lines: binary or oversized) cannot disprove a line.
      if (named.some((f) => !f.lines || (from > 0 && to <= f.lines))) continue;
      (exact.length ? errors : warnings).add(`${d.rel}: cites ${ref}, but the file has ${Math.max(...named.map((f) => f.lines))} line(s)`);
    }
  }
  return { errors: [...errors], warnings: [...warnings] };
}

/**
 * Drop quoted spans so a *quoted* placeholder example doesn't false-fail — straight
 * double quotes and the curly “…” / ‘…’ forms (authors quote the gate phrase or the
 * 🧠 marker many ways). ASCII single quotes are left alone: they collide with prose
 * apostrophes and stripping them could mask a real placeholder.
 */
function stripQuotes(s: string): string {
  return (
    s
      // A `"` right after a digit is an inch/seconds mark (`5" wide`), not an
      // opening quote: pairing it with a later quote would hide what lies between.
      .replace(/(?<!\d)"[^"\n]*"/g, "")
      .replace(/[“”][^“”\n]*[“”]/g, "")
      .replace(/[‘’][^‘’\n]*[‘’]/g, "")
  );
}

/**
 * Strip the boilerplate provenance table (`| Setting | Value |`) the scaffold
 * injects into every architecture doc, so its 4–5 rows can't masquerade as a
 * filled contract in the substance checks below.
 */
function stripMetaTable(doc: string): string {
  const lines = doc.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\|\s*Setting\s*\|\s*Value\s*\|/i.test((lines[i] as string).trim())) {
      i++; // skip the header; then skip the separator + every data row
      while (i + 1 < lines.length && /^\|/.test((lines[i + 1] as string).trim())) i++;
      continue;
    }
    out.push(lines[i] as string);
  }
  return out.join("\n");
}

/**
 * Remove a named `## <heading>` section (its heading + body up to the next level
 * 1–2 heading). Used so the design-system "## Design-system source files" listing
 * — bare candidate-file bullets, which carry no captured contract — can't make
 * `declaresDesignSystem` read an otherwise-empty doc as filled.
 */
function stripSection(doc: string, heading: string): string {
  const re = new RegExp(`^##\\s+${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const lines = doc.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^#{1,2}\s/.test(line)) skipping = re.test(line);
    if (!skipping) out.push(line);
  }
  return out.join("\n");
}

/** Count markdown table rows that carry data (excluding the `| --- |` separator). */
function tableDataRowCount(doc: string): number {
  return doc.split(/\r?\n/).filter((l) => {
    const t = l.trim();
    return t.startsWith("|") && !/^\|[\s|:-]+\|?$/.test(t);
  }).length;
}

/** A DATA-MODEL.md declares entities via `### <entity>` blocks or a filled table. */
function declaresEntities(doc: string): boolean {
  const real = stripMetaTable(doc);
  return /^###\s+\S/m.test(real) || tableDataRowCount(real) >= 2;
}

/** An INTERFACES.md declares operations via headings, a filled table, or path bullets. */
function declaresOperations(doc: string): boolean {
  const real = stripMetaTable(doc);
  return /^###\s+\S/m.test(real) || tableDataRowCount(real) >= 2 || /^[ \t]*[-*]\s+\S+[./]\S*/m.test(real);
}

/** A DESIGN-SYSTEM.md captures a contract via `###` subsections, a filled table row, or token bullets. */
function declaresDesignSystem(doc: string): boolean {
  return /^###\s+\S/m.test(doc) || tableDataRowCount(doc) >= 2 || /^[ \t]*[-*]\s+\S/m.test(doc);
}

/** The body of a `## <heading>` section: lines until the next level-2 heading. */
function sectionBody(doc: string, heading: string): string {
  const lines = doc.split(/\r?\n/);
  const start = lines.findIndex((l) => isSectionHeading(l, heading));
  if (start === -1) return "";
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i] as string)) break;
    body.push(lines[i] as string);
  }
  return body.join("\n");
}

/**
 * A section carries real content if any line is neither blank, a heading, nor a
 * blockquote/callout (`>` / `> 🧠 …`). Prose, lists, tables and code all count —
 * only a heading left alone (or with just its scaffold callout) is "empty".
 */
function sectionHasContent(doc: string, heading: string): boolean {
  return sectionBody(doc, heading)
    .split(/\r?\n/)
    .some((l) => {
      const t = l.trim();
      return t !== "" && !t.startsWith(">") && !t.startsWith("#");
    });
}

/** One gate result, machine-readable: a stable code, where, and what to do next. */
export interface CheckFinding {
  code: string;
  severity: "error" | "warning";
  message: string;
  /** Tree-relative document the finding is about, when it names one. */
  file?: string;
  next_action: string;
}

// Stable codes for every message the gate (and its semantic folds) can emit.
// The prose may be reworded; the code is the contract a CI job or an agent
// matches on. First match wins, so specific patterns come before broad ones.
const FINDING_RULES: [RegExp, string, string][] = [
  [/no inventory\.json|inventory\.json is not valid JSON/, "RC000_NO_TREE", "Run the analyzer to scaffold a tree, then enrich it."],
  // Path-prefixed findings first: their message names a document, which a
  // broad pattern below (DESIGN-SYSTEM.md, VERIFY.json…) would otherwise claim.
  [/: cites \S+, but the file has/, "RC062_WRONG_LINE", "Open the cited file and cite the line that really shows the claim."],
  [/: cites \S+, a file the analyzer did not see/, "RC063_UNKNOWN_FILE", "Cite a path of the analyzed repo, or drop the citation."],
  [/: no such document —/, "RC002_FEATURE_WITHOUT_PRD", "Restore the PRD, or make sure the merged/renamed one covers the feature's source files."],
  [
    /so --verify never offers them|state requirements the gate cannot verify/,
    "RC032_UNVERIFIABLE_REQUIREMENT",
    "Write each requirement as a list item under its heading, then re-run --verify.",
  ],
  [/^--repo is not a directory/, "RC003_NO_REPO", "Pass the path of the analyzed repository."],
  [/: broken link →/, "RC060_BROKEN_LINK", "Point the link at a file that exists in the tree, or remove it."],
  [/^stale evidence/, "RC061_STALE_EVIDENCE", "Re-run the analyzer against the current repo, then re-verify the affected requirements."],
  [/^UNKNOWNS\.json: blocker /, "RC070_OPEN_BLOCKER_UNKNOWN", "Settle the blocker with reconstruct_unknowns / --unknowns --apply, citing evidence."],
  [/^UNKNOWNS\.json: \S+ was edited by hand/, "RC071_UNKNOWN_EDITED", "Record unknown changes through --unknowns --apply so the revision chain holds."],
  [/not a valid unknowns ledger/, "RC072_UNKNOWNS_CORRUPT", "Repair or delete UNKNOWNS.json, then re-run --unknowns."],
  [/^UNKNOWNS\.json: /, "RC073_UNKNOWN_INVALID", "Fix the record (a resolving citation for resolved/contradicted) through --unknowns --apply."],
  [
    /^missing required document/,
    "RC001_MISSING_DOC",
    "Restore the document (re-run the analyzer into a scratch dir and copy it over) — the spine is mandatory.",
  ],
  [/unresolved `🧠` agent callout/, "RC010_UNRESOLVED_CALLOUT", "Resolve each callout from the real source, then delete it."],
  [/"fill this in" placeholder/, "RC011_PLACEHOLDER", "Replace the placeholder with the real content."],
  [/does not document entity/, "RC020_UNDOCUMENTED_ENTITY", "Document the entity in architecture/DATA-MODEL.md (fields, types, relations)."],
  [/does not document operation/, "RC021_UNDOCUMENTED_OPERATION", "Document the operation in architecture/INTERFACES.md (input, output, side effects)."],
  [/missing required section/, "RC030_MISSING_SECTION", "Restore the section heading and fill it."],
  [/has no content — fill it/, "RC031_EMPTY_SECTION", "Write the section from the source: a heading alone is not a PRD section."],
  [/declares no entities/, "RC040_EMPTY_DATA_MODEL", "Enumerate every entity with its fields in architecture/DATA-MODEL.md."],
  [/declares no operations/, "RC041_EMPTY_INTERFACES", "Enumerate every operation in architecture/INTERFACES.md."],
  [/^locale `/, "RC050_LOCALE_COVERAGE", "Copy the locale's messages under data/translations/ or cover it in the message catalog."],
  [/semantic verification failed/, "RC085_REQUIREMENT_FAILED", "Fix or remove each refuted/unsupported requirement (see VERIFY.json), then re-verify."],
  [/adjudicated against content that has since changed|carry no content fingerprint/, "RC081_STALE_VERDICTS", "Re-run --verify then --verify --apply."],
  [/were dropped|never offered/, "RC082_VERIFY_COVERAGE", "Adjudicate every requirement (raise --max-verify), then --verify --apply."],
  [/carry no verdict/, "RC083_UNADJUDICATED", "Give every requirement a verdict, then --verify --apply."],
  [/confidence:gap/, "RC084_THIN_EVIDENCE", "Strengthen the evidence, or record the claim as an unknown and mark it partial."],
  [/OBLIGATIONS\.json is stale/, "RC086_STALE_OBLIGATIONS", "Re-run --verify --apply to refresh the obligation ledger."],
  [/VERIFY\.json|requirement gate never engaged/, "RC080_NO_VERIFICATION", "Run --verify, adjudicate, then --verify --apply."],
  [/review is stale|review baseline|carries no content baseline/, "RC091_STALE_REVIEW", "Re-run --review then --review --apply."],
  [/buildability review failed/, "RC092_REVIEW_BLOCKERS", "Fix each unrefuted blocker in REVIEW.json, then run another review round."],
  [/review made no progress/, "RC093_REVIEW_STALLED", "Fix the shared architecture contract, or record the blockers as known gaps."],
  [/REVIEW\.json/, "RC090_NO_REVIEW", "Run --review, record findings, then --review --apply."],
  // Broadest last: any other message that merely names the design system.
  [/DESIGN-SYSTEM\.md/, "RC042_DESIGN_SYSTEM", "Capture tokens, theming, typography, components and a11y in architecture/DESIGN-SYSTEM.md."],
];

/** The check result as typed findings with stable codes. */
export function checkFindings(r: CheckResult): CheckFinding[] {
  const one = (message: string, severity: CheckFinding["severity"]): CheckFinding => {
    const rule = FINDING_RULES.find(([re]) => re.test(message));
    const file = /^([\w./-]+\.(?:md|json)): /.exec(message)?.[1];
    return {
      code: rule?.[1] ?? "RC999_OTHER",
      severity,
      message,
      ...(file ? { file } : {}),
      next_action: rule?.[2] ?? "Read the message and fix the tree accordingly.",
    };
  };
  return [...r.errors.map((m) => one(m, "error")), ...r.warnings.map((m) => one(m, "warning"))];
}

/** Human-readable report for the CLI; PASS when there are no errors. */
export function formatCheckReport(r: CheckResult, outDir: string): string {
  const lines: string[] = [];
  if (r.errors.length) {
    lines.push(`reconstruct --check: ${r.errors.length} error(s) in ${outDir}:`);
    for (const e of r.errors) lines.push(`  ✗ ${e}`);
  }
  if (r.warnings.length) {
    lines.push(`reconstruct --check: ${r.warnings.length} warning(s):`);
    for (const w of r.warnings) lines.push(`  ⚠ ${w}`);
  }
  if (!r.errors.length) {
    lines.push(
      r.warnings.length
        ? `reconstruct --check: PASS (with warnings) — ${outDir} has no blocking gaps.`
        : `reconstruct --check: PASS — ${outDir} is buildable (no unresolved callouts; references resolve).`,
    );
  } else {
    lines.push(`reconstruct --check: FAIL — resolve the errors above, then re-run.`);
  }
  return lines.join("\n");
}
