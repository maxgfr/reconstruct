/** biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are config and source text with `${…}` placeholders, kept literally. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyze } from "../src/analyze.js";
import { writeOutput } from "../src/output.js";
import { render } from "../src/prd/render.js";
import { isSecretDotenv, REDACTED, redactDotenv, redactSecrets, redactText, secretKeyStrength } from "../src/redact.js";
import type { Fidelity, Options } from "../src/types.js";

// Secret values never leave the analyzed repo: a live dotenv file's copy keeps
// its key names (what the rebuild needs) and drops its values (what it must not
// carry). Every other text copy keeps its bytes except recognized secret values
// (private keys, known token formats, URL passwords, literal values of
// secret-named keys), and templates such as .env.example keep their placeholders.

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

// Fake credentials, assembled at run time so no secret-shaped literal sits in
// the repo (push protection and secret scanners would rightly flag one).
const r = (seed: string, n: number) => seed.repeat(Math.ceil(n / seed.length)).slice(0, n);
const FAKE = {
  aws: "AKIA" + r("Q7ZX", 16),
  ghp: "ghp_" + r("aB3dE5", 36),
  ghPat: "github_pat_" + r("11ABCDEFG0_x", 82),
  glpat: "glpat-" + r("xY9_z", 20),
  slack: "xoxb-" + r("1234567890-", 40),
  stripe: "sk_live_" + r("4eC39HqLyjWDarjtT1zdp7dc", 24),
  stripeTest: "sk_test_" + r("4eC39HqLyjWDarjtT1zdp7dc", 24),
  google: "AIza" + r("SyD-9tSrke72PouQMnMX7", 35),
  openai: "sk-proj-" + r("Ab1Cd2Ef3Gh4", 48),
  anthropic: "sk-ant-api03-" + r("Zx9Yw8Vu7_-", 80),
  npm: "npm_" + r("Q1w2E3r4", 36),
  sendgrid: "SG." + r("aB1-cD2_", 22) + "." + r("eF3gH4iJ5", 43),
  jwt: "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0." + r("dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", 43),
  awsSecret: r("wJalrXUtnFEMI/K7MDENG/bPxRfiCY", 40),
};

describe("redactSecrets: private keys", () => {
  it("blanks a multi-line PEM body, keeps BEGIN/END, indentation and the line count", () => {
    const body = Array.from({ length: 4 }, (_, i) => "    " + r(`MIIEvQIBADANBgkqhkiG9w0BAQEFAASC${i}`, 64));
    const input = ["tls:", "  key: |", "    -----BEGIN RSA PRIVATE KEY-----", ...body, "    -----END RSA PRIVATE KEY-----", "  port: 443", ""].join("\n");
    const out = redactSecrets(input, "values.yaml");
    const lines = out.split("\n");
    expect(lines).toHaveLength(input.split("\n").length);
    expect(lines[2]).toBe("    -----BEGIN RSA PRIVATE KEY-----");
    expect(lines.slice(3, 7)).toEqual(Array(4).fill(`    ${REDACTED}`));
    expect(lines[7]).toBe("    -----END RSA PRIVATE KEY-----");
    expect(out).not.toContain("MIIE");
  });

  it("blanks a one-line escaped key (service-account JSON) without breaking the escapes", () => {
    const key = `-----BEGIN PRIVATE KEY-----\\n${r("MIIEvAIBADANBgkqh", 64)}\\n${r("kiG9w0BAQEFAASCB", 64)}\\n-----END PRIVATE KEY-----\\n`;
    const out = redactSecrets(`{"type": "service_account", "private_key_id": "abc123", "private_key": "${key}"}`, "sa.json");
    expect(out).toBe(
      `{"type": "service_account", "private_key_id": "abc123", "private_key": "-----BEGIN PRIVATE KEY-----\\n${REDACTED}\\n${REDACTED}\\n-----END PRIVATE KEY-----\\n"}`,
    );
  });

  it("leaves certificates and code that merely names the markers alone", () => {
    const cert = ["-----BEGIN CERTIFICATE-----", r("MIIDdzCCAl+gAwIBAgIEAgAAuTANBgkq", 64), "-----END CERTIFICATE-----"].join("\n");
    expect(redactSecrets(cert)).toBe(cert);
    const code = 'if (pem.startsWith("-----BEGIN PRIVATE KEY-----")) parse(pem);\nconst end = "-----END PRIVATE KEY-----";\n';
    expect(redactSecrets(code, "pem.ts")).toBe(code);
  });
});

describe("redactSecrets: well-known token formats", () => {
  it("replaces each token, keeping a vendor prefix when it has one", () => {
    const cases: [string, string][] = [
      [FAKE.aws, REDACTED],
      [FAKE.ghp, `ghp_${REDACTED}`],
      [FAKE.ghPat, `github_pat_${REDACTED}`],
      [FAKE.glpat, `glpat-${REDACTED}`],
      [FAKE.slack, `xoxb-${REDACTED}`],
      [FAKE.stripe, `sk_live_${REDACTED}`],
      [FAKE.stripeTest, `sk_test_${REDACTED}`],
      [FAKE.google, REDACTED],
      [FAKE.openai, `sk-proj-${REDACTED}`],
      [FAKE.anthropic, `sk-ant-${REDACTED}`],
      [FAKE.npm, `npm_${REDACTED}`],
      [FAKE.sendgrid, `SG.${REDACTED}`],
      [FAKE.jwt, REDACTED],
    ];
    for (const [token, expected] of cases) {
      // Anywhere in text: a comment, a call argument, a non-secret-named key.
      expect(redactSecrets(`init(${JSON.stringify(token)}); // ${token}`), token).toBe(`init("${expected}"); // ${expected}`);
    }
  });

  it("redacts Authorization header values but not prose", () => {
    expect(redactSecrets(`curl -H "Authorization: Bearer ${r("a1B2c3D4e5", 32)}" https://api.example.org`)).toBe(
      `curl -H "Authorization: Bearer ${REDACTED}" https://api.example.org`,
    );
    for (const s of ["Use Bearer authentication for every call.", "headers.Authorization = `Bearer ${token}`;", "Authorization: Bearer YOUR_ACCESS_TOKEN_123"])
      expect(redactSecrets(s), s).toBe(s);
  });

  it("leaves look-alikes alone", () => {
    for (const s of [
      'const pk = "pk_live_' + r("4eC39HqLyjWDarjtT1zdp7dc", 24) + '"; // publishable',
      "pip install scikit-learn sk-learn-tools-for-everyone",
      "task-runner-with-a-very-long-name-1234",
      "AKIA_SHORT",
      "ghp_tooShort",
      "eyJhbGciOiJIUzI1NiJ9 alone is a header, not a token",
    ])
      expect(redactSecrets(s), s).toBe(s);
  });
});

describe("redactSecrets: credentials in URLs", () => {
  it("replaces the password, keeps the scheme, user, host and path", () => {
    expect(redactSecrets("DATABASE_URL: postgres://admin:hunter2@db.internal:5432/app")).toBe(
      `DATABASE_URL: postgres://admin:${REDACTED}@db.internal:5432/app`,
    );
    expect(redactSecrets('url = "redis://:s3cr3t-pass@cache:6379/0"')).toBe(`url = "redis://:${REDACTED}@cache:6379/0"`);
    expect(redactSecrets("amqp://guest:p@ss:w0rd@mq/vhost")).toBe(`amqp://guest:${REDACTED}@mq/vhost`);
  });

  it("leaves URLs without a password, and templated ones, alone", () => {
    for (const s of [
      "https://example.com:8443/users/@me",
      "https://api.example.org/v1?token=abc",
      "postgres://user:${DB_PASSWORD}@db/app",
      "postgres://user:password@localhost/app",
      "mysql://root:<password>@localhost/app",
      "ssh://git@github.com/org/repo.git",
      "git@github.com:org/repo.git",
    ])
      expect(redactSecrets(s), s).toBe(s);
  });
});

describe("redactSecrets: values of secret-named keys", () => {
  it("names a secret by the key's head word, not by a substring", () => {
    for (const k of ["password", "DB_PASSWORD", "dbPassword", "client_secret", "SECRET_KEY", "secret_key_base", "apiKey", "API_KEY", "x-api-key", "privateKey"])
      expect(secretKeyStrength(k), k).toBe("strong");
    for (const k of ["access_token", "refreshToken", "GITHUB_TOKEN", "aws_secret_access_key", "spring.datasource.password", "DB_PASSWORD_PROD", "credential"])
      expect(secretKeyStrength(k), k).toBe("strong");
    for (const k of ["token", "nextToken", "smtpPass", "auth", "basicAuth", "credentials", "VERB_TOKENS"]) expect(secretKeyStrength(k), k).toBe("weak");
    for (const k of [
      "passwordMinLength",
      "tokenUrl",
      "token_endpoint",
      "secretName",
      "existingSecret",
      "tokenType",
      "publicKey",
      "cacheKey",
      "TOKEN_KEY",
      "PASSWORD_KEY",
      "private_key_id",
      "authProvider",
      "Authorization",
      "key",
    ])
      expect(secretKeyStrength(k), k).toBeUndefined();
  });

  it("YAML: replaces bare and quoted values, keeps keys, quotes and comments", () => {
    const input = [
      "database:",
      "  host: db.internal",
      "  port: 5432",
      "  password: Sup3rS3cret!  # rotated yearly",
      '  api_key: "a8f5f167f44f4964e6c998dee827110c"',
      "  passwordMinLength: 8",
      "  tokenUrl: https://auth.example.org/oauth/token",
      "  secret: ${DB_SECRET}",
      "  token: xxx",
      "  client_secret: changeme",
      '  empty_password: ""',
      "  debug: true",
      "environment:",
      `  - STRIPE_SECRET_KEY=${r("abcdef123456", 24)}`,
      "  - NODE_ENV=production",
      "",
    ].join("\n");
    const expected = input
      .replace("Sup3rS3cret!", REDACTED)
      .replace('"a8f5f167f44f4964e6c998dee827110c"', `"${REDACTED}"`)
      .replace(`=${r("abcdef123456", 24)}`, `=${REDACTED}`);
    expect(redactSecrets(input, "config.yaml")).toBe(expected);
  });

  it("JSON, TOML, INI, .properties and XML", () => {
    expect(redactSecrets('{"ConnectionStrings": {"Db": "Server=.;User Id=sa;Password=Pa55w0rd!;"}, "Jwt": {"Secret": "k9!xQ2#mZ7"}}', "appsettings.json")).toBe(
      `{"ConnectionStrings": {"Db": "Server=.;User Id=sa;Password=${REDACTED};"}, "Jwt": {"Secret": "${REDACTED}"}}`,
    );
    expect(redactSecrets('[vars]\nAPI_TOKEN = "t0k3n-abcdef-123456"\nname = "worker"\n', "wrangler.toml")).toBe(
      `[vars]\nAPI_TOKEN = "${REDACTED}"\nname = "worker"\n`,
    );
    expect(redactSecrets("[db]\npassword = hunter2hunter2\nuser = app\n", "app.ini")).toBe(`[db]\npassword = ${REDACTED}\nuser = app\n`);
    expect(redactSecrets("spring.datasource.password=s3cr3tP4ss\nserver.port=8080\n", "application.properties")).toBe(
      `spring.datasource.password=${REDACTED}\nserver.port=8080\n`,
    );
    expect(redactSecrets("<server><id>repo</id><password>m4venP4ss!</password></server>", "settings.xml")).toBe(
      `<server><id>repo</id><password>${REDACTED}</password></server>`,
    );
    expect(redactSecrets('<add key="StripeSecretKey" value="rk9Q2mZ7xL4p" />', "web.config")).toBe(`<add key="StripeSecretKey" value="${REDACTED}" />`);
  });

  it("code: replaces string literals, never expressions or env lookups", () => {
    const py = [
      "SECRET_KEY = 'django-insecure-9x#k2!m@q7z'",
      "AWS_SECRET_ACCESS_KEY = '" + FAKE.awsSecret + "'",
      'DATABASES = {"default": {"PASSWORD": os.environ["DB_PASSWORD"]}}',
      'api_key = os.getenv("API_KEY")',
      "",
    ].join("\n");
    expect(redactSecrets(py, "settings.py")).toBe(py.replace("django-insecure-9x#k2!m@q7z", REDACTED).replace(FAKE.awsSecret, REDACTED));
    const ts = [
      "export const config = {",
      '  apiKey: "3f9a7c1e5b2d4f6a8c0e",',
      "  secret: process.env.JWT_SECRET,",
      "  password: `${prefix}-x`,",
      "  token: nextToken(),",
      '  token: "identifier",',
      '  if (password === "letmein123") {}',
      "};",
      "",
    ].join("\n");
    expect(redactSecrets(ts, "config.ts")).toBe(ts.replace("3f9a7c1e5b2d4f6a8c0e", REDACTED));
    // A bare value in code is an expression, not a string.
    expect(redactSecrets("password = getPassword()\n", "db.py")).toBe("password = getPassword()\n");
  });

  it("an ambiguous key (token, pass, auth) only loses a random-looking value", () => {
    expect(redactSecrets('{"token": "5f4dcc3b5aa765d61d8327deb882cf99"}', "x.json")).toBe(`{"token": "${REDACTED}"}`);
    for (const s of ['{"token": "colors.primary.500"}', '{"token": "identifier"}', "auth: firebase-auth"]) expect(redactSecrets(s, "x.yaml"), s).toBe(s);
  });

  it("leaves placeholders, labels and ordinary values alone", () => {
    for (const s of [
      'password: "<your-password>"',
      "password: changeme",
      'apiKey: "your-api-key-here"',
      "secret: REDACTED",
      'password: "{{ .Values.db.password }}"',
      "password: ${{ secrets.DB_PASSWORD }}",
      'secret: "%(SECRET)s"',
      'password: "password"',
      'API_KEY: "STRIPE_SECRET_KEY"',
      'privateKey: "./keys/private.pem"',
      'secret_file: "/run/secrets/db"',
      '"password": "Password"',
      '"forgotPassword": "Forgot your password?"',
      '"password": "Mot de passe"',
      '"apiKey": "API-Schlüssel"',
      "'password' => 'required|string|min:8|confirmed',",
      "password: varchar(255)",
      "existingSecret: my-release-postgresql",
      "password: 12345678",
      'credentials: "same-origin"',
      'GL_TOKEN: "gitlab-ci-token:"',
      'VERB_TOKENS: "GET|POST|PUT|DELETE|Get|Post|Any"',
      "sessionSecretRotation: monthly-rotation",
    ])
      expect(redactSecrets(s, "values.yaml"), s).toBe(s);
  });

  it("npm registry credentials", () => {
    const legacyToken = ["a1b2c3d4", "e5f6", "7890", "abcd", "ef1234567890"].join("-");
    expect(redactSecrets(`//registry.npmjs.org/:_authToken=${legacyToken}\n`, ".npmrc")).toBe(`//registry.npmjs.org/:_authToken=${REDACTED}\n`);
    expect(redactSecrets("//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n", ".npmrc")).toBe("//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n");
  });
});

describe("redactSecrets: shape guarantees", () => {
  const sample = [
    "# app config",
    "password: Sup3rS3cret!",
    `aws: ${FAKE.aws}`,
    "db: postgres://u:pw12345@h/db",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    r("b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ", 70),
    r("AAAAMwAAAAtzc2gtZWQyNTUxOQAAACD8", 70),
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ];

  it("keeps the line count and line endings (LF and CRLF)", () => {
    for (const eol of ["\n", "\r\n"]) {
      const input = sample.join(eol);
      const out = redactSecrets(input, "config.yaml");
      expect(out.split(eol)).toHaveLength(sample.length);
      expect(out.split(/\r?\n/)).toHaveLength(sample.length);
      expect(out).not.toMatch(/Sup3rS3cret|AKIA|pw12345|b3BlbnNz/);
    }
  });

  it("is idempotent and leaves text without secrets byte for byte", () => {
    const once = redactSecrets(sample.join("\n"), "config.yaml");
    expect(redactSecrets(once, "config.yaml")).toBe(once);
    const plain = 'server:\n  port: 8080\n  url: "https://example.com"\nfeatures:\n  darkMode: true\n';
    expect(redactSecrets(plain, "config.yaml")).toBe(plain);
  });

  it("redactText picks the dotenv rule for live dotenv files and the secret rules elsewhere", () => {
    expect(redactText(".env", "A=1\nPASSWORD=Sup3rS3cret!\n")).toBe("A=\nPASSWORD=\n");
    expect(redactText(".env.example", `PORT=3000\nAPI_KEY=your-key-here\nGITHUB_TOKEN=${FAKE.ghp}\nJWT_SECRET=s3cr3t-jwt-v4lue\n`)).toBe(
      `PORT=3000\nAPI_KEY=your-key-here\nGITHUB_TOKEN=ghp_${REDACTED}\nJWT_SECRET=${REDACTED}\n`,
    );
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
  // Hard-coded credentials outside any dotenv file: a config file and a source constant.
  const settingsYaml = [
    "services:",
    "  api:",
    "    ports:",
    '      - "8080:8080"',
    "    environment:",
    "      PASSWORD_MIN_LENGTH: 12",
    "      TOKEN_URL: https://auth.example.org/token",
    `      STRIPE_SECRET_KEY: ${FAKE.stripe}`,
    "      DB_PASSWORD: Sup3rS3cret!",
    "      DATABASE_URL: postgres://app:hunter3-db@db/app",
    "",
  ].join("\n");
  writeFileSync(join(repo, "docker-compose.yml"), settingsYaml);
  writeFileSync(join(repo, "src", "keys.js"), `// Third-party keys\nexport const GITHUB_TOKEN = "${FAKE.ghp}";\nexport const PORT = 3000;\n`);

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
    // A YAML config copy keeps every key, ordinary value and line; only the secret values go.
    const yaml = readFileSync(join(out, "data", "config", "docker-compose.yml"), "utf8");
    expect(yaml.split("\n")).toHaveLength(settingsYaml.split("\n").length);
    expect(yaml).toBe(settingsYaml.replace(FAKE.stripe, `sk_live_${REDACTED}`).replace("Sup3rS3cret!", REDACTED).replace("hunter3-db", REDACTED));
    // The source mirror is redacted the same way.
    const keysCopy = readdirSync(join(out, "source"), { recursive: true, withFileTypes: true }).find((d) => d.isFile() && d.name === "keys.js");
    expect(keysCopy).toBeDefined();
    expect(readFileSync(join(keysCopy!.parentPath, keysCopy!.name), "utf8")).toBe(
      `// Third-party keys\nexport const GITHUB_TOKEN = "ghp_${REDACTED}";\nexport const PORT = 3000;\n`,
    );
    expect(inv.envVars).toEqual(expect.arrayContaining(["API_KEY", "DATABASE_URL", "PORT"]));
    const text = allText(out);
    expect(text).not.toContain("sk_live_SECRET123");
    expect(text).not.toContain("hunter2");
    for (const secret of [FAKE.stripe, FAKE.ghp, "Sup3rS3cret!", "hunter3-db"]) expect(text).not.toContain(secret);
  });

  it("embed: no PRD embeds a secret value", () => {
    const { out } = run("embed");
    const text = allText(out);
    expect(text).not.toContain("sk_live_SECRET123");
    expect(text).not.toContain("hunter2");
    for (const secret of [FAKE.stripe, FAKE.ghp, "Sup3rS3cret!", "hunter3-db"]) expect(text).not.toContain(secret);
  });
});
