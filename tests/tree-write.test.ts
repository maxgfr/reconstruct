import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Black box, on the committed bundle: nothing the engine writes or deletes may
// leave the output directory, whatever symbolic links that directory holds, and
// it never replaces a file it did not write without being told to.

const BUNDLE = fileURLToPath(new URL("../scripts/analyze.mjs", import.meta.url));
const EXAMPLE_PLAN = fileURLToPath(new URL("./fixtures/scratch-plan/example.plan.json", import.meta.url));

let dir: string;
let repo: string;
let out: string;
let notes: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "rc-write-")));
  repo = join(dir, "repo");
  out = join(dir, "out");
  notes = join(dir, "notes.md");
  mkdirSync(repo);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }));
  writeFileSync(join(repo, "index.js"), "export const a = 1;\n");
  writeFileSync(notes, "mine\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [BUNDLE, ...args], { encoding: "utf8" });
  return { status: r.status, text: r.stdout + r.stderr };
}
const scaffold = (...extra: string[]) => cli("--repo", repo, "--out", out, ...extra);

describe("links inside --out", () => {
  it("a run refuses to write through a link that leaves the tree, before writing anything", () => {
    mkdirSync(out);
    symlinkSync("../notes.md", join(out, "SUMMARY.md"));
    const r = scaffold();
    expect(r.status).toBe(1);
    expect(r.text).toContain("SUMMARY.md");
    expect(r.text).toContain("symbolic link");
    expect(readFileSync(notes, "utf8")).toBe("mine\n");
    expect(readdirSync(out)).toEqual(["SUMMARY.md"]);
  });

  it("the same holds for a linked directory, a copied file, a dangling link and --force", () => {
    const outside = join(dir, "outside");
    for (const [link, target] of [
      ["features", outside],
      ["data", outside],
      ["REBUILD.md", join(dir, "created-by-a-dangling-link.md")],
    ] as const) {
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out);
      mkdirSync(outside, { recursive: true });
      symlinkSync(target, join(out, link));
      expect(scaffold("--force").status, link).toBe(1);
      expect(readdirSync(outside), link).toEqual([]);
      expect(existsSync(join(dir, "created-by-a-dangling-link.md"))).toBe(false);
    }
  });

  it("still writes when --out itself is a link, and through a link that stays inside", () => {
    mkdirSync(join(dir, "real", "kept"), { recursive: true });
    symlinkSync(join(dir, "real"), out);
    symlinkSync("kept", join(dir, "real", "architecture"));
    expect(scaffold().status).toBe(0);
    expect(existsSync(join(dir, "real", "kept", "INTERFACES.md"))).toBe(true);
  });

  it("every other command that writes a file refuses the same way", () => {
    const cases: [string, string[]][] = [
      ["VERIFY.md", ["--verify"]],
      ["VERIFY.todo.json", ["--verify"]],
      ["REVIEW.md", ["--review"]],
      ["REVIEW.todo.json", ["--review"]],
      ["UNKNOWNS.json", ["--unknowns"]],
      ["BRAINSTORM.md", ["--brainstorm"]],
      ["orchestration", ["--orchestrate"]],
      ["SPECS.md", ["--specs"]],
      ["RECONSTRUCTION.md", ["--merge"]],
    ];
    expect(scaffold().status).toBe(0);
    for (const [file, args] of cases) {
      // A dangling link: a write that follows it creates the target.
      const target = join(dir, `target-of-${file}`);
      symlinkSync(target, join(out, file));
      const r = cli(...args, "--out", out);
      expect(r.status, `${file}: ${r.text}`).toBe(1);
      expect(existsSync(target), file).toBe(false);
      rmSync(join(out, file));
    }
  });

  it("pruning a stale file never reaches through a linked directory", () => {
    expect(scaffold("--features").status).toBe(0);
    // The next run does not generate `gone/notes.md`; the manifest says the engine wrote it.
    const manifest = join(out, ".reconstruct-generated.json");
    const m = JSON.parse(readFileSync(manifest, "utf8"));
    const outside = join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "notes.md"), readFileSync(join(out, "FEATURES.md")));
    m.artifacts["gone/notes.md"] = m.artifacts["FEATURES.md"];
    writeFileSync(manifest, JSON.stringify(m));
    symlinkSync(outside, join(out, "gone"));
    expect(scaffold().status).toBe(0);
    expect(existsSync(join(outside, "notes.md"))).toBe(true);
  });
});

describe("files reconstruct did not write", () => {
  it("a run into a directory that is not a reconstruction keeps the files already there", () => {
    mkdirSync(out);
    writeFileSync(join(out, "SUMMARY.md"), "# My book\n");
    const r = scaffold();
    expect(r.status).toBe(1);
    expect(r.text).toMatch(/SUMMARY\.md.*--force/);
    expect(readdirSync(out)).toEqual(["SUMMARY.md"]);
    const s = cli("--scratch", "--plan", EXAMPLE_PLAN, "--out", out);
    expect(s.status).toBe(1);
    expect(readFileSync(join(out, "SUMMARY.md"), "utf8")).toBe("# My book\n");
    expect(scaffold("--force").status).toBe(0);
    expect(readFileSync(join(out, "SUMMARY.md"), "utf8")).toContain("reconstruction summary");
  });

  it("unrelated files do not get in the way, and a re-run over its own tree still works", () => {
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "x");
    expect(scaffold().status).toBe(0);
    expect(scaffold().status).toBe(0);
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("x");
  });
});

describe("mirror copies onto files reconstruct did not write", () => {
  it("a file already at a copy's destination stops the run, and --force replaces it", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rc-foreign-copy-")));
    const repo = join(base, "repo");
    const out = join(base, "out");
    const notes = join(out, "data", "config", "package.json");
    mkdirSync(repo);
    writeFileSync(join(repo, "package.json"), '{"name":"demo"}');
    mkdirSync(join(out, "data", "config"), { recursive: true });
    writeFileSync(notes, "my notes");
    const run = (...extra: string[]) => spawnSync(process.execPath, [BUNDLE, "--repo", repo, "--out", out, ...extra], { encoding: "utf8" });
    const refused = run();
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("data/config/package.json");
    expect(readFileSync(notes, "utf8")).toBe("my notes");
    expect(readdirSync(out)).toEqual(["data"]);
    expect(run("--force").status).toBe(0);
    expect(readFileSync(notes, "utf8")).toContain("demo");
    rmSync(base, { recursive: true, force: true });
  });
});
