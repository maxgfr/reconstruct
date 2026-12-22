// Secret values never leave the analyzed repo. The output tree mirrors config
// and (in `mirror`/`embed` fidelity) source files, and it is the kind of folder
// people commit, share or hand to another agent. Reconstruction needs a
// secret's name and existence, never its value. Two layers:
//
// - A real dotenv file (`.env`, `.env.local`, `.env.production`, `.envrc`…)
//   holds live credentials, so its copy keeps every key name, comment and line
//   but drops every value (`redactDotenv`).
// - Every other text copy (config, source, PRD-embedded source, dotenv
//   templates such as `.env.example`) keeps its bytes except for recognized
//   secret values, replaced with `REDACTED` (`redactSecrets`): private-key
//   bodies, well-known token formats, URL passwords and literal values of
//   secret-named keys. Placeholders, env references and ordinary values stay.
//
// Both keep the line count, so line numbers still match the original file.
//
// Every output goes through this module: file copies and embedded source through
// `redactText`, the inventory and other JSON through `redactValue`, terminal and
// MCP messages through `redactMessage`.

/** Name segments that mark a dotenv file as a committed template, not live values. */
const TEMPLATE_SEGMENTS = new Set(["example", "examples", "sample", "samples", "template", "templates", "tpl", "dist", "defaults", "default", "schema"]);

/** Whether a file (by its base name) is a dotenv file whose values must be redacted. */
export function isSecretDotenv(baseName: string): boolean {
  if (baseName !== ".env" && baseName !== ".envrc" && !baseName.startsWith(".env.")) return false;
  const segments = baseName.toLowerCase().split(".").filter(Boolean);
  return !segments.some((s) => TEMPLATE_SEGMENTS.has(s));
}

const ASSIGNMENT = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=)(.*)$/;

/** The index of the first unescaped `quote` in `s` at or after `from`, or -1. */
function closingQuote(s: string, quote: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (s[i] === quote) return i;
  }
  return -1;
}

/**
 * Redact a dotenv file: `KEY=value` becomes `KEY=`, a multi-line quoted value
 * becomes blank lines, and any other non-comment line (a stray key or
 * certificate body) is blanked. Comments, blank lines and the line count are
 * kept, so line numbers still match the original file.
 */
export function redactDotenv(text: string): string {
  const lines = text.split(/(\r?\n)/);
  let openQuote = "";
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] as string;
    if (openQuote) {
      if (closingQuote(line, openQuote, 0) !== -1) openQuote = "";
      lines[i] = "";
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const m = line.match(ASSIGNMENT);
    if (!m) {
      lines[i] = "";
      continue;
    }
    const value = (m[2] as string).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === "`") && closingQuote(value, quote, 1) === -1) openQuote = quote;
    lines[i] = m[1] as string;
  }
  return lines.join("");
}

/** What a recognized secret value is replaced with, in every copy the engine writes. */
export const REDACTED = "REDACTED";

const SNIFF_BYTES = 8192;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A file's text and the way back to its bytes, or undefined for binary content.
 * Besides UTF-8: UTF-16 with a byte-order mark, and anything else read as
 * Latin-1, which maps every byte to one character and back. Both used to be
 * copied unread, passwords included.
 */
export function decodeText(buf: Buffer): { text: string; encode: (text: string) => Buffer } | undefined {
  const utf16 = (b: Buffer) => b.length % 2 === 0;
  if (buf[0] === 0xff && buf[1] === 0xfe && utf16(buf)) return { text: buf.toString("utf16le"), encode: (t) => Buffer.from(t, "utf16le") };
  if (buf[0] === 0xfe && buf[1] === 0xff && utf16(buf)) {
    return { text: Buffer.from(buf).swap16().toString("utf16le"), encode: (t) => Buffer.from(t, "utf16le").swap16() };
  }
  // A NUL in the head is binary, as the walk sniffs it.
  if (buf.subarray(0, SNIFF_BYTES).includes(0)) return undefined;
  try {
    return { text: utf8.decode(buf), encode: (t) => Buffer.from(t, "utf8") };
  } catch {
    return { text: buf.toString("latin1"), encode: (t) => Buffer.from(t, "latin1") };
  }
}

