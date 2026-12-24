import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The gates on the committed bundle and the finished example tree, which passes
// `--check --semantic`. Each case breaks one thing the gates once let through.

const BUNDLE = fileURLToPath(new URL("../scripts/analyze.mjs", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../assets/example-output", import.meta.url));
const CORE = join("features", "01-core", "PRD.md");

let dir: string;
let out: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "rc-gate-")));
  out = join(dir, "out");
  cpSync(EXAMPLE, out, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [BUNDLE, ...args], { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, text: r.stdout + r.stderr };
}
const check = (...extra: string[]) => cli("--check", ...extra, "--out", out);
const edit = (rel: string, change: (text: string) => string) => writeFileSync(join(out, rel), change(readFileSync(join(out, rel), "utf8")));

it("the example passes as it is", () => {
  expect(check("--semantic").status).toBe(0);
});

describe("a verdict outside the vocabulary", () => {
  it("fails the check, for every row and for a single one, even with --allow-unverified", () => {
    edit("VERIFY.json", (s) => s.replace('"verdict": "supported"', '"verdict": "pending"'));
    for (const extra of [[], ["--allow-unverified"]]) {
      const r = check("--semantic", ...extra);
      expect(r.status).toBe(1);
      expect(r.text).toMatch(/1 malformed verdict entry .*supported\|partial\|refuted\|unsupported/);
    }
    edit("VERIFY.json", (s) => s.replaceAll('"verdict": "supported"', '"verdict": "pending"'));
    expect(check("--semantic").status).toBe(1);
  });
});

describe("review findings", () => {
  const apply = (findings: unknown) => {
    const file = join(dir, "findings.json");
    writeFileSync(file, JSON.stringify(findings));
    return cli("--review", "--apply", file, "--out", out);
  };
  beforeEach(() => {
    edit(CORE, (s) => `${s}\n`);
    expect(cli("--review", "--out", out).status).toBe(0);
  });
  const stored = () => readFileSync(join(out, "REVIEW.json"), "utf8");

  it("a finding that names no feature is refused with its text, and the ledger does not move", () => {
    const ledger = stored();
    for (const finding of [
      { problem: "No permission checks" },
      { feature: "  ", problem: "No permission checks" },
      { feature: null, problem: "No permission checks" },
    ]) {
      const r = apply({ findings: [{ severity: "blocker", ...finding }] });
      expect(r.status).toBe(1);
      expect(r.text).toContain("No permission checks");
      expect(r.text).toContain("missing `feature`");
    }
    expect(stored()).toBe(ledger);
  });

  it("a file of another shape is not a clean review; an empty list is", () => {
    for (const shape of [{}, { finding: [] }, { findings: {} }, "none", { units: [{ feature: "01-core", findings: "x" }] }, [null]]) {
      expect(apply(shape).status, JSON.stringify(shape)).toBe(1);
    }
    expect(apply({ findings: [] }).status).toBe(0);
    expect(apply({ units: [{ feature: "01-core", findings: [] }] }).status).toBe(0);
  });

  it("a finding inside a unit takes that unit's feature", () => {
    const r = apply({ units: [{ feature: "01-core", findings: [{ severity: "blocker", problem: "p", feature: null }] }] });
    expect(r.status).toBe(1);
    expect(JSON.parse(stored()).failures[0].feature).toBe("01-core");
  });

  it("two blockers written in another alphabet stay two", () => {
    const f = (problem: string) => ({ feature: "01-core", severity: "blocker", category: "requirements", problem });
    apply({ findings: [f("Нет проверки прав"), f("Нет обработки ошибок")] });
    expect(JSON.parse(stored()).blockers).toBe(2);
  });

  it("a ledger edited to hide a blocker still fails", () => {
    apply({ findings: [{ feature: "01-core", severity: "blocker", problem: "p" }] });
    const hide = (change: Record<string, unknown>) =>
      edit("REVIEW.json", (s) => {
        const r = JSON.parse(s);
        return JSON.stringify({ ...r, ok: true, failures: [], findings: [{ ...r.findings[0], ...change }] });
      });
    hide({ severity: "low-ish" });
    expect(check("--semantic").text).toContain("buildability review failed");
    hide({ severity: "blocker", feature: undefined });
    expect(check("--semantic").text).toContain("buildability review failed");
  });
});

describe("requirements the worklist cannot see", () => {
  const add = (line: string) => edit(CORE, (s) => s.replace("## Functional requirements\n", `## Functional requirements\n\n${line}\n`));
  const pairs = () => {
    expect(cli("--verify", "--max-verify", "500", "--out", out).status).toBe(0);
    return JSON.parse(readFileSync(join(out, "VERIFY.todo.json"), "utf8")).pairs as { claim: string }[];
  };

  it("a requirement is offered in any alphabet, and when it holds only common words", () => {
    const n = pairs().length;
    const lines = [
      "Удалять все данные через пять дней.",
      "Διαγραφή όλων των δεδομένων μετά από πέντε ημέρες.",
      "حذف جميع البيانات بعد خمسة أيام.",
      "사용자는 로그인할 수 있다.",
      "Écrêté à zéro.",
      "删除所有数据。",
      "Log a user in",
    ];
    add(lines.map((l) => `- ${l}`).join("\n"));
    const claims = pairs().map((p) => p.claim);
    expect(claims).toHaveLength(n + lines.length);
    for (const l of lines) expect(claims).toContain(l);
  });

  it("an item too short to judge is flagged instead of skipped in silence", () => {
    const n = pairs().length;
    add("- Аутентификация\n- Login");
    expect(pairs()).toHaveLength(n);
    const r = check("--json");
    const found = JSON.parse(r.stdout).findings.find((f: { code: string }) => f.code === "RC032_UNVERIFIABLE_REQUIREMENT");
    expect(found?.message).toMatch(/2 line\(s\).*Аутентификация/);
  });

  it("'None', a group heading and a callout are not flagged", () => {
    add("- None.\n- N/A\n- Login:\n  - The user signs in with a password.");
    expect(check().text).not.toContain("never offers them");
  });
});

