import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyze } from "../src/analyze.js";
import { writeOutput } from "../src/output.js";
import { render } from "../src/prd/render.js";
import { isSecretDotenv, redactDotenv } from "../src/redact.js";
import type { Fidelity, Options } from "../src/types.js";

// Secret values never leave the analyzed repo: a live dotenv file's copy keeps
// its key names (what the rebuild needs) and drops its values (what it must not
// carry). Templates such as .env.example are documentation and stay verbatim.

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

describe("isSecretDotenv", () => {
  it("flags live dotenv files and leaves templates and other files alone", () => {
    for (const n of [".env", ".env.local", ".env.production", ".env.development.local", ".envrc", ".env.vault"]) expect(isSecretDotenv(n), n).toBe(true);
    for (const n of [
      ".env.example",
      ".env.sample",
      ".env.template",
      ".env.dist",
      ".env.defaults",
      ".env.local.example",
      ".env.schema",
      "env.ts",
      "config.env.ts",
      "package.json",
      ".environment.md",
    ])
      expect(isSecretDotenv(n), n).toBe(false);
  });
});

describe("redactDotenv", () => {
  it("keeps keys, comments, blank lines and the line count; drops every value", () => {
    const input = [
      "# Stripe",
      "STRIPE_SECRET_KEY=sk_live_abc123",
      "export DB_URL='postgres://u:p@h/db'",
      "",
      "EMPTY=",
      "SPACED = value with spaces # trailing",
      'PRIVATE_KEY="-----BEGIN PRIVATE KEY-----',
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
      '-----END PRIVATE KEY-----"',
      "AFTER=still-secret",
      "-----BEGIN STRAY-----",
      "",
    ].join("\r\n");
    const out = redactDotenv(input);
    expect(out.split("\r\n")).toEqual(["# Stripe", "STRIPE_SECRET_KEY=", "export DB_URL=", "", "EMPTY=", "SPACED =", "PRIVATE_KEY=", "", "", "AFTER=", "", ""]);
    for (const secret of ["sk_live", "u:p@h", "value with", "MIIE", "BEGIN", "END", "still-secret"]) expect(out).not.toContain(secret);
  });

  it("closes a quoted value on the same line, and honours escaped quotes", () => {
    expect(redactDotenv('A="x \\" y"\nB=z\n')).toBe("A=\nB=\n");
    expect(redactDotenv("A='one'\nB=two")).toBe("A=\nB=");
  });
});

describe("the output tree carries key names, never secret values", () => {
  const repo = mkdtempSync(join(tmpdir(), "rc-redact-"));
  temps.push(repo);
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app", version: "1.0.0" }));
  writeFileSync(join(repo, ".env"), "API_KEY=sk_live_SECRET123\nDATABASE_URL=postgres://admin:hunter2@db/app\n");
  writeFileSync(join(repo, ".env.example"), "API_KEY=your-key-here\nPORT=3000\n");
  writeFileSync(join(repo, "src", "index.js"), "console.log(process.env.API_KEY, process.env.DATABASE_URL);\n");

  const run = (fidelity: Fidelity) => {
    const out = join(repo, `..`, `${repo.split("/").pop()}-out-${fidelity}`);
    temps.push(out);
    const opts: Options = {
      repo,
      out,
      mode: "preserve",
      level: "light",
      fidelity,
      granularity: "coarse",
      include: [],
      exclude: [],
      json: false,
      maxEmbedBytes: 16000,
      merge: false,
      summary: false,
      features: false,
      specs: false,
      standalone: false,
      scratch: false,
      plan: "",
      tdd: false,
      check: false,
    };
    const inv = analyze(opts);
    writeOutput(render(inv, opts), opts);
    return { out, inv };
  };

  const allText = (dir: string): string =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => readFileSync(join(d.parentPath, d.name), "utf8"))
      .join("\n");

  it("mirror: data/config and source copies are redacted, the template is verbatim, names are kept", () => {
    const { out, inv } = run("mirror");
    expect(readFileSync(join(out, "data", "config", ".env"), "utf8")).toBe("API_KEY=\nDATABASE_URL=\n");
    expect(readFileSync(join(out, "data", "config", ".env.example"), "utf8")).toBe("API_KEY=your-key-here\nPORT=3000\n");
    expect(inv.envVars).toEqual(expect.arrayContaining(["API_KEY", "DATABASE_URL", "PORT"]));
    const text = allText(out);
    expect(text).not.toContain("sk_live_SECRET123");
    expect(text).not.toContain("hunter2");
  });

  it("embed: no PRD embeds a secret value", () => {
    const { out } = run("embed");
    const text = allText(out);
    expect(text).not.toContain("sk_live_SECRET123");
    expect(text).not.toContain("hunter2");
  });
});
