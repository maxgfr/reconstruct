// Secret values never leave the analyzed repo. The output tree mirrors config
// and (in `mirror`/`embed` fidelity) source files, and it is the kind of folder
// people commit, share or hand to another agent. A real dotenv file (`.env`,
// `.env.local`, `.env.production`, `.envrc`…) holds live credentials, so its
// copy keeps every key name, comment and line but drops every value. Committed
// templates (`.env.example`, `.env.sample`, `.env.template`…) are documentation
// by design and stay verbatim.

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