describe("a feature named like a ground-truth directory", () => {
  it("is checked like any other", () => {
    for (const name of ["data", "source", "orchestration"]) {
      mkdirSync(join(out, "features", name));
      writeFileSync(join(out, "features", name, "PRD.md"), "> 🧠 fill this in\n");
      const r = check();
      expect(r.status, name).toBe(1);
      expect(r.text).toContain(`features/${name}/PRD.md: 1 unresolved`);
      rmSync(join(out, "features", name), { recursive: true });
    }
  });

  it("while the copies at the top of the tree stay out of the scan", () => {
    for (const name of ["data", "source", "orchestration"]) {
      mkdirSync(join(out, name), { recursive: true });
      writeFileSync(join(out, name, "NOTES.md"), "> 🧠 fill this in\n");
    }
    expect(check().status).toBe(0);
  });
});

describe("citations", () => {
  const file = "app/api/users/route.ts"; // six lines
  const cite = (text: string) => {
    const body = readFileSync(join(EXAMPLE, "REBUILD.md"), "utf8");
    writeFileSync(join(out, "REBUILD.md"), `${body}\n${text}\n`);
    return check();
  };

  it("a line past the end fails whatever punctuation follows it", () => {
    for (const text of [
      `See ${file}:999.`,
      `See ${file}:999...`,
      `See ${file}:2-999.`,
      `See ${file}:999.Then stop.`,
      `(${file}:999).`,
      `_${file}:999_`,
      `**${file}:999**.`,
      `“${file}:999”`,
      `${file}:999; ${file}:1`,
    ]) {
      const r = cite(text);
      expect(r.status, text).toBe(1);
      expect(r.text, text).toContain("but the file has 6 line(s)");
    }
  });

  it("a right citation, a decimal and a host pass", () => {
    for (const text of [`See ${file}:6.`, `_${file}:3_`, `${file}:999.5`, "https://example.com:8080."]) expect(cite(text).status, text).toBe(0);
  });

  it("a path with an accent is read whole", () => {
    edit("inventory.json", (s) => {
      const inv = JSON.parse(s);
      inv.files.push({ ...inv.files.find((f: { path: string }) => f.path === file), path: "app/équipe/été.ts" });
      return JSON.stringify(inv, null, 2);
    });
    expect(cite("See app/équipe/été.ts:999.").text).toContain("app/équipe/été.ts:999, but the file has 6 line(s)");
    expect(cite("See app/équipe/été.ts:6.").text).not.toContain("équipe");
  });
});

describe("--json writes nothing", () => {
  it("is refused with exit 2, before any write, by the modes that write", () => {
    const fresh = join(dir, "fresh");
    const listing = () => readdirSync(out, { recursive: true }).sort();
    const files = listing();
    rmSync(join(out, "UNKNOWNS.json"), { force: true });
    for (const mode of ["--brainstorm", "--verify", "--review", "--orchestrate"]) {
      for (const target of [fresh, out]) {
        const r = cli(mode, "--json", "--out", target);
        expect(r.status, mode).toBe(2);
        expect(r.text).toContain(mode);
      }
    }
    expect(cli("--install-rea", "--json").status).toBe(2);
    expect(existsSync(fresh)).toBe(false);
    expect(listing()).toEqual(files.filter((f) => f !== "UNKNOWNS.json"));
  });

  it("--unknowns --json prints the seeded ledger without saving it", () => {
    rmSync(join(out, "UNKNOWNS.json"), { force: true });
    const r = cli("--unknowns", "--json", "--out", out);
    expect(r.status, r.text).toBe(0);
    expect(JSON.parse(r.stdout).unknowns.length).toBeGreaterThan(0);
    expect(existsSync(join(out, "UNKNOWNS.json"))).toBe(false);
  });

  it("--unknowns --json refuses --apply, which saves the ledger", () => {
    rmSync(join(out, "UNKNOWNS.json"), { force: true });
    const updates = join(dir, "updates.json");
    writeFileSync(updates, JSON.stringify([{ question: "Which warehouse?" }]));
    const r = cli("--unknowns", "--json", "--apply", updates, "--out", out);
    expect(existsSync(join(out, "UNKNOWNS.json"))).toBe(false);
    expect(r.status).toBe(2);
    expect(r.text).toContain("--unknowns --apply");
  });
});
