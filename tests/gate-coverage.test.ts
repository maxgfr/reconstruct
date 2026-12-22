import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { expressAdapter } from "../src/adapters/express.js";
import { checkFindings, checkOutput } from "../src/check.js";
import { detectCandidates } from "../src/detect/candidates.js";
import { orchestrateRun } from "../src/orchestrate.js";
import { mergeFeatures } from "../src/prd/bundle.js";
import { applyFindings, foldReview, runReview } from "../src/review.js";
import type { FileInfo } from "../src/types.js";
import { applyVerdicts, foldSemantic, runVerify, unverifiableLines } from "../src/verify.js";

// What the gate must SEE before it can judge it: every PRD of the tree, every
// requirement in it, and every `path:line` it cites.

const file = (path: string, lines: number): FileInfo => ({ path, ext: extname(path), size: 1, lines, category: "code", binary: false });

const prd = (requirement: string, criterion = "- Given a user, when they log in, then a session starts"): string =>
  `# Unit\n\n## Functional requirements\n\n${requirement}\n\n## Acceptance criteria\n\n${criterion}\n\n## Definition of done\n\n- [ ] done\n`;

function tree(requirement = "- The login route starts a session"): string {
  const out = mkdtempSync(join(tmpdir(), "rc-gate-"));
  const write = (rel: string, body: string): void => {
    mkdirSync(dirname(join(out, rel)), { recursive: true });
    writeFileSync(join(out, rel), body);
  };
  write(
    "inventory.json",
    JSON.stringify({
      repoName: "demo",
      stack: { frameworks: [], libraries: [] },
      files: [file("src/login.ts", 20), file("src/billing.ts", 9), file("src/a/util.ts", 5)],
      routes: [{ method: "POST", route: "/login", file: "src/login.ts", line: 3, kind: "api" }],
      features: [{ slug: "01-login", name: "Login", description: "", kind: "feature", files: ["src/login.ts"], routes: [] }],
    }),
  );
  write("REBUILD.md", "# Build\n");
  write("00-overview/PRD.md", "# Overview\n");
  write("architecture/ARCHITECTURE.md", "# Architecture\n");
  write("architecture/INTERFACES.md", "# Interfaces\n\n### POST /login\n");
  write("architecture/DATA-MODEL.md", "# Data\n\n### User\n");
  write("features/01-login/PRD.md", prd(requirement));
  return out;
}

const split = (out: string, slug: string, body: string): void => {
  mkdirSync(join(out, "features", slug), { recursive: true });
  writeFileSync(join(out, "features", slug, "PRD.md"), body);
};

/** Run both ledgers to green over whatever the tree offers, then return the gate's result. */
function converge(out: string): { errors: string[]; warnings: string[] } {
  runReview(out);
  writeFileSync(join(out, "f.json"), '{"findings":[]}');
  applyFindings(out, join(out, "f.json"));
  const { pairs } = runVerify(out);
  writeFileSync(
    join(out, "v.json"),
    JSON.stringify(pairs.map((p) => ({ claimId: p.claimId, verdict: "supported", confidence: "confirmed", authority: "source" }))),
  );
  applyVerdicts(out, join(out, "v.json"));
  return gate(out);
}

function gate(out: string): { errors: string[]; warnings: string[] } {
  const res = checkOutput(out);
  foldSemantic(out, res);
  foldReview(out, res);
  return res;
}

describe("a PRD the inventory does not list is still gated", () => {
  it("a split-out PRD joins both worklists and blocks a gate that never saw it", () => {
    const out = tree();
    expect(converge(out).errors).toEqual([]);
    split(out, "02-billing", prd("- Stripe charges 9.99 EUR per month"));
    const { errors } = gate(out);
    expect(errors.join("\n")).toMatch(/no adjudicated verdict/);
    expect(errors.join("\n")).toMatch(/feature\(s\) added since \(02-billing\)/);
    expect(runReview(out).units.map((u) => u.feature)).toEqual(["01-login", "02-billing"]);
    expect(runVerify(out).pairs.filter((p) => p.feature === "02-billing")).toHaveLength(2);
  });

  it("is judged against the whole capture, and an unsourced claim cannot borrow a citation", () => {
    const out = tree();
    split(out, "02-billing", prd("- The billing module rounds an amount", "- Zebras gallop northwards"));
    const pairs = runVerify(out).pairs.filter((p) => p.feature === "02-billing");
    expect(pairs.map((p) => p.evidenceRef)).toEqual(["src/billing.ts", "feature 02-billing"]);
    expect(converge(out).errors.join("\n")).toMatch(/semantic verification failed: 1 requirement/);
  });

  it("a renamed PRD is still verified, and the feature it left behind is named", () => {
    const out = tree();
    renameSync(join(out, "features", "01-login"), join(out, "features", "01-auth"));
    expect(runVerify(out).pairs.map((p) => p.feature)).toEqual(["01-auth", "01-auth"]);
    expect(checkFindings(checkOutput(out)).map((f) => f.code)).toContain("RC002_FEATURE_WITHOUT_PRD");
  });

  it("FEATURES.md carries it: it claims to hold every feature PRD", () => {
    const out = tree();
    const inv = JSON.parse(readFileSync(join(out, "inventory.json"), "utf8"));
    const artifacts = [
      { relPath: "features/01-login/PRD.md", content: "# Login\n" },
      { relPath: "features/02-billing/PRD.md", content: "# Billing\n" },
    ];
    expect(mergeFeatures(artifacts, { ...inv, generatedWith: "x" }, {} as never)).toContain("Billing");
  });
});

