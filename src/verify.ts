import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckResult } from "./check.js";
import { canonicalJson, loadExternalEvidence, NO_EXTERNAL_EVIDENCE, sha256Hex } from "./evidence.js";
import { fencedLines, isSectionHeading } from "./prd/markdown.js";
import { assertInTree, writeInTree } from "./tree-write.js";
import type {
  ClaimEvidencePair,
  ConfidenceKind,
  EvidenceAuthority,
  Inventory,
  Obligation,
  ObligationLedger,
  Verdict,
  VerdictKind,
  VerifyResult,
  VerifyWorklist,
} from "./types.js";
import { prdUnits } from "./units.js";

// Bounds the requirement-verification loop (claim↔evidence pairs per run).
export const VERIFY_MAX = 60;

/** The pure worklist derivation plus the pre-/post-cap counts `renderWorklistMd` needs. */
export interface BuiltWorklist {
  worklist: VerifyWorklist;
  total: number; // requirement↔evidence pairs derivable from the PRDs before the cap
  kept: number; // pairs in this (possibly capped) worklist
}
const VALID: VerdictKind[] = ["supported", "partial", "refuted", "unsupported"];
const VALID_CONFIDENCE: ConfidenceKind[] = ["confirmed", "inferred", "gap"];
export const VALID_AUTHORITY: EvidenceAuthority[] = ["source", "test", "config", "manifest", "doc", "plan", "analyzer", "agent"];

// The feature-PRD sections whose list items are testable requirements/claims.
const CLAIM_SECTIONS = ["## Functional requirements", "## Acceptance criteria"];

const STOP = new Set(
  "the a an is are be to of in on for and or with via from this that it its as at by into using used user users system when then given so each via must should can will every".split(
    " ",
  ),
);
function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOP.has(t));
}
function overlap(query: string[], hay: Set<string>): number {
  let n = 0;
  for (const t of new Set(query)) if (hay.has(t)) n++;
  return n;
}

// Scripts written without spaces: `tokens` sees no word in them, so a Japanese
// or Thai requirement was skipped as a trivial line and never verified.
const UNSPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}\p{Script=Myanmar}]{4,}/u;

/**
 * Whether a list item says too little to be judged (`- Login`): under two words,
 * in any alphabet. `tokens` cannot count them, since it keeps ASCII only and
 * drops common words: `Log a user in` or a Cyrillic requirement was never offered.
 */
function isTrivial(text: string): boolean {
  return !UNSPACED_RE.test(text) && tokens(text).length < 2 && (text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]+/gu) ?? []).length < 2;
}

/** The text of a requirement list item, or undefined for any other line, a callout or a placeholder. */
function itemText(line: string): string | undefined {
  const text = /^(?:[-*+]|\d+[.)])\s+(.*)$/
    .exec(line)?.[1]
    ?.replace(/^\[[ xX]\]\s*/, "")
    .trim();
  return !text || text.startsWith("🧠") || /fill this in/i.test(text) ? undefined : text;
}

