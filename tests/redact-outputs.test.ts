import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTool } from "../src/mcp/handlers.js";
import { REDACTED, redactSecrets } from "../src/redact.js";

// One repo that holds a secret in every place the engine reads, and one check:
// no output carries any of them. Outputs are the tree at each fidelity, stdout,
// stderr, the MCP answers and the errors.

const BUNDLE = fileURLToPath(new URL("../scripts/analyze.mjs", import.meta.url));

// Assembled at run time, so no secret-shaped literal sits in the repo.
const TOKEN_BODY = "aB3dE5".repeat(6);
const SECRETS = {
  token: `ghp_${TOKEN_BODY}`,
  urlPassword: "FakePassword123",
  urlToken: "0a1b2c3d4e5f60718293",
  urlParam: "Zq81mmXk92pL",
  scriptEnv: "correct-horse-battery",
  scriptFlag: "Tr0ub4dor-and-3",
  accented: "Ab12xyz8901234é",
  decomposed: "Ab12xyz5678901e\u0301",
  cyrillic: "Пароль-2024-секрет",
  latin1: "Passé-composé-99",
  utf16: "Wide-pâte-7788",
};
const CANARIES = [TOKEN_BODY, SECRETS.urlPassword.slice(-6), ...Object.values(SECRETS).filter((s) => s !== SECRETS.token), "8901234é", "5678901e\u0301"];

let dir: string;
let repo: string;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "rc-leak-")));
  repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "broken"));
  writeFileSync(
    join(repo, "package.json"),
    JSON.stringify(
      {
        name: "app",
        workspaces: ["broken"],
        scripts: {
          deploy: `GH_TOKEN=${SECRETS.token} node deploy.js`,
          migrate: `DB_PASSWORD=${SECRETS.scriptEnv} node migrate.js --admin-password ${SECRETS.scriptFlag}`,
          fetch: `curl "https://api.invalid.example/v1?limit=10&api_key=${SECRETS.urlParam}"`,
        },
        dependencies: {
          lib: `git+https://bot:${SECRETS.urlPassword}@invalid.example/lib.git`,
          lib2: `git+https://${SECRETS.urlToken}@invalid.example/lib2.git`,
          "auth-token": "^12.10.0-rc.1",
        },
      },
      null,
      2,
    ),
  );
  // Not JSON: Node quotes the ten characters around the fault, here half a password.
  writeFileSync(join(repo, "broken", "package.json"), `{"password":"${SECRETS.urlPassword}","a": x}`);
  writeFileSync(
    join(repo, "src", "index.js"),
    `const password = "${SECRETS.accented}";\nconst secret = "${SECRETS.decomposed}";\nexport const apiKey = "${SECRETS.cyrillic}";\nexport const port = 3000;\n`,
  );
  writeFileSync(join(repo, "src", "settings.py"), Buffer.from(`PASSWORD = "${SECRETS.latin1}"\nNAME = "café"\n`, "latin1"));
  writeFileSync(join(repo, "docker-compose.yml"), Buffer.from(`\ufeffname: x\npassword: ${SECRETS.utf16}\n`, "utf16le"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function leaks(text: string): string[] {
  return CANARIES.filter((c) => text.includes(c) || text.includes(JSON.stringify(c).slice(1, -1)));
}
/** Every file of a tree, in each encoding a reader could use. */
function treeText(root: string): string {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name)))
    .map((b) => `${b.toString("utf8")}\n${b.toString("latin1")}\n${b.subarray(0, b.length - (b.length % 2)).toString("utf16le")}`)
    .join("\n");
}
function cli(...args: string[]) {
  const r = spawnSync(process.execPath, [BUNDLE, ...args], { encoding: "utf8" });
  return { status: r.status, text: r.stdout + r.stderr, stdout: r.stdout };
}