describe("a requirement --verify cannot see is reported", () => {
  it("names paragraphs and table rows, not intros, notes or continuations", () => {
    const body =
      "The unit must:\n\n1. Log a user in\n   and keep the session\nfor a day\n\n_Taken from the source._\n\nIt also charges 9.99 EUR.\n\n" +
      "| # | Requirement |\n| --- | --- |\n| 9 | Stripe charges |\n\n```\ncode line\n```";
    expect(unverifiableLines(prd(body))).toEqual(["It also charges 9.99 EUR.", "| 9 | Stripe charges |"]);
  });

  it("warns, and fails the semantic gate when a PRD offers nothing else", () => {
    const out = tree();
    split(out, "02-billing", prd("Stripe charges 9.99 EUR per month.", "It charges once."));
    const { errors, warnings } = converge(out);
    expect(warnings.join("\n")).toMatch(/02-billing\/PRD\.md: 2 line\(s\) under the requirement headings/);
    expect(errors.join("\n")).toMatch(/requirements the gate cannot verify \(02-billing\)/);
  });

  it("offers a requirement written without spaces between words", () => {
    expect(runVerify(tree("- 毎月の請求書を送信する")).pairs.map((p) => p.claim)).toContain("毎月の請求書を送信する");
  });
});

describe("path:line citations in the prose", () => {
  const cite = (text: string): { errors: string[]; warnings: string[] } => checkOutput(tree(`- The login route starts a session (${text})`));

  it("refuses a line past the end of the file, in the original path or its copy", () => {
    for (const ref of ["src/login.ts:21", "`src/login.ts:4-99`", "src/login.ts:0", "../../source/01-login/src/login.ts:21"]) {
      const { errors } = cite(ref);
      expect(errors, ref).toHaveLength(1);
      expect(errors[0]).toMatch(/the file has 20 line\(s\)/);
    }
  });

  it("accepts a real line, and leaves hosts, times and versions alone", () => {
    for (const ref of ["src/login.ts:20", "src/login.ts:3-9", "a/util.ts:5", "example.com:8080", "http://x.ts:99", "at 10:30", "v1.2:3"]) {
      expect(cite(ref), ref).toEqual({ errors: [], warnings: [] });
    }
  });

  it("only warns when the file may simply have been excluded from the walk", () => {
    expect(cite("src/ghost.ts:3").warnings.join()).toMatch(/src\/ghost\.ts:3, a file the analyzer did not see/);
    expect(cite("util.ts:400")).toMatchObject({ errors: [], warnings: [expect.stringMatching(/the file has 5 line/)] });
  });
});

it("--check --repo on a missing directory says so, instead of calling every file gone", () => {
  const findings = checkFindings(checkOutput(tree(), { repo: join(tmpdir(), "rc-no-such-repo") }));
  expect(findings.map((f) => f.code)).toEqual(["RC003_NO_REPO"]);
});

describe("scaffold facts", () => {
  const repoOf = (files: Record<string, string>): { repo: string; infos: FileInfo[] } => {
    const repo = mkdtempSync(join(tmpdir(), "rc-facts-"));
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), body);
    }
    return { repo, infos: Object.keys(files).map((p) => file(p, 1)) };
  };

  it.each([
    ["property reads", "routes.forEach((r) => { router.use(r.path, r.route); });", "{ path: '/auth', route: auth }"],
    ["destructured", "routes.forEach(({ path, route }) => router.use(path, route));", "{ route: auth, path: '/auth' }"],
    ["for…of", "for (const x of routes) router.use(x.path, guard, x.route);", "{ path: '/auth', dev: true, route: auth }"],
  ])("express: a router mounted from a table keeps its prefix (%s)", (_name, loop, row) => {
    const { repo, infos } = repoOf({
      "app.js": "const app = require('express')();\napp.use('/v1', require('./routes'));\n",
      "routes/index.js": `const express = require('express');\nconst auth = require('./auth');\nconst router = express.Router();\nconst routes = [${row}];\n${loop}\nmodule.exports = router;\n`,
      "routes/auth.js": "const router = require('express').Router();\nrouter.post('/login', h);\nmodule.exports = router;\n",
    });
    expect(expressAdapter.detectRoutes(infos, repo).map((r) => r.route)).toEqual(["/v1/auth/login"]);
  });

  it("an API's auth tokens are not design tokens", () => {
    const { repo, infos } = repoOf({
      "src/config/tokens.js": "module.exports = { ACCESS: 'access', REFRESH: 'refresh' };\n",
      "src/ui/tokens.js": "export const tokens = { primary: '#336699' };\n",
    });
    expect(detectCandidates(repo, infos, {} as never).designSystemCandidates).toEqual(["src/ui/tokens.js"]);
  });
});

it("a command printed for a path with a space or a quote runs as pasted", () => {
  const out = join(mkdtempSync(join(tmpdir(), "rc-paste-")), "l'app réelle");
  cpSync(tree(), out, { recursive: true });
  const engine = join(process.cwd(), "scripts", "analyze.mjs");
  orchestrateRun(out, engine, {});
  const runbook = readFileSync(join(out, "orchestration", "RUNBOOK.md"), "utf8");
  // The phase table and the numbered steps are written by different code: run both.
  const commands = [...runbook.matchAll(/`(node [^`]+ --verify --out [^`]+)`/g)].map((m) => m[1] as string);
  expect(commands).toHaveLength(2);
  for (const command of commands) {
    const run = spawnSync("sh", ["-c", command.replace(/^node/, `'${process.execPath}'`)], { encoding: "utf8" });
    expect(run.status, command).toBe(0);
    expect(run.stderr).toContain("2 requirement↔evidence pair(s)");
  }
});
