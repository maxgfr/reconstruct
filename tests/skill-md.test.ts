import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parse } from "yaml";

// Guards that the published SKILL.md stays installable via `npx skills add`.
// The `skills` CLI (vercel-labs/skills) discovers a skill by reading SKILL.md,
// extracting the frontmatter with this exact regex, and `parse()`-ing it with the
// `yaml` package. If that parse throws — or name/description are missing — it
// SILENTLY drops the skill and reports "No skills found". The original break: the
// long `description:` was an unquoted YAML scalar containing `: ` sequences (e.g.
// "Keywords: …"), which `yaml` reads as a nested mapping and rejects.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The skill is packaged under skills/reconstruct/ (not at the repo root) so that
// `npx skills add` bundles the engine + references with the SKILL.md — a root
// SKILL.md would be installed alone. See scripts/verify-skill-bundle.mjs.
const SKILL_DIR = join(ROOT, "skills", "reconstruct");
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

describe("SKILL.md is installable by the `skills` CLI", () => {
  const raw = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
  const match = raw.match(FRONTMATTER_RE);
  const frontmatter = match?.[1] ?? "";

  it("has a frontmatter block", () => {
    expect(match).not.toBeNull();
    expect(frontmatter.length).toBeGreaterThan(0);
  });

  it("parses as YAML without throwing", () => {
    expect(() => parse(frontmatter)).not.toThrow();
  });

  it("exposes a non-empty string name and description", () => {
    const data = parse(frontmatter) as Record<string, unknown>;
    expect(typeof data.name).toBe("string");
    expect((data.name as string).length).toBeGreaterThan(0);
    expect(typeof data.description).toBe("string");
    expect((data.description as string).length).toBeGreaterThan(0);
  });

  it("keeps the description within the 1024-char ecosystem cap", () => {
    const data = parse(frontmatter) as Record<string, unknown>;
    expect((data.description as string).length).toBeLessThanOrEqual(1024);
  });

  it("describes the brainstorm capability", () => {
    const data = parse(frontmatter) as Record<string, unknown>;
    expect((data.description as string).toLowerCase()).toContain("brainstorm");
  });

  // An agent reads SKILL.md on every run and a reference when a step needs it, so
  // both cost context each time. --help already carries the flags, and the
  // scaffold's callouts say what each section needs.
  it("keeps SKILL.md and the references short", () => {
    expect(statSync(join(SKILL_DIR, "SKILL.md")).size).toBeLessThanOrEqual(10_000);
    const refs = join(SKILL_DIR, "references");
    const tooLong = readdirSync(refs)
      .filter((name) => name.endsWith(".md"))
      .filter((name) => statSync(join(refs, name)).size > 8_500);
    expect(tooLong).toEqual([]);
  });
});