/** Redact one copied file's text: a live dotenv file loses every value, anything else its recognized secrets. */
export function redactText(baseName: string, text: string): string {
  return isSecretDotenv(baseName) ? redactDotenv(text) : redactSecrets(text, baseName);
}

// --- Recognized secret values --------------------------------------------------

/** A private key in PEM form (PKCS#1/#8, EC, OpenSSH, PGP). Certificates are public and stay. */
const PEM_BLOCK = /(-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----)([\s\S]*?)(-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----)/g;

/**
 * Token formats a vendor issues with a fixed shape. Group 1 (a vendor prefix,
 * kept so the reader still knows what kind of credential it was) and group 2
 * (the secret part, replaced).
 */
const TOKEN_FORMATS: { re: RegExp; ok?: (body: string) => boolean }[] = [
  { re: /\b()((?:AKIA|ASIA)[A-Z0-9]{16})\b/g }, // AWS access key id
  { re: /\b(gh[pousr]_)([A-Za-z0-9]{36,255})\b/g }, // GitHub
  { re: /\b(github_pat_)([A-Za-z0-9_]{22,255})\b/g },
  { re: /\b(glpat-)([A-Za-z0-9_-]{20,})/g }, // GitLab
  { re: /\b(xox[abposr]-)([A-Za-z0-9-]{10,})/g }, // Slack
  { re: /\b(xapp-)([A-Za-z0-9-]{10,})/g },
  { re: /(https:\/\/hooks\.slack\.com\/services\/)([A-Za-z0-9_/]{20,})/g },
  { re: /\b((?:sk|rk)_(?:live|test)_)([A-Za-z0-9]{16,})/g }, // Stripe secret / restricted keys
  { re: /\b(whsec_)([A-Za-z0-9+/=]{20,})/g }, // Stripe webhook signing secret
  { re: /\b()(AIza[0-9A-Za-z_-]{35})(?![\w-])/g }, // Google API key
  { re: /\b(sk-ant-)([A-Za-z0-9_-]{20,})/g }, // Anthropic
  { re: /\b(sk-(?:proj-|svcacct-|admin-)?)([A-Za-z0-9_-]{20,})/g, ok: (b) => /[A-Z]/.test(b) && /[a-z]/.test(b) && /\d/.test(b) }, // OpenAI
  { re: /\b(npm_)([A-Za-z0-9]{36})\b/g }, // npm
  { re: /\b(SG\.)([A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g }, // SendGrid
  { re: /\b(hf_)([A-Za-z0-9]{30,})\b/g, ok: (b) => /[A-Z]/.test(b) && /[a-z]/.test(b) }, // Hugging Face
  { re: /\b(shp(?:at|ca|pa|ss)_)([a-fA-F0-9]{32})\b/g }, // Shopify
  { re: /\b(do[por]_v1_)([a-f0-9]{64})\b/g }, // DigitalOcean
  { re: /\b(pypi-)(AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,})/g }, // PyPI
  { re: /\b()(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g }, // JWT
];

/** `scheme://user:password@host`: the password (greedy up to the last `@` of the authority). */
const URL_CREDENTIALS = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'`<>]*:)([^\s/?#"'`<>]+)(@)(?=[\p{L}\p{N}_[])/gu;
/** `scheme://token@host`: a lone user name that looks random is a token (`git@` and `deploy@` are not). */
const URL_USER_TOKEN = /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s:@/?#"'`<>]{16,})(@)(?=[\p{L}\p{N}_[])/gu;
/** A URL with a query or fragment, whose secret-named parameters are redacted. */
const URL_WITH_PARAMS = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'`<>?#]*[?#][^\s"'`<>]+/g;
const URL_PARAM = /([?&#]([A-Za-z_][\w.-]*)=)([^&#]+)/g;
/** `API_KEY=value cmd`: an environment assignment inside a line (a package script, a `run:` step, a README command). */
const INLINE_ENV = /(?<![\w.$/-])([A-Z][A-Z0-9_]*)(=(?:\\?["'])?)([^\s"'`;&|<>()\\,]+)/g;
/** `--password value` / `--api-key=value` in a command line. */
const INLINE_FLAG = /(?<![\w-])(--([A-Za-z][\w-]*)(?:=|[ \t]+)(?:\\?["'])?)([^\s"'`;&|<>()\\,]+)/g;
/** An HTTP `Authorization` value: `Bearer <token>`, `Basic <base64>`, `Token <key>`. */
const AUTH_SCHEME = /\b(Bearer|Basic|Token)(\s+)([A-Za-z0-9+/_.~-]{16,}={0,2})(?![\w+/=.~-])/g;
/** An npm registry credential (`//registry/:_authToken=…`), in `.npmrc` or echoed into one. */
const NPMRC_AUTH = /(:_(?:authToken|auth|password)\s*=\s*)([^\s"'`#;]+)/g;
/** `Password=…` inside a `key=value;` connection string (ADO.NET, JDBC, ODBC…). */
const CONN_PASSWORD_AFTER_SEMI = /(;\s*(?:password|pwd)\s*=\s*)([^;"'`\r\n]*[^;"'`\s])/gi;
const CONN_PASSWORD_LEADING = /(["'`]\s*(?:password|pwd)\s*=\s*)([^;"'`\r\n]*[^;"'`\s])(?=\s*;)/gi;

/**
 * `key: "value"` / `key = 'value'` / `"key": "value"` / `key => "value"` / `key := "value"`, on one line, with the
 * type a declaration may carry (`key: string = "value"`, `key string = "value"`) and a string prefix (`b"value"`).
 */
const QUOTED_ASSIGNMENT =
  /(?<![\w.$-])(["'`]?)([A-Za-z_][\w.-]*)\1((?:[?!]?\s*:\s*[A-Za-z_][\w.]{0,40}(?=\s*=)|\s+\*?string(?=\s*=))?\s*(?::=|=>|:|=)(?!=)\s*(?:[bBrRuUfF]{1,2}(?=["']))?)(["'`])((?:\\.|(?!\4)[^\\\r\n])*)\4/g;
/** A bare `key: value` / `KEY=value` line (YAML, INI, .properties, TOML, shell, Dockerfile, compose lists). */
const BARE_ASSIGNMENT = /^(\s*(?:-\s+)?(?:(?:export|ENV|ARG|set|readonly|declare)\s+)?)(["']?)([A-Za-z_][\w.-]*)\2(\s*(?::=|[:=])\s*)(.*)$/;
/** `<password>value</password>` (XML config: Maven settings, web.config…). */
const XML_ELEMENT = /<([A-Za-z_][\w.:-]*)(\s[^<>]*)?>([^<\r\n]+)<\/\1>/g;
/** `<add key="ApiSecret" value="…"/>` (.NET appSettings and the like). */
const XML_KEY_VALUE = /\b((?:key|name)\s*=\s*")([^"]+)("\s+value\s*=\s*")([^"]*)(")/g;
/** Cheap line pre-filter for the key-name rules. */
const SECRETISH = /pass|pwd|secret|token|key|credential|auth/i;

/** Heads that always name a secret value. */
const SECRET_HEADS = new Set(["password", "passwd", "passphrase", "secret", "credential", "apikey", "secretkey", "privatekey", "accesskey"]);
/** Plural heads: a literal there is more often a setting (`credentials: "same-origin"`) or a list than one secret. */
const PLURAL_HEADS = new Set(["passwords", "secrets", "credentials", "tokens"]);
/** Single glued words ending like this name a secret too (`dbpassword`, `githubtoken`, `APIKEY`). */
const SECRET_SUFFIXES = ["password", "passwd", "secret", "apikey", "secretkey", "privatekey", "accesskey", "authtoken", "accesstoken", "apitoken"];
/** `<qualifier> key` that names a secret (`api key`, `secret key`, `tls key`), not a lookup key (`cache key`, `public key`). */
const KEY_QUALIFIERS = new Set([
  "api",
  "access",
  "secret",
  "private",
  "signing",
  "sign",
  "encryption",
  "encrypt",
  "master",
  "client",
  "app",
  "auth",
  "license",
  "licence",
  "service",
  "account",
  "consumer",
  "subscription",
  "jwt",
  "hmac",
  "webhook",
  "storage",
  "shared",
  "session",
  "admin",
  "tls",
  "ssl",
  "sas",
  "ssh",
  "deploy",
]);
/** `<qualifier> token` that names a credential (`access token`), not a lexer or design token. */
const TOKEN_QUALIFIERS = new Set([
  "access",
  "refresh",
  "auth",
  "api",
  "bearer",
  "id",
  "session",
  "csrf",
  "xsrf",
  "oauth",
  "personal",
  "bot",
  "app",
  "client",
  "service",
  "secret",
  "security",
  "verification",
  "verify",
  "reset",
  "invite",
  "webhook",
  "deploy",
  "registry",
  "npm",
  "github",
  "gh",
  "gitlab",
  "slack",
  "discord",
  "telegram",
  "sentry",
  "vercel",
  "netlify",
  "cloudflare",
  "heroku",
  "mapbox",
  "twilio",
  "stripe",
  "hf",
  "pat",
  "master",
  "admin",
  "private",
  "user",
  "sas",
  "push",
  "fcm",
]);
/** Trailing words that do not change what the key holds (`secret_key_base`, `DB_PASSWORD_PROD`). */
const NEUTRAL_TAILS = new Set([
  "value",
  "base",
  "b",
  "hex",
  "raw",
  "pem",
  "str",
  "string",
  "plain",
  "plaintext",
  "prod",
  "production",
  "dev",
  "development",
  "stage",
  "staging",
  "test",
  "testing",
  "local",
  "live",
  "sandbox",
  "default",
  "old",
  "new",
  "primary",
  "secondary",
  "current",
  "previous",
]);
/** Leading words that make the key a reference to a secret stored elsewhere (`existingSecret`). */
const REFERENCE_PREFIXES = new Set(["existing", "external", "use", "from", "mount"]);

/** Split a key into lower-case words: `apiKey`, `API_KEY`, `x-api-key`, `spring.datasource.password`, `APIKey`. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase().replace(/\d+$/, ""))
    .filter(Boolean);
}

/**
 * Whether a key names a secret: `strong` when it unambiguously does
 * (`password`, `client_secret`, `api_key`, `access_token`, `GITHUB_TOKEN`),
 * `weak` when the word is also used for other things (`token`, `pass`, `pwd`,
 * `auth`) and only a random-looking value counts.
 */
export function secretKeyStrength(key: string): "strong" | "weak" | undefined {
  const words = keyWords(key);
  while (words.length > 1 && NEUTRAL_TAILS.has(words[words.length - 1] as string)) words.pop();
  const last = words[words.length - 1];
  if (!last) return undefined;
  const prev = words[words.length - 2];
  if (prev && words.slice(0, -1).some((w) => REFERENCE_PREFIXES.has(w))) return undefined;
  const envStyle = /^[A-Z][A-Z0-9_]*$/.test(key);
  if (SECRET_HEADS.has(last)) return "strong";
  if (last === "key") return prev && KEY_QUALIFIERS.has(prev) ? "strong" : undefined;
  if (PLURAL_HEADS.has(last)) return "weak";
  if (last === "token") return envStyle || (prev && TOKEN_QUALIFIERS.has(prev)) ? "strong" : "weak";
  if (last === "pass" || last === "pwd") return envStyle ? "strong" : "weak";
  if (SECRET_SUFFIXES.some((s) => last.endsWith(s))) return "strong";
  if (last === "auth") return "weak";
  return undefined;
}

/** A value that stands for a secret rather than being one: env references, templates, placeholders. */
function isPlaceholder(value: string): boolean {
  const v = value.trim();
  if (v === "") return true;
  if (/^(?:x+|\*+|\.+|-+|_+|#+|0+|•+)$/i.test(v)) return true;
  if (/\$\{|\$\(|^\$\w|\{\{|\{%|#\{|%\(|^%[sd]$|<%|^<[^>]*>$|^\[[^\]]*\]$|^\{[^}]*\}$/.test(v)) return true;
  if (/process\.env|import\.meta\.env|os\.environ|getenv|\bENV\[|\benv\(/i.test(v)) return true;
  const l = v.toLowerCase();
  if (/change[-_ ]?me|your|example|placeholder|dummy|sample|redacted|xxx|\*\*\*|replace|insert|todo|fixme|<.+>/.test(l)) return true;
  return SECRET_HEADS.has(l) || PLURAL_HEADS.has(l) || l === "pass" || l === "token" || l === "secret_key" || l === "api_key";
}

/** A random-looking token: long, no spaces, letters and digits, not a dotted/kebab/snake word sequence. */
function looksRandom(v: string): boolean {
  return v.length >= 16 && !/\s/.test(v) && /\d/.test(v) && /\p{L}/u.test(v) && !/^[A-Za-z]+(?:[-_.:/][A-Za-z0-9]+)*$/.test(v);
}

/**
 * A non-ASCII value that reads as a word on screen (`Contraseña`,
 * `API-Schlüssel`, `パスワードは8文字以上`) rather than a password. Translation
 * catalogs use the same key names as config files, so the shape has to decide:
 * capitalised words without a digit, and text in a script without letter case
 * unless it carries Latin letters with a digit, or a long number.
 */
function isLabel(v: string): boolean {
  if (/\p{Lo}/u.test(v)) return !(/\d{4}/.test(v) || (/\d/.test(v) && /[A-Za-z]/.test(v)));
  return /^[^\p{L}\p{N}]*\p{Lu}[\p{L}\p{M}]*(?:[-'’/&][\p{L}\p{M}]+)*[^\p{L}\p{N}]*$/u.test(v);
}

const normalizeName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Whether a literal assigned to a secret-named key is a real value to redact.
 * Conservative: short strings, numbers, booleans, URLs (their password has its
 * own rule), paths, file names, prose and labels (i18n catalogs, see `isLabel`), env-var
 * names, word lists and validation rules, column types and `user:` fragments
 * are all left alone.
 */
function isSecretValue(value: string, key: string, strength: "strong" | "weak"): boolean {
  const v = value.trim();
  if (v.length < 8 || isPlaceholder(v)) return false;
  if (/^(?:true|false|yes|no|on|off|null|nil|none|undefined)$/i.test(v)) return false;
  if (/^[-+]?\d[\d_.,]*$/.test(v)) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(v)) return false;
  if (/^(?:\/|\.\.?\/|~\/|[A-Za-z]:\\)/.test(v) || /^[\w.-]*(?:\/[\w.-]+)+\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(v)) return false;
  if (/\.(?:pem|key|crt|cer|der|p12|pfx|jks|keystore|json|ya?ml|txt|gpg|asc|pub)$/i.test(v)) return false;
  if (/\s/.test(v) || (/[^\0-\x7F]/.test(v) && isLabel(v))) return false;
  if (/^[A-Z][a-z]+$/.test(v) || /^:|:$/.test(v)) return false;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v)) return false;
  if (/^[A-Za-z_]+(?::[^|\s]*)?(?:\|[A-Za-z_]+(?::[^|\s]*)?)+$/.test(v)) return false;
  if (/^[a-z]+\(\d+(?:,\s*\d+)?\)$/i.test(v)) return false;
  if (normalizeName(v) === normalizeName(key)) return false;
  return strength === "strong" || looksRandom(v);
}

/** Bare values are strings only in these formats; elsewhere an unquoted value is code (`password: process.env.X`). */
function allowsBareValues(baseName: string): boolean {
  const name = baseName.toLowerCase();
  if (name.startsWith(".env") || name === "dockerfile" || name.startsWith("dockerfile.") || name.endsWith(".dockerfile")) return true;
  if ([".npmrc", ".pypirc", ".yarnrc", ".pgpass", ".my.cnf"].includes(name)) return true;
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot);
  return [".yml", ".yaml", ".ini", ".cfg", ".conf", ".cnf", ".properties", ".toml", ".env", ".sh", ".bash", ".zsh", ".tfvars", ".envrc"].includes(ext);
}

/**
 * Redact environment assignments and long flags inside a line. In code such a
 * run of characters may be an expression, so only a random-looking value counts
 * there; `command` says the text holds command lines (config, JSON, docs).
 */
function redactInline(line: string, command: boolean): string {
  const secret = (key: string, value: string): boolean => {
    const strength = secretKeyStrength(key);
    return strength !== undefined && isSecretValue(value, key, command ? strength : "weak");
  };
  const out = line.replace(INLINE_ENV, (whole, key: string, sep: string, value: string) => (secret(key, value) ? key + sep + REDACTED : whole));
  if (!command) return out;
  return out.replace(INLINE_FLAG, (whole, head: string, key: string, value: string) =>
    // `--secret id=npm,src=.npmrc` describes a secret, it does not carry one.
    secret(key, value) && !/^\w+=./.test(value) ? head + REDACTED : whole,
  );
}

/** Redact secret-named keys' literal values on one line. */
function redactKeyedValues(line: string, bare: boolean): string {
  if (!SECRETISH.test(line)) return line;
  let out = line.replace(QUOTED_ASSIGNMENT, (whole, kq: string, key: string, sep: string, q: string, value: string) => {
    const strength = secretKeyStrength(key);
    if (!strength || (q === "`" && value.includes("${")) || !isSecretValue(value, key, strength)) return whole;
    return `${kq}${key}${kq}${sep}${q}${REDACTED}${q}`;
  });
  out = out.replace(XML_ELEMENT, (whole, tag: string, attrs: string | undefined, value: string) => {
    const key = tag.slice(tag.lastIndexOf(":") + 1);
    const strength = secretKeyStrength(key);
    return strength && isSecretValue(value, key, strength) ? `<${tag}${attrs ?? ""}>${REDACTED}</${tag}>` : whole;
  });
  out = out.replace(XML_KEY_VALUE, (whole, a: string, key: string, b: string, value: string, c: string) => {
    const strength = secretKeyStrength(key);
    return strength && isSecretValue(value, key, strength) ? `${a}${key}${b}${REDACTED}${c}` : whole;
  });
  if (!bare) return out;
  const m = out.match(BARE_ASSIGNMENT);
  if (!m) return out;
  const [, lead, kq, key, sep, rest] = m as unknown as [string, string, string, string, string, string];
  if (rest === "" || /^["'`!&*|>{[(@$%<]/.test(rest)) return out;
  const comment = rest.search(/\s+[#;]/);
  const raw = comment === -1 ? rest : rest.slice(0, comment);
  const value = raw.trimEnd();
  const strength = secretKeyStrength(key);
  if (!strength || !isSecretValue(value, key, strength)) return out;
  return `${lead}${kq}${key}${kq}${sep}${REDACTED}${rest.slice(value.length)}`;
}

/**
 * Replace recognized secret values in a text file with `REDACTED`: private-key
 * bodies, well-known token formats (AWS, GitHub, GitLab, Slack, Stripe, Google,
 * OpenAI, Anthropic, npm, SendGrid, Hugging Face, Shopify, DigitalOcean, PyPI,
 * JWT), `Authorization` scheme values, URL passwords, connection-string and
 * npm-registry passwords, and literal values of secret-named keys in JSON,
 * YAML, TOML, INI, .properties, XML and code assignments. Key names, quotes,
 * comments, structure and the line count are kept; placeholders, env
 * references and ordinary values are left alone. `baseName` enables bare
 * (unquoted) values for config formats where they are strings; `command` says
 * whether the text holds command lines, by default from the file's type.
 */
export function redactSecrets(text: string, baseName = "", command = allowsBareValues(baseName) || /\.(?:jsonc?|json5|md|mdx)$/i.test(baseName)): string {
  let out = text.replace(PEM_BLOCK, (whole, begin: string, body: string, end: string) =>
    /[A-Za-z0-9+/]{40,}/.test(body) ? begin + body.replace(/(?<!\\)[A-Za-z0-9+/=]{4,}/g, REDACTED) + end : whole,
  );
  for (const { re, ok } of TOKEN_FORMATS) {
    out = out.replace(re, (whole, prefix: string, body: string) => (ok && !ok(body) ? whole : prefix + REDACTED));
  }
  out = out
    .replace(URL_CREDENTIALS, (whole, head: string, password: string, at: string) => (isPlaceholder(password) ? whole : head + REDACTED + at))
    .replace(URL_USER_TOKEN, (whole, head: string, user: string, at: string) => (looksRandom(user) && !isPlaceholder(user) ? head + REDACTED + at : whole))
    .replace(URL_WITH_PARAMS, (url) =>
      url.replace(URL_PARAM, (whole, head: string, key: string, value: string) => {
        const strength = secretKeyStrength(key);
        return strength && isSecretValue(value, key, strength) ? head + REDACTED : whole;
      }),
    )
    .replace(AUTH_SCHEME, (whole, scheme: string, space: string, value: string) =>
      isPlaceholder(value) || !/\d/.test(value) || !/[A-Za-z]/.test(value) ? whole : scheme + space + REDACTED,
    )
    .replace(NPMRC_AUTH, (whole, head: string, value: string) => (isPlaceholder(value) ? whole : head + REDACTED))
    .replace(CONN_PASSWORD_AFTER_SEMI, (whole, head: string, value: string) => (isPlaceholder(value) ? whole : head + REDACTED))
    .replace(CONN_PASSWORD_LEADING, (whole, head: string, value: string) => (isPlaceholder(value) ? whole : head + REDACTED));
  if (!SECRETISH.test(out)) return out;
  const bare = allowsBareValues(baseName);
  const lines = out.split(/(\r?\n)/);
  for (let i = 0; i < lines.length; i += 2) lines[i] = redactInline(redactKeyedValues(lines[i] as string, bare), command);
  return lines.join("");
}

/**
 * Redact every string of a JSON-like value: the inventory, a plan, a tool
 * result. Values lifted out of a manifest (a script, a dependency URL) lost the
 * file they came from, so a one-line string is read as a command line. Key names stay.
 */
export function redactValue<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value, "", !value.includes("\n")) as T;
  if (Array.isArray(value)) return value.map(redactValue) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v)])) as T;
  return value;
}

/**
 * A message for the terminal or an MCP client. `JSON.parse` quotes the text
 * around the fault, which may be half a secret no pattern recognizes: the quote
 * goes, the reason stays.
 */
export function redactMessage(message: string): string {
  return redactSecrets(message.replace(/, (?:\.{3})?"[\s\S]*?"(?:\.{3})? is not valid JSON/g, ": not valid JSON"), "", true);
}