// Pull the requirement list-items out of a feature PRD's Functional requirements
// + Acceptance criteria sections. Scaffold callouts (`> 🧠 …` / "fill this in")
// and trivial lines are skipped — those aren't real requirements.
function requirements(prd: string): string[] {
  const out: string[] = [];
  let inSection = false;
  // The kept item the following lines may still belong to, and whether a blank
  // line came since: a wrapped requirement is judged whole, not on its first line.
  let open = false;
  let blank = false;
  for (const { line: raw, code } of fencedLines(prd)) {
    const line = raw.trim();
    if (/^##\s/.test(line)) {
      inSection = CLAIM_SECTIONS.some((h) => isSectionHeading(line, h));
      open = false;
      continue;
    }
    if (!inSection) continue;
    if (/^(?:[-*+]|\d+[.)])\s/.test(line)) {
      const text = itemText(line);
      open = text !== undefined && !isTrivial(text);
      if (open) out.push(text as string);
      blank = false;
    } else if (line === "") blank = true;
    else if (blank && !/^\s/.test(raw)) open = false;
    else if (open && !code && !/^[#>|]/.test(line)) out[out.length - 1] += ` ${line}`;
  }
  return out;
}

/**
 * Lines under the requirement headings that state something `requirements` does
 * not keep: a paragraph, a table row, or a list item too short to judge. So
 * `--verify` never offers them and the gate cannot tell an invented one from a
 * real one. Headings, quotes, code, `_notes_`, an intro ending in ":", "None"
 * and the continuation of a list item are not requirements of their own.
 */
export function unverifiableLines(prd: string): string[] {
  const out: string[] = [];
  let inSection = false;
  let inItem = false;
  let header = true;
  for (const { line: raw, code } of fencedLines(prd)) {
    const line = raw.trim();
    if (!code && /^##\s/.test(line)) {
      inSection = CLAIM_SECTIONS.some((h) => isSectionHeading(line, h));
      inItem = false;
      continue;
    }
    if (!inSection || code) continue;
    const row = line.startsWith("|");
    if (!row) header = true;
    if (line === "") {
      inItem = false;
      continue;
    }
    if (/^(?:[-*+]|\d+[.)])\s/.test(line)) {
      inItem = true;
      const text = itemText(line);
      if (text !== undefined && isTrivial(text) && !text.endsWith(":") && !/^\W*(?:none|n\/a|not applicable)\W*$/i.test(text)) out.push(line);
      continue;
    }
    if (inItem || /^\s/.test(raw) || /^[#>]/.test(line) || /^_.*_$/.test(line) || line.endsWith(":")) continue;
    if (row) {
      // `| # | Requirement |` and `| --- | --- |` head the table; the rest are rows.
      if (header || /^\|[\s|:-]+\|?$/.test(line)) {
        header = false;
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * The content a verdict is bound to: the feature it came from, the COMPLETE
 * requirement text, and the evidence the worklist offered for it. `claimId` is
 * NOT an input — the id is an ordinal that survives an edit, which is exactly
 * why it cannot be the binding. Full text (not the 400-char stored `claim`) so
 * an edit past the truncation still moves the fingerprint.
 */
export function claimFingerprint(p: { feature: string; fullClaim: string; evidenceRef: string; digest: string }): string {
  return createHash("sha256").update(`${p.feature}\n${p.evidenceRef}\n${p.digest}\n${p.fullClaim}`).digest("hex").slice(0, 16);
}

interface Ev {
  ref: string;
  text: string;
}
// The evidence a feature captured from the original repo — its source files,
// routes, interfaces and entities. A requirement is "supported" when it traces
// to one of these (faithful inference) rather than being invented.
function featureEvidence(f: any): Ev[] {
  const out: Ev[] = [];
  for (const file of f.files ?? []) out.push({ ref: file, text: String(file) });
  for (const r of f.routes ?? []) {
    // Real features carry RouteInfo rows (`route`); older ledgers/fixtures used `path`.
    const sig = [r?.method, r?.route ?? r?.path].filter(Boolean).join(" ") || (typeof r === "string" ? r : JSON.stringify(r));
    out.push({ ref: `route ${sig}`, text: sig });
  }
  for (const i of f.interfaces ?? []) out.push({ ref: `interface ${i}`, text: String(i) });
  for (const e of f.entities ?? []) out.push({ ref: `entity ${e}`, text: String(e) });
  return out;
}

/** The same evidence for a PRD no inventory feature stands behind: the whole capture. */
function wholeEvidence(inv: Inventory): Ev[] {
  return featureEvidence({
    files: (inv.files ?? []).map((f) => f.path),
    routes: inv.routes,
    interfaces: (inv.interfaces ?? []).map((i) => i.path),
    entities: (inv.dataModel ?? []).map((e) => e.entity),
  });
}

// Phase A (pure) — derive the requirement↔evidence worklist WITHOUT writing any
// files. For each feature PRD requirement, pair it with the feature's most-
// relevant captured evidence (by keyword overlap) so an agent can judge whether
// the requirement traces to real source (supported) or was invented
// (unsupported/refuted). Deterministic; the JUDGEMENT is the agent's. Capped at
// maxVerify (highest-overlap requirements first). `runVerify` persists the
// result; the `--check --semantic` coverage gate re-derives it (from the same
// PRDs) to detect verdict rows dropped after adjudication — so the two must stay
// byte-aligned. `runVerify` therefore RECORDS the cap it used in
// `VERIFY.todo.json.coverage.max`, and the gate re-derives with that same cap
// (`capUsedFor`) rather than assuming the default — which is what lets
// `--max-verify` exist without desynchronising the two derivations.
// Each pair also carries a `fingerprint` over its full claim text + offered
// evidence: the ordinal `claimId` is the stable public handle, the fingerprint is
// what a verdict is actually BOUND to (see `ClaimEvidencePair.fingerprint`).
export function buildWorklist(outDir: string, opts: { maxVerify?: number } = {}): BuiltWorklist {
  return capPairs(outDir, derivePairs(outDir), opts.maxVerify);
}

type ScoredPair = ClaimEvidencePair & { score: number };

/** Every requirement↔evidence pair the current PRDs derive, with its match score (uncapped). */
function derivePairs(outDir: string): ScoredPair[] {
  let invRaw: string;
  try {
    invRaw = readFileSync(join(outDir, "inventory.json"), "utf8");
  } catch {
    throw new Error(`no inventory.json in ${outDir} — not a reconstruction output (run the analyzer first)`);
  }
  let inv: Inventory;
  try {
    inv = JSON.parse(invRaw) as Inventory;
  } catch (e) {
    throw new Error(`inventory.json is not valid JSON: ${(e as Error).message}`);
  }
  const pairs: ScoredPair[] = [];
  let n = 0;
  // A PRD the author split out or renamed has no feature of its own to be judged
  // against, so it is offered everything the analyzer captured.
  let whole: Ev[] | undefined;
  for (const { slug, prd, feature } of prdUnits(outDir, inv)) {
    const reqs = requirements(prd);
    const ev = feature ? featureEvidence(feature) : (whole ??= wholeEvidence(inv));
    const evTok = ev.map((e) => ({ e, hay: new Set(tokens(e.text)) }));
    for (const req of reqs) {
      n++;
      const qt = tokens(req);
      const ranked = evTok.map(({ e, hay }) => ({ e, s: overlap(qt, hay) })).sort((a, b) => b.s - a.s);
      const top = ranked.filter((x, i) => i === 0 || x.s > 0).slice(0, 3);
      const best = top[0];
      const evidenceRef = best && best.s > 0 ? best.e.ref : ev.length ? `feature ${slug}` : `feature ${slug} (no captured evidence)`;
      const digest =
        (top.some((x) => x.s > 0) ? top.filter((x) => x.s > 0) : ranked.slice(0, 4))
          .map((x) => x.e.ref)
          .join(" · ")
          .slice(0, 600) ||
        feature?.description ||
        feature?.name ||
        slug;
      pairs.push({
        claimId: `C${n}`,
        claim: req.slice(0, 400),
        feature: slug,
        evidenceRef,
        digest,
        fingerprint: claimFingerprint({ feature: slug, fullClaim: req, evidenceRef, digest }),
        score: best ? best.s : 0,
      });
    }
  }
  return pairs;
}

/** The worklist `derivePairs` yields under a `maxVerify` cap (highest-scoring pairs first when capped). */
function capPairs(outDir: string, pairs: ScoredPair[], maxVerify: number | undefined): BuiltWorklist {
  const max = Math.max(1, Math.floor(maxVerify ?? VERIFY_MAX));
  const kept =
    pairs.length > max
      ? pairs
          .slice()
          .sort((a, b) => b.score - a.score || (a.claimId < b.claimId ? -1 : a.claimId > b.claimId ? 1 : 0))
          .slice(0, max)
      : pairs;
  const worklist: VerifyWorklist = {
    run: outDir,
    pairs: kept.map(({ score, ...rest }) => rest),
    coverage: { total: pairs.length, kept: kept.length, max, capped: kept.length < pairs.length },
  };
  return { worklist, total: pairs.length, kept: kept.length };
}

/**
 * The cap a previous `--verify` run actually used, read back from
 * `VERIFY.todo.json`. The `--check --semantic` coverage gate re-derives the
 * worklist to spot dropped verdict rows; deriving it with a DIFFERENT cap than
 * the run would compare two different pair sets. Falls back to the default for
 * trees written before coverage was persisted.
 */
export function capUsedFor(outDir: string): number {
  try {
    const todo = JSON.parse(readFileSync(join(outDir, "VERIFY.todo.json"), "utf8"));
    const max = todo?.coverage?.max;
    if (typeof max === "number" && Number.isFinite(max) && max > 0) return Math.floor(max);
  } catch {
    // missing or unreadable worklist — the default cap is the honest guess
  }
  return VERIFY_MAX;
}

// Phase A — build the requirement↔evidence worklist AND persist it
// (VERIFY.todo.json machine worklist + VERIFY.md human checklist). Thin wrapper
// over `buildWorklist`; see its comment for the derivation + cap contract.
export function runVerify(outDir: string, opts: { maxVerify?: number } = {}): VerifyWorklist {
  const { worklist, total, kept } = buildWorklist(outDir, opts);
  const todo = {
    run: outDir,
    // Coverage rides in the MACHINE worklist, not just VERIFY.md's prose: an
    // agent reading only the JSON must still see that a capped run adjudicates
    // a subset — partial coverage never reads as complete.
    coverage: worklist.coverage,
    pairs: worklist.pairs.map((p) => ({
      ...p,
      verdict: null as VerdictKind | null,
      note: "",
      confidence: null as ConfidenceKind | null,
      authority: null as EvidenceAuthority | null,
    })),
  };
  assertInTree(outDir, ["VERIFY.todo.json", "VERIFY.md"]);
  writeInTree(outDir, "VERIFY.todo.json", JSON.stringify(todo, null, 2));
  writeInTree(outDir, "VERIFY.md", renderWorklistMd(worklist, total, kept));
  return worklist;
}

function renderWorklistMd(wl: VerifyWorklist, total: number, kept: number): string {
  const out: string[] = [];
  out.push(`# Requirement verification worklist`);
  out.push("");
  out.push(
    `For each requirement, open the cited source evidence and judge whether the requirement ` +
      `**traces to the original code** (faithful inference) or was invented. In ` +
      `\`VERIFY.todo.json\`, set each \`verdict\` to supported · partial · refuted · unsupported ` +
      `(+ a short \`note\`), and stamp each \`confidence\` to confirmed (evidence read and ` +
      `decisive) · inferred (consistent but indirect — a pattern or standard behavior) · gap ` +
      `(evidence thin; needs a human). Stamp \`authority\` with what vouches for the verdict — ` +
      `source · test · config · manifest · doc · plan · analyzer (rea evidence, cited as rea:ev_…), or agent when it rests on your reasoning ` +
      `alone (an agent-authority \`supported\` is folded as partial). When an \`inventory.json\` ` +
      `\`evidence[]\` id matches, cite it as \`evidenceRef\`. Save it (e.g. as \`verdicts.json\`), then run ` +
      `\`node scripts/analyze.mjs --verify --apply verdicts.json --out <dir>\`.`,
  );
  if (kept < total)
    out.push(
      `\n> ⚠ **Partial coverage:** showing ${kept} of ${total} requirement(s) — capped at the ` +
        `best-matched evidence. The ${total - kept} unshown requirement(s) are NOT adjudicated by ` +
        `this round. Raise the cap with \`--max-verify ${total}\` to cover them all.`,
    );
  out.push("");
  for (const p of wl.pairs) {
    out.push(`## ${p.claimId} · ${p.feature} → ${p.evidenceRef}`);
    out.push(`**Requirement:** ${p.claim}`);
    out.push(`**Captured evidence:** ${p.digest}`);
    out.push(`**Verdict:** _____ · **Confidence:** _____ · **Note:** _____`);
    out.push("");
  }
  return out.join("\n");
}

/** Read `<OUT>/inventory.json` if present/parseable — else citation resolution is skipped. */
function readInventoryIfPresent(outDir: string): Inventory | undefined {
  try {
    return JSON.parse(readFileSync(join(outDir, "inventory.json"), "utf8")) as Inventory;
  } catch {
    return undefined;
  }
}

/**
 * Whether a verdict's cited evidence actually exists in the inventory. Guards the
 * ledger against fabricated citations: a `supported`/`partial` verdict must point
 * at a route, interface, entity, feature or file the reconstruction actually
 * captured. Names match exactly (never by substring) so `entity User` can't
 * resolve against `Users2`. The `digest` field is deliberately NOT validated —
 * it is a 600-char truncated join, not a hash; re-matching it would only
 * manufacture false positives. A file path may carry a `:line[-line]` locator:
 * when the inventory records that file's length, a locator pointing past the end
 * is rejected (a wrong/fabricated line the ledger has the data to catch); an
 * in-range locator, or one on a file whose length is unknown, resolves. A
 * `rea:ev_<64 hex>` id resolves iff an evidence bundle exported into the tree
 * carries it (`external`, see `loadExternalEvidence`).
 */
export function resolveEvidence(ref: string, inv: Inventory, external: ReadonlySet<string> = NO_EXTERNAL_EVIDENCE): boolean {
  const features = inv.features ?? [];
  // A content-addressed evidence id resolves iff the inventory recorded it.
  if (/^ev_[0-9a-f]{16}$/.test(ref)) return (inv.evidence ?? []).some((e) => e.id === ref);
  // rea evidence resolves iff a bundle exported into the tree carries it.
  if (/^rea:ev_[0-9a-f]{64}$/.test(ref)) return external.has(ref);
  const feat = /^feature (\S+)( \(no captured evidence\))?$/.exec(ref);
  if (feat) return features.some((f) => f.slug === feat[1]);

  const route = /^route (.+)$/.exec(ref);
  if (route) {
    const sig = route[1] as string;
    const sigs = new Set<string>();
    const add = (method: unknown, path: unknown): void => {
      if (typeof path !== "string" || !path) return;
      if (typeof method === "string" && method) sigs.add(`${method} ${path}`);
      sigs.add(path); // a method-less ref may cite a verb-carrying route
    };
    for (const r of inv.routes ?? []) add(r.method, r.route);
    for (const i of inv.interfaces ?? []) add(i.method, i.path);
    for (const f of features) for (const r of (f.routes ?? []) as any[]) add(r?.method, r?.route ?? r?.path);
    return sigs.has(sig);
  }

  const iface = /^interface (.+)$/.exec(ref);
  if (iface) {
    const name = iface[1] as string;
    return (inv.interfaces ?? []).some((i) => i.path === name) || features.some((f) => (f.interfaces ?? []).includes(name));
  }

  const ent = /^entity (.+)$/.exec(ref);
  if (ent) {
    const name = ent[1] as string;
    return (inv.dataModel ?? []).some((e) => e.entity === name) || features.some((f) => (f.entities ?? []).includes(name));
  }

  // Anything else is a file path, optionally with a `:line[-line]` locator.
  const loc = /:(\d+)(?:-(\d+))?$/.exec(ref);
  if (loc && Number(loc[1]) === 0) return false; // lines are numbered from 1
  const path = ref.replace(/:\d+(-\d+)?$/, "");
  const invFile = (inv.files ?? []).find((f) => f.path === path);
  const inFeature = features.some((f) => (f.files ?? []).includes(path));
  if (!invFile && !inFeature) return false;
  // When a line locator is present AND the file's length is known, the cited line
  // (or the high end of a range) must fall within the file — a citation past the
  // end is a wrong/fabricated reference the ledger records enough to catch.
  if (loc && invFile && typeof invFile.lines === "number" && invFile.lines > 0) {
    const hi = Math.max(Number(loc[1]), loc[2] ? Number(loc[2]) : 0);
    if (hi > invFile.lines) return false;
  }
  return true;
}

/**
 * Read the run's VERIFY.todo.json pairs keyed by claimId — the worklist the
 * orchestrate-emitted adjudicator fragments answer. A missing/unreadable
 * worklist only disables backfill and unknown-id detection (hand-rolled
 * verdicts files stay self-contained).
 */
function readTodoPairs(outDir: string): Map<string, ClaimEvidencePair> | undefined {
  try {
    const todo = JSON.parse(readFileSync(join(outDir, "VERIFY.todo.json"), "utf8"));
    if (!Array.isArray(todo?.pairs)) return undefined;
    const byClaim = new Map<string, ClaimEvidencePair>();
    for (const p of todo.pairs) if (p && typeof p.claimId === "string") byClaim.set(p.claimId, p as ClaimEvidencePair);
    return byClaim.size ? byClaim : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pairs the CURRENT PRDs derive, keyed by claimId — `undefined` when the
 * tree is unreadable (no/!JSON inventory). Deriving with the run's own cap keeps
 * the comparison against VERIFY.todo.json like-for-like.
 */
function currentPairs(outDir: string, max: number, derived: () => ScoredPair[] | undefined): Map<string, ClaimEvidencePair> | undefined {
  const pairs = derived();
  if (!pairs) return undefined;
  const byClaim = new Map<string, ClaimEvidencePair>();
  for (const p of capPairs(outDir, pairs, max).worklist.pairs) byClaim.set(p.claimId, p);
  return byClaim;
}

/** `derivePairs` at most once, `undefined` when the tree cannot be read. */
function derivedOnce(outDir: string): () => ScoredPair[] | undefined {
  let done = false;
  let value: ScoredPair[] | undefined;
  return () => {
    if (!done) {
      done = true;
      try {
        value = derivePairs(outDir);
      } catch {
        value = undefined;
      }
    }
    return value;
  };
}

/**
 * Fail closed when the worklist on disk no longer describes the PRDs on disk.
 *
 * `--verify --apply` used to backfill each fragment row's claim/evidence from
 * VERIFY.todo.json by claimId alone. If a PRD moved between `--verify` and the
 * fold, that STAMPED the current content onto a judgement made about the old
 * prose — the ledger then reads as a verdict on text nobody adjudicated. So the
 * worklist must first be proven to be a re-derivation of the current tree.
 * A worklist with no fingerprints predates content binding and cannot be
 * proven either way, so it is stale by the same fail-closed rule.
 */
function assertWorklistFresh(outDir: string, todo: Map<string, ClaimEvidencePair>, derived: () => ScoredPair[] | undefined): void {
  const current = currentPairs(outDir, capUsedFor(outDir), derived);
  if (!current) throw new Error("Cannot derive the current PRDs and inventory to validate VERIFY.todo.json; restore the run before applying verdicts.");
  const drift: string[] = [];
  const unbound: string[] = [];
  for (const [claimId, p] of todo) {
    const cur = current.get(claimId);
    if (!cur) {
      drift.push(`${claimId} is no longer derived from the PRDs`);
      continue;
    }
    if (!p.fingerprint) {
      unbound.push(claimId);
      continue;
    }
    if (p.fingerprint !== cur.fingerprint) drift.push(`${claimId} now names different content`);
  }
  for (const claimId of current.keys()) if (!todo.has(claimId)) drift.push(`${claimId} is new since the worklist was written`);
  const preview = (xs: string[]): string => `${xs.slice(0, 6).join("; ")}${xs.length > 6 ? "; …" : ""}`;
  if (drift.length) {
    throw new Error(
      `${join(outDir, "VERIFY.todo.json")} is stale: ${drift.length} pair(s) no longer match the PRDs (${preview(drift)}) — ` +
        `the verdicts judge content that has since changed. Re-run \`--verify\` and re-adjudicate (fail-closed).`,
    );
  }
  if (unbound.length) {
    throw new Error(
      `${join(outDir, "VERIFY.todo.json")} is stale: ${unbound.length} pair(s) carry no content fingerprint (${preview(unbound)}) — ` +
        `this worklist predates content binding, so the fold cannot prove the verdicts judge the CURRENT PRDs. ` +
        `Re-run \`--verify\` and re-adjudicate (fail-closed).`,
    );
  }
}

// Phase B — read an agent-filled verdicts file (`{ pairs: Verdict[] }`, a
// `{ verdicts: Verdict[] }` object — the shape the orchestrate-emitted
// adjudicator fragments return — or a bare array), validate it FAIL-CLOSED,
// reduce to a VerifyResult (re-resolving each citation against the inventory),
// and persist VERIFY.json. Fragment rows carrying only claimId/verdict/note/
// confidence are backfilled (claim, feature, evidenceRef, digest) from the
// run's VERIFY.todo.json by claimId, so the citation guard stays engaged.
export function applyVerdicts(outDir: string, verdictsPath: string): VerifyResult {
  const raw = JSON.parse(readFileSync(verdictsPath, "utf8"));
  const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.pairs) ? raw.pairs : Array.isArray(raw?.verdicts) ? raw.verdicts : [];
  // Fail closed: a parseable file that yields no rows means the fold never
  // engaged — writing an empty (vacuously ok:true) VERIFY.json here is exactly
  // the fail-open path `--check --semantic` exists to prevent.
  if (list.length === 0) {
    throw new Error(`${verdictsPath}: no verdict rows found — expected a bare array, { "pairs": [...] } or { "verdicts": [...] } with at least one row.`);
  }
  const todo = readTodoPairs(outDir);
  // The PRDs are read and their pairs derived once for the freshness check,
  // the binding and the obligations ledger (it used to be three times).
  const derived = derivedOnce(outDir);
  // Prove the worklist still describes the tree BEFORE any backfill, so a stale
  // run can never launder old judgements into current content.
  if (todo) assertWorklistFresh(outDir, todo, derived);
  // A fresh derivation validates an existing row fingerprint; it cannot supply
  // a generation-time binding to an old row whose worklist has been lost.
  const bind = todo ?? currentPairs(outDir, Number.MAX_SAFE_INTEGER, derived);
  const problems: string[] = [];
  const unknown: string[] = [];
  const verdicts: Verdict[] = [];
  const judged = new Set<string>();
  for (const [i, v] of (list as any[]).entries()) {
    if (!v || typeof v.claimId !== "string") {
      problems.push(`row ${i + 1}: missing claimId`);
      continue;
    }
    // An explicit-but-unknown token is a typo, not an un-adjudication: hard-error
    // beats silently downgrading a "REFUTED!!" to a warning-level unadjudicated.
    if (v.verdict != null && !VALID.includes(v.verdict)) {
      problems.push(`row ${i + 1} (${v.claimId}): invalid verdict "${String(v.verdict)}" — expected ${VALID.join("|")} or null`);
      continue;
    }
    const base = bind?.get(v.claimId);
    if (todo && !base) {
      unknown.push(v.claimId);
      continue;
    }
    if (!todo && base && (!v.fingerprint || v.fingerprint !== base.fingerprint)) {
      problems.push(`row ${i + 1} (${v.claimId}): missing or stale content fingerprint — restore the saved worklist or re-run --verify and re-adjudicate`);
      continue;
    }
    // A row that describes itself must describe THIS worklist's pair. The claim
    // text and the feature identify the content judged; a row disagreeing with
    // the current derivation was written against another run. (`evidenceRef` is
    // deliberately excluded — an adjudicator may legitimately cite a narrower
    // ref than the one offered; `resolveEvidence` is what validates that.)
    const stale = base
      ? (["claim", "feature", "fingerprint"] as const).filter((field) => {
          const got = v[field];
          const want = base[field];
          return typeof got === "string" && want !== undefined && got !== want;
        })
      : [];
    if (stale.length) {
      problems.push(`row ${i + 1} (${v.claimId}): stale ${stale.join("/")} — it does not match the current worklist pair`);
      continue;
    }
    // Two verdicts on one claim contradict each other in the ledgers: the gate
    // fails on either, the obligations keep the last.
    if (judged.has(v.claimId)) {
      problems.push(`row ${i + 1} (${v.claimId}): judged twice — keep one verdict per claimId`);
      continue;
    }
    judged.add(v.claimId);
    const verdict = VALID.includes(v.verdict) ? (v.verdict as VerdictKind) : (undefined as unknown as VerdictKind);
    const confidence = VALID_CONFIDENCE.includes(v.confidence) ? (v.confidence as ConfidenceKind) : undefined;
    const authority = VALID_AUTHORITY.includes(v.authority) ? (v.authority as EvidenceAuthority) : undefined;
    verdicts.push({
      claimId: v.claimId,
      claim: typeof v.claim === "string" ? v.claim : (base?.claim ?? ""),
      feature: typeof v.feature === "string" ? v.feature : (base?.feature ?? ""),
      evidenceRef: typeof v.evidenceRef === "string" ? v.evidenceRef : (base?.evidenceRef ?? ""),
      digest: typeof v.digest === "string" ? v.digest : (base?.digest ?? ""),
      verdict,
      note: typeof v.note === "string" ? v.note : "",
      ...(confidence ? { confidence } : {}),
      ...(authority ? { authority } : {}),
      // A fragment inherits only a saved worklist's binding. Without that
      // worklist, preserve the row's existing binding after comparison above.
      ...((todo ? base?.fingerprint : base ? v.fingerprint : undefined) ? { fingerprint: todo ? base!.fingerprint : v.fingerprint } : {}),
    });
  }
  if (problems.length) {
    throw new Error(`${verdictsPath}: ${problems.length} malformed or stale row(s) — fix them and re-apply (fail-closed):\n  - ${problems.join("\n  - ")}`);
  }
  if (verdicts.length === 0) {
    throw new Error(
      `${verdictsPath}: every row cites a claimId unknown to ${join(outDir, "VERIFY.todo.json")} (${unknown.join(", ")}) — stale fragment? Re-run --verify and re-adjudicate.`,
    );
  }
  const result = reduceVerdicts(verdicts, readInventoryIfPresent(outDir), loadExternalEvidence(outDir));
  if (unknown.length) result.ignored = unknown;
  assertInTree(outDir, ["VERIFY.json", OBLIGATIONS_FILE]);
  writeInTree(outDir, "VERIFY.json", JSON.stringify({ ...result, verdicts }, null, 2));
  const ledger = writeObligations(outDir, verdicts, derived());
  result.obligations = { ledgerId: ledger.ledgerId, closureDigest: ledger.closureDigest, closed: ledger.closed, open: ledger.open, failed: ledger.failed };
  return result;
}

// Fold per-requirement verdicts into a pass/fail. A requirement FAILS if the
// source REFUTES it, if it is `unsupported` (traces to nothing — invented), or —
// when an inventory is provided — if its cited evidence does not resolve
// (fabricated citation).
export function reduceVerdicts(verdicts: Verdict[], inv?: Inventory, external?: ReadonlySet<string>): VerifyResult {
  const counts: Record<VerdictKind, number> = { supported: 0, partial: 0, refuted: 0, unsupported: 0 };
  // Inference is not proof: `supported` on agent authority alone counts as partial.
  const inferenceOnly = verdicts.filter((v) => v.verdict === "supported" && v.authority === "agent").map((v) => v.claimId);
  for (const v of verdicts) {
    if (!VALID.includes(v.verdict)) continue;
    counts[v.verdict === "supported" && v.authority === "agent" ? "partial" : v.verdict]++;
  }
  const confidence = { confirmed: 0, inferred: 0, gap: 0, unlabeled: 0 };
  for (const v of verdicts) {
    if (v.confidence && VALID_CONFIDENCE.includes(v.confidence)) confidence[v.confidence]++;
    else confidence.unlabeled++;
  }

  // Judged, not refused, and still not traced: partial, agent inference or a gap.
  const thin = verdicts.filter((v) => v.verdict === "partial" || (v.verdict === "supported" && (v.authority === "agent" || v.confidence === "gap"))).length;

  const failures: VerifyResult["failures"] = [];
  const unadjudicated: string[] = [];
  for (const v of verdicts) {
    if (!VALID.includes(v.verdict)) {
      unadjudicated.push(v.claimId);
      continue;
    }
    if (v.verdict === "refuted" || v.verdict === "unsupported") {
      failures.push({ claimId: v.claimId, evidenceRef: v.evidenceRef, verdict: v.verdict, note: v.note });
    } else if (inv && !resolveEvidence(v.evidenceRef, inv, external)) {
      failures.push({
        claimId: v.claimId,
        evidenceRef: v.evidenceRef,
        verdict: v.verdict,
        note: `fabricated citation: evidenceRef does not resolve against the inventory${v.note ? " — " + v.note : ""}`,
      });
    }
  }

  return {
    ok: failures.length === 0,
    pairs: verdicts.length,
    adjudicated: verdicts.length - unadjudicated.length,
    supported: counts.supported,
    partial: counts.partial,
    refuted: counts.refuted,
    unsupported: counts.unsupported,
    failures,
    unadjudicated,
    confidence,
    ...(inferenceOnly.length ? { inferenceOnly } : {}),
    ...(thin ? { thin } : {}),
  };
}

const previewIds = (ids: string[]): string => `${ids.slice(0, 6).join(", ")}${ids.length > 6 ? ", …" : ""}`;

// Fold the requirement-verification ledger into a `--check` result when
// `--semantic` is set. Strictly additive on the structural gate, and trustless on
// the ledger: the pass/fail is RE-REDUCED from `verdicts[]` (each citation
// re-resolved against the inventory) at check time — a hand-edited or stale
// `ok: true` never passes. Every verdict is also re-BOUND to the content it
// judged, via the fingerprint of the pair the current PRDs derive for its id, so
// a claim rewritten under a surviving `Cn` cannot inherit the old verdict. Fails
// closed: a missing, unreadable or verdict-less VERIFY.json is an error unless
// `allowUnverified` explicitly downgrades it.
export function foldSemantic(outDir: string, check: CheckResult, opts: { allowUnverified?: boolean } = {}): void {
  const p = join(outDir, "VERIFY.json");
  const skip = (msg: string): void => {
    if (opts.allowUnverified) check.warnings.push(`${msg}; semantic gate skipped (--allow-unverified)`);
    else check.errors.push(`${msg} (or pass --allow-unverified to downgrade this to a warning)`);
  };
  if (!existsSync(p)) {
    skip("--semantic: no VERIFY.json — run `--verify` then `--verify --apply <verdicts.json>` first");
    return;
  }
  let sem: VerifyResult;
  try {
    sem = JSON.parse(readFileSync(p, "utf8")) as VerifyResult;
  } catch (e) {
    skip(`--semantic: VERIFY.json is unreadable (${(e as Error).message})`);
    return;
  }
  if (!Array.isArray(sem.verdicts)) {
    skip("--semantic: VERIFY.json carries no verdicts[] ledger — regenerate it with `--verify` then `--verify --apply <verdicts.json>`");
    return;
  }
  // Trustless on the ledger means trustless on its SHAPE too: a hand-edited
  // entry without a string claimId/evidenceRef cannot be re-resolved, and used
  // to crash the fold; one whose verdict is outside the vocabulary ("pending")
  // used to count as judged. Both are hard errors (not a skippable coverage gap),
  // and only the well-formed rows are reduced.
  const malformed = sem.verdicts.filter(
    (v) =>
      !v ||
      typeof v !== "object" ||
      typeof (v as Verdict).claimId !== "string" ||
      typeof (v as Verdict).evidenceRef !== "string" ||
      (v.verdict != null && !VALID.includes(v.verdict)),
  );
  if (malformed.length) {
    check.errors.push(
      `--semantic: VERIFY.json carries ${malformed.length} malformed verdict entr${malformed.length === 1 ? "y" : "ies"} (each needs a string claimId and evidenceRef, and a verdict that is null or one of ${VALID.join("|")}) — the ledger was edited by hand; regenerate it with \`--verify\` then \`--verify --apply <verdicts.json>\``,
    );
    sem.verdicts = sem.verdicts.filter((v) => !malformed.includes(v));
  }
  const fresh = reduceVerdicts(sem.verdicts, readInventoryIfPresent(outDir), loadExternalEvidence(outDir));
  // A green semantic exit must mean the gate ENGAGED: an empty verdicts[] (the
  // old fail-open fold wrote one for fragments it could not read) or a ledger
  // whose verdicts were all dropped leaves 0 adjudications — a bypass, not a pass.
  if (fresh.adjudicated === 0) {
    skip(
      "--semantic: VERIFY.json carries 0 adjudicated verdicts — the requirement gate never engaged (re-run --verify then --verify --apply <verdicts.json> with valid verdict tokens)",
    );
    return;
  }
  // Deep COVERAGE gate: reduceVerdicts folds ONLY the pairs present in
  // verdicts[], so a wholly-dropped verdict row — an agent (or attacker) deleting
  // the inconvenient, e.g. refuted, claims before `--verify --apply` — is invisible
  // to the re-reduce, and a partially-adjudicated ledger would pass on an
  // unverified requirement. Re-derive the worklist deterministically from the PRDs
  // — with the SAME cap the run used (`capUsedFor`, read back from
  // VERIFY.todo.json), so `--max-verify` can move without desynchronising the two
  // derivations — and fail closed on any expected requirement with no adjudicated
  // verdict. This also catches a PRD edited after verification — its claim ids then
  // shift, so the stale ledger no longer covers the re-derived set. Routed through
  // `skip` (a coverage absence, like a missing/vacuous ledger, so `--allow-unverified`
  // downgrades it consistently); a verdict that is PRESENT and refuted still hard-fails
  // below regardless.
  // The gate measures against EVERY requirement in the PRDs, not against the
  // (possibly capped) worklist the run happened to show. Otherwise `--verify` on
  // a tree with more requirements than the cap would certify faithfulness while
  // silently never looking at the remainder — the exact failure `coverage` was
  // added to make visible. The two ways a requirement ends up unadjudicated are
  // distinct problems with distinct fixes, so they get distinct messages.
  // Derived ONCE (every PRD read and tokenised once), then capped two ways.
  let derived: ScoredPair[] = [];
  try {
    derived = derivePairs(outDir);
  } catch {
    // no readable inventory — nothing to cover; every uncovered claim reads as never-offered
  }
  const claimed = new Set(derived.map((p) => p.feature));
  const inv = readInventoryIfPresent(outDir);
  const mute = inv ? prdUnits(outDir, inv).filter((u) => !claimed.has(u.slug) && unverifiableLines(u.prd).length > 0) : [];
  if (mute.length) {
    skip(
      `--semantic: ${mute.length} feature PRD(s) state requirements the gate cannot verify (${previewIds(mute.map((u) => u.slug))}) — ` +
        `write each one as a \`-\` or \`1.\` list item of at least two words under "Functional requirements" or "Acceptance criteria", then re-run --verify`,
    );
  }
  const all: ClaimEvidencePair[] = capPairs(outDir, derived, Number.MAX_SAFE_INTEGER).worklist.pairs;
  const offeredIds = new Set(capPairs(outDir, derived, capUsedFor(outDir)).worklist.pairs.map((p) => p.claimId));
  // CONTENT binding. Ids alone are not coverage: `claimId` is an ordinal, so an
  // edit that preserves the requirement count leaves `C4` named `C4` and the old
  // verdict silently re-certifies the NEW prose. Each adjudicated verdict must
  // therefore carry the fingerprint of the pair the current PRDs derive for that
  // id — full claim text plus the evidence offered for it, so an edit past the
  // 400-char `claim` truncation, a reorder, or evidence that moved under an
  // unchanged claim all break the match. A verdict with no fingerprint predates
  // content binding: it cannot certify the current tree either, so it is reported
  // rather than trusted. Both are coverage absences (nobody judged THIS content),
  // so they route through `skip` like the dropped/never-offered cases.
  const currentById = new Map(all.map((p) => [p.claimId, p]));
  const boundIds = new Set<string>();
  const staleIds: string[] = [];
  const unboundIds: string[] = [];
  const orphanIds: string[] = [];
  for (const v of sem.verdicts) {
    if (!v.verdict) continue;
    const cur = currentById.get(v.claimId);
    if (!cur) {
      // An id the PRDs no longer derive: the verdict judges a requirement that
      // is gone (removed, or rewritten into prose the extractor does not
      // list). It never counts as coverage — and a ledger made only of such
      // verdicts must not pass on an `ok` computed from them.
      orphanIds.push(v.claimId);
      continue;
    }
    // A pair the engine itself could not fingerprint falls back to id coverage.
    if (!cur.fingerprint) boundIds.add(v.claimId);
    else if (typeof v.fingerprint !== "string" || !v.fingerprint) unboundIds.push(v.claimId);
    else if (v.fingerprint !== cur.fingerprint) staleIds.push(v.claimId);
    else boundIds.add(v.claimId);
  }
  const accounted = new Set([...boundIds, ...staleIds, ...unboundIds]);
  const uncovered = all.filter((p) => !accounted.has(p.claimId));
  const dropped = uncovered.filter((p) => offeredIds.has(p.claimId));
  const neverOffered = uncovered.filter((p) => !offeredIds.has(p.claimId));
  const preview = (ps: ClaimEvidencePair[]): string => previewIds(ps.map((p) => p.claimId));
  if (orphanIds.length) {
    skip(
      `--semantic: ${orphanIds.length} adjudicated verdict(s) judge requirements the PRDs no longer contain ` +
        `(${previewIds(orphanIds)}) — requirements were removed or rewritten (only \`-\`/\`*\`/\`+\`/\`1.\`/\`1)\` list items under the requirement sections are verifiable); ` +
        `re-run --verify then --verify --apply <verdicts.json>`,
    );
  }
  if (staleIds.length) {
    skip(
      `--semantic: ${staleIds.length} verdict(s) were adjudicated against content that has since changed ` +
        `(${previewIds(staleIds)}) — the requirement text or the evidence captured for it no longer matches what was judged, ` +
        `so the stored verdict says nothing about the CURRENT PRDs; re-run --verify then --verify --apply <verdicts.json>`,
    );
  }
  if (unboundIds.length) {
    skip(
      `--semantic: ${unboundIds.length} adjudicated verdict(s) carry no content fingerprint ` +
        `(${previewIds(unboundIds)}) — this ledger predates content binding, so the gate cannot prove the verdicts judge ` +
        `the PRDs as they stand; re-run --verify then --verify --apply <verdicts.json> to re-bind them`,
    );
  }
  if (dropped.length) {
    skip(
      `--semantic: ${dropped.length} requirement(s) the worklist DID offer have no adjudicated verdict in VERIFY.json ` +
        `(${preview(dropped)}) — the verdict rows were dropped, or a PRD was edited after verification (which shifts claim ids); ` +
        `re-run --verify then --verify --apply <verdicts.json> (the gate must not pass on dropped verdicts)`,
    );
  }
  if (neverOffered.length) {
    skip(
      `--semantic: ${neverOffered.length} of ${all.length} requirement(s) were never offered for adjudication ` +
        `(${preview(neverOffered)}) — the --verify worklist was CAPPED, so the faithfulness gate only covered part of the tree. ` +
        `Re-run with \`--max-verify ${all.length}\` and adjudicate the rest`,
    );
  }
  if (!fresh.ok) {
    check.errors.push(
      `semantic verification failed: ${fresh.failures.length} requirement(s) refuted, unsupported or citing unresolvable evidence (see VERIFY.json)`,
    );
  }
  // Fail closed: "not judged" and "judged on thin evidence" never add up to a
  // pass. Both route through `skip`, so --allow-unverified is the explicit,
  // visible way to accept them.
  if (fresh.unadjudicated.length) {
    skip(`--semantic: ${fresh.unadjudicated.length} requirement(s) in VERIFY.json carry no verdict (${previewIds(fresh.unadjudicated)})`);
  }
  if (fresh.confidence?.gap) {
    skip(
      `--semantic: ${fresh.confidence.gap} verdict(s) labeled confidence:gap — the cited evidence is thin; strengthen it, or record the claim in UNKNOWNS.json and mark it partial`,
    );
  }

  // The obligation ledger written at --apply time must still describe this tree.
  const ledger = buildObligations(all, sem.verdicts, readInventoryIfPresent(outDir), loadExternalEvidence(outDir));
  const recorded = readObligations(outDir);
  if (recorded && recorded.closureDigest !== ledger.closureDigest) {
    check.warnings.push(
      `OBLIGATIONS.json is stale (closure ${recorded.closureDigest} ≠ ${ledger.closureDigest} recomputed) — re-run --verify --apply to refresh it`,
    );
  }
}

// ---------------------------------------------------------------------------
// Obligation ledger (`OBLIGATIONS.json`). Every requirement the PRDs state is an
// obligation the rebuild must meet. It is CLOSED only by a `supported` verdict
// bound to the current text, at confidence other than `gap`, on authority other
// than the agent's own inference; FAILED when refuted, unsupported or citing
// evidence that does not resolve; OPEN otherwise. Two digests pin it:
// `ledgerId` names the requirement set (ids + fingerprints), `closureDigest`
// names its closure state — any change to a PRD, a verdict or a citation moves it.
// ---------------------------------------------------------------------------

export const OBLIGATIONS_FILE = "OBLIGATIONS.json";

export function buildObligations(pairs: ClaimEvidencePair[], verdicts: Verdict[], inv?: Inventory, external?: ReadonlySet<string>): ObligationLedger {
  const byId = new Map(verdicts.filter((v) => v.verdict).map((v) => [v.claimId, v]));
  const obligations: Obligation[] = pairs.map((p) => {
    const raw = byId.get(p.claimId);
    // A verdict judged other content (fingerprint moved) does not speak for this one.
    const v = raw && (!p.fingerprint || raw.fingerprint === p.fingerprint) ? raw : undefined;
    const evidence = v ? [v.evidenceRef] : [];
    let status: Obligation["status"] = "open";
    if (v && (v.verdict === "refuted" || v.verdict === "unsupported" || (inv && !resolveEvidence(v.evidenceRef, inv, external)))) status = "failed";
    else if (v && v.verdict === "supported" && v.authority !== "agent" && v.confidence !== "gap") status = "closed";
    return {
      id: p.claimId,
      feature: p.feature,
      requirement: p.claim,
      ...(p.fingerprint ? { fingerprint: p.fingerprint } : {}),
      evidence,
      verdict: v?.verdict ?? null,
      ...(v?.confidence ? { confidence: v.confidence } : {}),
      ...(v?.authority ? { authority: v.authority } : {}),
      status,
    };
  });
  const count = (s: Obligation["status"]) => obligations.filter((o) => o.status === s).length;
  return {
    version: 1,
    ledgerId: `ob_${sha256Hex(canonicalJson(obligations.map((o) => [o.id, o.fingerprint ?? o.requirement]))).slice(0, 16)}`,
    closureDigest: sha256Hex(canonicalJson(obligations)).slice(0, 16),
    total: obligations.length,
    closed: count("closed"),
    open: count("open"),
    failed: count("failed"),
    obligations,
  };
}

export function readObligations(outDir: string): ObligationLedger | undefined {
  try {
    return JSON.parse(readFileSync(join(outDir, OBLIGATIONS_FILE), "utf8")) as ObligationLedger;
  } catch {
    return undefined;
  }
}

/** Recompute and persist the ledger for the tree's current PRDs and verdicts. */
export function writeObligations(outDir: string, verdicts: Verdict[], derived?: ScoredPair[]): ObligationLedger {
  let pairs: ClaimEvidencePair[] = [];
  try {
    pairs = capPairs(outDir, derived ?? derivePairs(outDir), Number.MAX_SAFE_INTEGER).worklist.pairs;
  } catch {
    pairs = [];
  }
  const ledger = buildObligations(pairs, verdicts, readInventoryIfPresent(outDir), loadExternalEvidence(outDir));
  writeInTree(outDir, OBLIGATIONS_FILE, JSON.stringify(ledger, null, 2) + "\n");
  return ledger;
}

export function formatVerifyReport(r: VerifyResult): string {
  const lines: string[] = [];
  lines.push(`reconstruct --verify: ${r.adjudicated}/${r.pairs} requirement(s) adjudicated`);
  lines.push(`  supported: ${r.supported} · partial: ${r.partial} · refuted: ${r.refuted} · unsupported: ${r.unsupported}`);
  const c = r.confidence;
  if (r.inferenceOnly?.length) {
    lines.push(
      `  ${r.inferenceOnly.length} supported verdict(s) rest on agent inference alone — counted as partial (${r.inferenceOnly.slice(0, 6).join(", ")})`,
    );
  }
  if (r.obligations) {
    const o = r.obligations;
    lines.push(`  obligations: ${o.closed} closed · ${o.open} open · ${o.failed} failed — ledger ${o.ledgerId}, closure ${o.closureDigest} (OBLIGATIONS.json)`);
  }
  if (c && c.confirmed + c.inferred + c.gap > 0) {
    lines.push(`  confidence: ${c.confirmed} confirmed · ${c.inferred} inferred · ${c.gap} gap${c.unlabeled ? ` · ${c.unlabeled} unlabeled` : ""}`);
  }
  for (const f of r.failures.slice(0, 12)) {
    lines.push(`  ✗ ${f.claimId} (${f.evidenceRef}): ${f.verdict}${f.note ? " — " + f.note : ""}`);
  }
  if (r.unadjudicated.length) {
    lines.push(`  ⚠ ${r.unadjudicated.length} requirement(s) not fully adjudicated: ${r.unadjudicated.join(", ")}`);
  }
  if (r.ignored?.length) {
    lines.push(`  ⚠ ${r.ignored.length} ignored (unknown id): ${r.ignored.join(", ")} — not in VERIFY.todo.json (stale fragment?)`);
  }
  if (!r.ok) lines.push(`  ✗ some requirements are refuted or unsupported (invented)`);
  // No refusal among the verdicts says nothing of the requirements without one.
  else if (r.unadjudicated.length) lines.push(`  · no verdict refuses a requirement, but ${r.unadjudicated.length} requirement(s) still have no verdict`);
  else if (r.thin)
    lines.push(`  · no verdict refuses a requirement, but ${r.thin} of ${r.adjudicated} judged requirement(s) are not fully traced to the original source`);
  else lines.push(r.pairs ? `  ✓ every judged requirement traces to the original source` : `  · no requirement was judged`);
  return lines.join("\n");
}