describe("no output carries a secret", () => {
  for (const fidelity of ["mirror", "embed", "describe"]) {
    it(`the ${fidelity} tree, its bundles and the terminal`, () => {
      const out = join(dir, `out-${fidelity}`);
      const r = cli("--repo", repo, "--out", out, "--fidelity", fidelity, "--merge", "--features", "--specs", "--rea", "off");
      expect(r.status, r.text).toBe(0);
      expect(leaks(r.text)).toEqual([]);
      expect(leaks(treeText(out))).toEqual([]);
      // The facts around the secrets stay.
      const inv = JSON.parse(readFileSync(join(out, "inventory.json"), "utf8"));
      expect(inv.scripts.migrate).toBe(`DB_PASSWORD=${REDACTED} node migrate.js --admin-password ${REDACTED}`);
      expect(inv.scripts.fetch).toBe(`curl "https://api.invalid.example/v1?limit=10&api_key=${REDACTED}"`);
      expect(inv.dependencies[0].runtime).toEqual({
        lib: `git+https://bot:${REDACTED}@invalid.example/lib.git`,
        lib2: `git+https://${REDACTED}@invalid.example/lib2.git`,
        "auth-token": "^12.10.0-rc.1",
      });
      expect(inv.warnings.join("\n")).toContain("malformed broken/package.json");
    });
  }

  it("--json, and --json with the file excluded, which is then not read for its scripts", () => {
    const all = cli("--repo", repo, "--json");
    expect(leaks(all.text)).toEqual([]);
    expect(Object.keys(JSON.parse(all.stdout).scripts)).toEqual(["deploy", "migrate", "fetch"]);
    const excluded = cli("--repo", repo, "--json", "--exclude", "package.json");
    expect(leaks(excluded.text)).toEqual([]);
    expect(JSON.parse(excluded.stdout).scripts).toEqual({});
  });

  it("a copy keeps the encoding of its original", () => {
    const out = join(dir, "out-mirror");
    const find = (name: string) => {
      const e = readdirSync(out, { recursive: true, withFileTypes: true }).find((x) => x.name === name);
      return readFileSync(join(e?.parentPath ?? "", name));
    };
    expect(find("settings.py").toString("latin1")).toBe(`PASSWORD = "${REDACTED}"\nNAME = "café"\n`);
    expect(find("docker-compose.yml").toString("utf16le")).toBe(`\ufeffname: x\npassword: ${REDACTED}\n`);
  });

  it("the greenfield path: a plan is redacted like a repo", () => {
    const plan = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/scratch-plan/example.plan.json", import.meta.url)), "utf8"));
    plan.project.summary = `Books. Staging is https://bot:${SECRETS.urlPassword}@invalid.example/ with DB_PASSWORD=${SECRETS.scriptEnv}`;
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan));
    const out = join(dir, "out-scratch");
    const r = cli("--scratch", "--plan", file, "--out", out);
    expect(r.status, r.text).toBe(0);
    expect(leaks(r.text + treeText(out) + cli("--scratch", "--plan", file, "--json").text)).toEqual([]);
  });

  it("an error message does not quote the input it failed on", () => {
    const file = join(dir, "bad.json");
    writeFileSync(file, `{"a": ${SECRETS.urlPassword}}`); // quoted whole by Node
    for (const args of [
      ["--scratch", "--plan", file, "--out", join(dir, "never")],
      ["--verify", "--apply", file, "--out", join(dir, "out-mirror")],
      ["--review", "--apply", file, "--out", join(dir, "out-mirror")],
      ["--unknowns", "--apply", file, "--out", join(dir, "out-mirror")],
      ["--compare", file, "--original", repo, "--rebuilt", dir],
    ]) {
      const r = cli(...args);
      expect(r.status, args[0]).toBe(1);
      expect(r.text, args[0]).toMatch(/JSON/);
      expect(r.text, args[0]).not.toContain(SECRETS.urlPassword.slice(0, 6));
    }
  });

  it("--compare --json: what the compared programs printed, in both forms", () => {
    const [a, b] = [join(dir, "a"), join(dir, "b")];
    for (const d of [a, b]) {
      mkdirSync(d);
      writeFileSync(join(d, "main.mjs"), `console.log("DB_PASSWORD=${SECRETS.scriptEnv} ok")`);
    }
    const run = { command: process.execPath, args: ["main.mjs"] };
    const file = join(dir, "cases.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, cases: [{ id: "c", stdin: "", original: run, rebuilt: run }] }));
    const r = cli("--compare", file, "--original", a, "--rebuilt", b, "--run-tests", "--json");
    expect(r.status, r.text).toBe(0);
    const seen = JSON.parse(r.stdout).cases[0].original;
    expect(seen.stdout).toBe(`DB_PASSWORD=${REDACTED} ok\n`);
    expect(Buffer.from(seen.stdoutBase64, "base64").toString()).toBe(seen.stdout);
    expect(leaks(r.text)).toEqual([]);
  });

  it("the MCP answers", async () => {
    const out = join(dir, "out-mcp");
    const write = { allowWrite: true };
    const texts = [
      (await callTool("reconstruct_inventory", { repo, detail: "full" })).text,
      (await callTool("reconstruct_scaffold", { repo, out, fidelity: "embed", rea: "off" }, write)).text,
      (await callTool("reconstruct_view", { out, section: "dependencies" })).text,
      (await callTool("reconstruct_read", { out, repo, path: join(repo, "src", "index.js") })).text,
      (await callTool("reconstruct_read", { out, repo, path: join(repo, "src", "settings.py") })).text,
      (await callTool("reconstruct_merge", { out })).text,
    ];
    expect(leaks(texts.join("\n") + treeText(out))).toEqual([]);
  });
});

describe("a non-ASCII value of a secret-named key", () => {
  it("is redacted when it is a password", () => {
    for (const v of [SECRETS.accented, SECRETS.decomposed, SECRETS.cyrillic, "motdepasseélégant", "pässw!ört", "密码Abc123xyz", "비밀번호20241222"]) {
      expect(redactSecrets(`const password = "${v}";`, "a.js"), v).toBe(`const password = "${REDACTED}";`);
      expect(redactSecrets(`password: ${v}`, "a.yaml"), v).toBe(`password: ${REDACTED}`);
    }
    expect(redactSecrets("postgres://app:pâté-de-foie@bücher.example/db")).toBe(`postgres://app:${REDACTED}@bücher.example/db`);
    expect(redactSecrets("postgres://app:hunter22@élan.example/db")).toBe(`postgres://app:${REDACTED}@élan.example/db`);
  });

  it("is kept when it is a label of a translation catalog", () => {
    for (const v of [
      "Contraseña",
      "Contraseña:",
      "¿Contraseña?",
      "Schlüsselwort",
      "API-Schlüssel",
      "Mot de passe oublié",
      "Пароль:",
      "Подтверждение",
      "Κωδικός-πρόσβασης",
      "パスワードを入力してください",
      "パスワードは8文字以上16文字以下です",
      "请输入您的登录密码",
      "비밀번호를입력하세요",
      "كلمة المرور",
      "รหัสผ่านอย่างน้อย8ตัว",
    ])
      for (const key of ["password", "secret", "apiKey"]) {
        const line = JSON.stringify({ [key]: v });
        expect(redactSecrets(line, "xx.json"), line).toBe(line);
      }
  });
});

describe("declarations and command lines", () => {
  it("a typed or prefixed string declaration", () => {
    expect(redactSecrets('const password: string = "hunter2hunter2";', "a.ts")).toBe(`const password: string = "${REDACTED}";`);
    expect(redactSecrets('api_key: str = "3f9a7c1e5b2d4f6a"', "a.py")).toBe(`api_key: str = "${REDACTED}"`);
    expect(redactSecrets("SECRET_KEY = b'3f9a7c1e5b2d4f6a'", "a.py")).toBe(`SECRET_KEY = b'${REDACTED}'`);
    expect(redactSecrets('var dbPassword string = "hunter2hunter2"', "a.go")).toBe(`var dbPassword string = "${REDACTED}"`);
  });

  it("leaves ordinary source and commands alone", () => {
    for (const [s, name] of [
      ["docker build --secret id=npmrc,src=.npmrc .", "a.sh"],
      ["run --password-file /run/secrets/db --token-ttl 3600", "a.sh"],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell reference, not a template
      ["deploy --token $DEPLOY_TOKEN --api-key ${API_KEY}", "a.sh"],
      ["API_KEY=your-api-key-here npm start", "README.md"],
      ["connect(host, API_KEY=settings.API_KEY, SECRET_KEY=load_secret_key())", "a.py"],
      ["x?token=getNextToken:other", "a.js"],
      ["https://api.example.org/v1?token=abc&page_token=2", "a.js"],
      ["ssh://git@github.com/org/repo.git https://deploy-bot@git.example.org/x", "a.md"],
      ["function f(password: string, token = nextToken()) {}", "a.ts"],
      ["type Login = { password: string; secret?: string };", "a.ts"],
    ] as const)
      expect(redactSecrets(s, name), s).toBe(s);
  });
});
