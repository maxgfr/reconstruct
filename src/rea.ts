import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { REA_EVIDENCE_DIR } from "./evidence.js";
import { redactValue } from "./redact.js";
import { assertInTree, staysInTree, writeInTree } from "./tree-write.js";

// rea, underneath. When the repo ships compiled artifacts the source walk cannot
// read (a native library, a .wasm module, an Electron .asar, an APK…) and the
// rea reverse-engineering MCP server is installed, the engine drives it itself
// over stdio: one static inspection per artifact, the results and rea's own
// evidence bundle written into `<out>/evidence/rea/`, so every `rea:ev_…` id in
// them is citable from the first scaffold on. Nothing here is required: rea is
// looked up, never installed, and any failure is recorded, never fatal.

export type ReaMode = "off" | "auto" | "on";

/** The per-run record written to `evidence/rea/INDEX.json`. */
export interface ReaReport {
  status: "ran" | "unavailable" | "failed";
  bin?: string;
  error?: string;
  artifacts: Array<{
    path: string;
    status: "inspected" | "failed" | "skipped";
    tool?: string;
    file?: string;
    evidenceIds: string[];
    error?: string;
    /** rea's exported bundles for this artifact (session chains export before closing). */
    bundles?: string[];
    /** Probes that did not apply or need a backend the user has not installed. */
    notes?: string[];
  }>;
  bundle?: string;
}

export interface ReaRunOptions {
  mode: ReaMode;
  /** Per-call deadline. Native analysis can take minutes on a large binary. */
  timeoutMs?: number;
  /** At most this many artifacts per run; the rest are recorded as skipped. */
  maxArtifacts?: number;
  /**
   * Wall-clock budget for the whole run. Per-call timeouts alone allowed about
   * 27 minutes per executable and hours per repo; past the budget the remaining
   * artifacts are recorded as skipped.
   */
  budgetMs?: number;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_ARTIFACTS = 25;
const DEFAULT_BUDGET_MS = 20 * 60_000;
const PROTOCOL_VERSION = "2025-06-18";

// Static inspection only: every tool here parses the file and none launches
// it. rea also has tools that RUN the target (capture_process_scenario,
// capture_electron_scenario…) or shell out to decoders; the engine never calls
// anything outside this list.
const STATIC_TOOLS = new Set([
  "analyze_javascript_application",
  "inspect_wasm_artifact",
  "inspect_android_package",
  "identify_flutter_build",
  "inspect_managed_artifact",
  "inspect_pe_resources",
  "inspect_binary_layout",
  "inspect_macho",
  "inspect_go_binary",
  "inspect_rust_binary",
  "open_binary",
  "inspect_artifact",
  "binary_overview",
  "close_binary",
  "export_evidence_bundle",
]);

/** The rea executable: `REA_BIN`, else `rea` on PATH. Null when absent. */
export function locateRea(env: NodeJS.ProcessEnv = process.env): string | null {
  const executable = (p: string): boolean => {
    try {
      if (!statSync(p).isFile()) return false;
      accessSync(p, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (env.REA_BIN) {
    const p = resolve(env.REA_BIN);
    return executable(p) ? p : null;
  }
  const names = process.platform === "win32" ? ["rea.cmd", "rea.exe", "rea"] : ["rea"];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const n of names) if (executable(join(dir, n))) return join(dir, n);
  }
  return null;
}

/**
 * `--rea on` with compiled artifacts to inspect but no rea installed: throw.
 * Callers run it before writing anything, so a refused run leaves no tree.
 */
export function assertReaAvailable(mode: ReaMode, artifacts: string[], env: NodeJS.ProcessEnv = process.env): void {
  if (mode === "on" && artifacts.length > 0 && !locateRea(env)) {
    throw new Error(
      `--rea on: the rea executable was not found (set REA_BIN, or install it with the user's approval: \`${REA_INSTALL_COMMAND.join(" ")}\`, Node 22+)`,
    );
  }
}

interface ToolDecl {
  name: string;
  inputSchema?: { properties?: Record<string, { type?: unknown }>; required?: string[] };
}

/**
 * Splits a stream of text chunks into lines. Only the NEW chunk is searched for
 * a newline and a partial line is kept as a list of pieces, so a single
 * multi-megabyte JSON-RPC response arriving in 64 KB chunks is linear — the
 * previous `buffer += chunk; buffer.indexOf("\n")` rescanned it from 0 on every
 * chunk (quadratic).
 */
export class LineSplitter {
  private partial: string[] = [];

  /** The complete lines `chunk` finishes, trimmed, blank ones dropped. */
  push(chunk: string): string[] {
    const lines: string[] = [];
    let start = 0;
    for (let nl = chunk.indexOf("\n"); nl !== -1; nl = chunk.indexOf("\n", start)) {
      this.partial.push(chunk.slice(start, nl));
      const line = this.partial.join("").trim();
      this.partial = [];
      if (line) lines.push(line);
      start = nl + 1;
    }
    if (start < chunk.length) this.partial.push(chunk.slice(start));
    return lines;
  }
}

/**
 * How to spawn `command` portably. A Windows `.cmd`/`.bat` shim (what npm
 * installs globally) only runs through the shell, and with `shell: true` Node
 * joins the command line unquoted — so a path with a space
 * (`C:\Users\John Doe\AppData\Roaming\npm\rea.cmd`) broke, and a `&` in it
 * would have run as a second command. The shim path is quoted for cmd.exe.
 */
export function spawnTarget(command: string, platform: NodeJS.Platform = process.platform): { command: string; shell: boolean } {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(command)) return { command, shell: false };
  return { command: `"${command.replace(/"/g, "")}"`, shell: true };
}

/** A minimal MCP client over newline-delimited JSON-RPC on a child's stdio. */
class StdioClient {
  private nextId = 1;
  private readonly lines = new LineSplitter();
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private stderr = "";
  private exited: Error | null = null;

  constructor(private readonly child: ChildProcess) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (this.stderr.length < 4096) this.stderr += chunk;
    });
    const fail = (why: string) => {
      this.exited = new Error(`${why}${this.stderr.trim() ? `: ${this.stderr.trim().slice(0, 400)}` : ""}`);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(this.exited);
      }
      this.pending.clear();
    };
    child.on("error", (e) => fail(`rea could not start (${e.message})`));
    child.on("exit", (code, signal) => fail(`rea exited (${signal ?? code})`));
    child.stdin?.on("error", () => {
      // EPIPE after the child died: the exit handler reports it.
    });
  }

  private onData(chunk: string): void {
    for (const line of this.lines.push(chunk)) this.onMessage(line);
  }

  private onMessage(line: string): void {
    let msg: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown } };
    try {
      msg = JSON.parse(line);
    } catch {
      return; // stray output on stdout; not ours to interpret
    }
    if (typeof msg.method === "string") {
      // A server→client request (roots/list, sampling…): we offer none.
      if (msg.id !== undefined) this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported by reconstruct" } });
      return;
    }
    const p = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
    if (!p) return;
    this.pending.delete(msg.id as number);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(String(msg.error.message ?? "rea returned an error")));
    else p.resolve(msg.result);
  }

  private send(msg: unknown): void {
    this.child.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.exited) return Promise.reject(this.exited);
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Tell rea to stop: dropping the request client-side only left it
        // working, so every later call queued behind the abandoned one.
        this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  close(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.child.stdin?.end();
    this.child.kill();
    // A child that ignores SIGTERM, or a grandchild (a Ghidra JVM) holding
    // the pipes, must not keep the CLI from exiting once the run is over.
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
    this.child.unref();
  }
}

/** The argument a tool takes its target path in, read from its schema. */
function pathArg(tool: ToolDecl): string | undefined {
  const props = Object.entries(tool.inputSchema?.properties ?? {}).filter(([, s]) => s?.type === undefined || s.type === "string");
  const required = new Set(tool.inputSchema?.required ?? []);
  const named = (re: RegExp) => props.find(([k]) => re.test(k) && required.has(k))?.[0] ?? props.find(([k]) => re.test(k))?.[0];
  return named(/^(path|target|file|artifact|input)(_path)?$/i) ?? named(/path|target|file/i);
}

function callArgs(tool: ToolDecl, target: string): Record<string, unknown> | undefined {
  const arg = pathArg(tool);
  if (!arg) return undefined;
  const props = tool.inputSchema?.properties ?? {};
  return { [arg]: target, ...("detail" in props ? { detail: "summary" } : {}), ...("provider_id" in props ? { provider_id: "auto" } : {}) };
}

// A session chain: the first tool opens the target by path, the middle ones
// read the opened target, the last closes it.
const SESSION = (tool: string) => ["open_binary", tool, "close_binary"];
// Native engine overview (Ghidra/Hopper/IDA, whichever rea's `auto` provider
// finds) — useful only where such a backend is installed, so it runs last.
const OVERVIEW = SESSION("binary_overview");

/**
 * The static probes for an artifact, by kind. Every probe that succeeds is
 * kept: a Go binary's module list and its section layout are both evidence.
 */
function probesFor(path: string): string[][] {
  const lower = path.toLowerCase();
  if (lower.endsWith(".asar")) return [["analyze_javascript_application"]];
  if (lower.endsWith(".wasm")) return [["inspect_wasm_artifact"], ["inspect_binary_layout"]];
  if (/\.(apk|aab|xapk)$/.test(lower)) return [["inspect_android_package"], ["identify_flutter_build"]];
  if (/\.(dll|exe)$/.test(lower)) {
    return [["inspect_managed_artifact"], ["inspect_binary_layout"], ["inspect_pe_resources"], ["inspect_go_binary"], ["inspect_rust_binary"], OVERVIEW];
  }
  if (/\.(so|dylib|node)$/.test(lower) || /\.so\.\d[\d.]*$/.test(lower) || !/\.[^/]+$/.test(lower)) {
    return [["inspect_binary_layout"], SESSION("inspect_macho"), ["inspect_go_binary"], ["inspect_rust_binary"], OVERVIEW];
  }
  // Packages and archives rea opens as a target (.ipa, .pck, .dex, .beam…).
  return [SESSION("inspect_artifact")];
}

function slug(path: string): string {
  return path.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "artifact";
}

/**
 * The evidence file stem of each artifact. The readable slug flattens every
 * separator to `_`, so `lib/x.so` and `lib_x.so` share one — and the second
 * artifact's evidence would overwrite the first's while INDEX.json still listed
 * both. Colliding slugs get a short, path-derived (so stable) hash suffix.
 */
export function artifactSlugs(paths: readonly string[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const p of new Set(paths)) count.set(slug(p), (count.get(slug(p)) ?? 0) + 1);
  return new Map(
    paths.map((p) => {
      const base = slug(p);
      return [p, (count.get(base) ?? 0) > 1 ? `${base}-${createHash("sha256").update(p).digest("hex").slice(0, 8)}` : base];
    }),
  );
}

const EV_RE = /\bev_[0-9a-f]{64}\b/g;

/**
 * The error a tool result carries, if any. rea reports most failures as a
 * normal result whose payload is `{ "error": { message, … } }` — not only
 * through `isError` — so both are read.
 */
function errorText(result: unknown): string | undefined {
  const r = result as { isError?: unknown; structuredContent?: unknown; content?: Array<{ text?: unknown }> } | undefined;
  const texts = (r?.content ?? []).map((c) => (typeof c?.text === "string" ? c.text : ""));
  const fromPayload = (v: unknown): string | undefined => {
    const e = (v as { error?: unknown } | null)?.error;
    if (!e) return undefined;
    return typeof e === "string" ? e : String((e as { message?: unknown }).message ?? "rea reported an error");
  };
  const clip = (s: string) => s.trim().slice(0, 400);
  const structured = fromPayload(r?.structuredContent);
  if (structured) return clip(structured);
  for (const t of texts) {
    try {
      const parsed = fromPayload(JSON.parse(t));
      if (parsed) return clip(parsed);
    } catch {
      // not JSON: plain prose
    }
  }
  return r?.isError ? clip(texts.join(" ")) || "rea reported an error" : undefined;
}

/**
 * Inspect `artifacts` (repo-relative paths) with rea and write the results under
 * `<out>/evidence/rea/`. Resolves with the run's report — also written as
 * `INDEX.json` whenever rea was found. Rejects only in `on` mode when rea is
 * not installed; every other problem is recorded in the report.
 */
export async function runRea(repo: string, out: string, artifacts: string[], opts: ReaRunOptions): Promise<ReaReport> {
  const env = opts.env ?? process.env;
  const dir = join(out, REA_EVIDENCE_DIR);
  const previous = readPreviousIndex(dir);
  if (opts.mode === "off" || artifacts.length === 0) {
    forgetRemovedArtifacts(out, previous, artifacts);
    return { status: "unavailable", artifacts: [] };
  }
  assertReaAvailable(opts.mode, artifacts, env);
  const bin = locateRea(env);
  if (!bin) {
    forgetRemovedArtifacts(out, previous, artifacts);
    return { status: "unavailable", artifacts: [] };
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const max = opts.maxArtifacts ?? DEFAULT_MAX_ARTIFACTS;
  const deadline = Date.now() + (opts.budgetMs ?? DEFAULT_BUDGET_MS);
  assertInTree(out, [`${REA_EVIDENCE_DIR}/INDEX.json`]);
  mkdirSync(dir, { recursive: true });
  const report: ReaReport = { status: "ran", bin, artifacts: [] };

  let client: StdioClient | undefined;
  try {
    // Inside the try: a synchronous spawn failure (EINVAL on a Windows shim)
    // is a failed run, never a failed reconstruction.
    const target = spawnTarget(bin);
    const child = spawn(target.command, ["mcp"], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"], shell: target.shell });
    const rpc = new StdioClient(child);
    client = rpc;
    await rpc.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "reconstruct", version: "1" } }, timeoutMs);
    rpc.notify("notifications/initialized");
    const listed = (await rpc.request("tools/list", {}, timeoutMs)) as { tools?: ToolDecl[] };
    const tools = new Map((listed.tools ?? []).filter((t) => STATIC_TOOLS.has(t.name)).map((t) => [t.name, t]));

    // rea's own portable bundle of what it retained so far. Kept only when it
    // carries evidence ids — an empty bundle would only look like coverage.
    const exportBundle = async (name: string): Promise<string | undefined> => {
      const exporter = tools.get("export_evidence_bundle");
      const arg = exporter && pathArg(exporter);
      if (!exporter || !arg) return undefined;
      const rel = `${REA_EVIDENCE_DIR}/${name}`;
      if (!staysInTree(out, rel)) return undefined;
      const overwrite = "overwrite" in (exporter.inputSchema?.properties ?? {}) ? { overwrite: true } : {};
      try {
        const res = await rpc.request("tools/call", { name: exporter.name, arguments: { [arg]: join(out, rel), ...overwrite } }, timeoutMs);
        if (!errorText(res) && EV_RE.test(readFileSync(join(out, rel), "utf8"))) return rel;
      } catch {
        // No bundle: the per-artifact results already carry the evidence ids.
      } finally {
        EV_RE.lastIndex = 0;
      }
      rmSync(join(out, rel), { force: true });
      return undefined;
    };

    const slugs = artifactSlugs(artifacts);
    for (const [i, rel] of artifacts.entries()) {
      if (i >= max) {
        report.artifacts.push({ path: rel, status: "skipped", evidenceIds: [], error: `over the ${max}-artifact cap of one run` });
        continue;
      }
      if (Date.now() >= deadline) {
        report.artifacts.push({ path: rel, status: "skipped", evidenceIds: [], error: "over the run's time budget" });
        continue;
      }
      const abs = join(repo, rel);
      const results: Record<string, unknown> = {};
      const succeeded: string[] = [];
      const problems: string[] = [];
      const bundles: string[] = [];
      for (const chain of probesFor(rel)) {
        if (!chain.every((n) => tools.has(n))) continue;
        const [first, ...rest] = chain as [string, ...string[]];
        const args = callArgs(tools.get(first) as ToolDecl, abs);
        if (!args) continue;
        const label = chain.length > 1 ? (chain[1] as string) : first;
        if (Date.now() >= deadline) {
          problems.push(`${label}: skipped — over the run's time budget`);
          continue;
        }
        // A session chain closes whatever happened — also when open_binary
        // itself timed out, since rea may still complete it on its side.
        const close = rest.length ? (rest[rest.length - 1] as string) : undefined;
        try {
          const head = await rpc.request("tools/call", { name: first, arguments: args }, timeoutMs);
          const opened = errorText(head);
          if (opened) throw new Error(opened);
          if (rest.length === 0) {
            results[first] = head;
            succeeded.push(first);
            continue;
          }
          // A session chain: read the opened target, then always close it.
          const read = rest[0] as string;
          const readArgs = "detail" in (tools.get(read)?.inputSchema?.properties ?? {}) ? { detail: "summary" } : {};
          const res = await rpc.request("tools/call", { name: read, arguments: readArgs }, timeoutMs);
          const readError = errorText(res);
          if (readError) throw new Error(readError);
          // Only a successful read is evidence: a failed one's payload must not
          // make its ids citable.
          results[label] = { open_binary: head, [read]: res };
          // close_binary clears rea's retained records: export them first.
          const saved = await exportBundle(`${slugs.get(rel)}.${read}.bundle.json`);
          if (saved) bundles.push(saved);
          succeeded.push(label);
        } catch (e) {
          if (/rea exited|could not start/.test((e as Error).message)) throw e;
          problems.push(`${label}: ${(e as Error).message}`);
        } finally {
          if (close) await rpc.request("tools/call", { name: close, arguments: {} }, timeoutMs).catch(() => undefined);
        }
      }
      if (succeeded.length === 0) {
        report.artifacts.push({
          path: rel,
          status: "failed",
          evidenceIds: [],
          error: problems.join("; ") || "no static rea tool on this server inspects this kind of artifact",
        });
        continue;
      }
      const file = `${slugs.get(rel)}.json`;
      const body = JSON.stringify(redactValue({ artifact: rel, tools: succeeded, results }), null, 2);
      writeInTree(out, `${REA_EVIDENCE_DIR}/${file}`, `${body}\n`);
      report.artifacts.push({
        path: rel,
        status: "inspected",
        tool: succeeded.join(", "),
        file: `${REA_EVIDENCE_DIR}/${file}`,
        evidenceIds: [...new Set(body.match(EV_RE) ?? [])].sort(),
        ...(bundles.length ? { bundles } : {}),
        // What did not apply (a Go probe on a C library) or needs a backend
        // the user has not installed (the native overview without Ghidra).
        ...(problems.length ? { notes: problems } : {}),
      });
    }

    // What the path-based probes left in rea's retained session.
    if (report.artifacts.some((a) => a.status === "inspected")) {
      const saved = await exportBundle("session.bundle.json");
      if (saved) report.bundle = saved;
    }
  } catch (e) {
    report.status = "failed";
    report.error = (e as Error).message;
  } finally {
    client?.close();
  }
  pruneStaleEvidence(out, previous, report);
  writeInTree(out, `${REA_EVIDENCE_DIR}/INDEX.json`, `${JSON.stringify(redactValue(report), null, 2)}\n`);
  return report;
}

/** The engine-written files an INDEX.json names (per-artifact results, bundles, the session bundle). */
function indexedFiles(index: ReaReport): string[] {
  return [...index.artifacts.flatMap((a) => [...(a.file ? [a.file] : []), ...(a.bundles ?? [])]), ...(index.bundle ? [index.bundle] : [])].filter(
    (rel) => rel.startsWith(`${REA_EVIDENCE_DIR}/`) && !rel.slice(REA_EVIDENCE_DIR.length + 1).includes("/"),
  );
}

function readPreviousIndex(dir: string): ReaReport | undefined {
  try {
    const index = JSON.parse(readFileSync(join(dir, "INDEX.json"), "utf8")) as ReaReport;
    return Array.isArray(index?.artifacts) ? index : undefined;
  } catch {
    return undefined;
  }
}

/**
 * After a run: delete what the PREVIOUS run's INDEX named and this run did not
 * rewrite (an artifact that now fails, was skipped, or is gone), so its
 * evidence ids stop resolving. Files the agent exported itself are not in any
 * INDEX and are never touched.
 */
function pruneStaleEvidence(out: string, previous: ReaReport | undefined, current: ReaReport): void {
  if (!previous) return;
  const keep = new Set(indexedFiles(current));
  for (const rel of indexedFiles(previous)) {
    if (!keep.has(rel) && staysInTree(out, rel)) rmSync(join(out, rel), { force: true });
  }
}

/**
 * When rea does not run (off, not installed, no artifacts): the previous
 * evidence of artifacts still in the repo stays — rea may simply be absent
 * here — but the evidence of artifacts that are GONE no longer describes
 * anything, so it and their INDEX entries are removed.
 */
function forgetRemovedArtifacts(out: string, previous: ReaReport | undefined, artifacts: string[]): void {
  if (!previous) return;
  const present = new Set(artifacts);
  const gone = previous.artifacts.filter((a) => !present.has(a.path));
  if (!gone.length) return;
  const kept: ReaReport = { ...previous, artifacts: previous.artifacts.filter((a) => present.has(a.path)) };
  if (!kept.artifacts.some((a) => a.status === "inspected")) delete kept.bundle;
  pruneStaleEvidence(out, previous, kept);
  writeInTree(out, `${REA_EVIDENCE_DIR}/INDEX.json`, `${JSON.stringify(kept, null, 2)}\n`);
}

/** One line for the CLI summary. */
export function formatReaReport(r: ReaReport, total: number, mode: ReaMode = "auto"): string | undefined {
  if (r.status === "unavailable") {
    if (!total) return undefined;
    if (mode === "off") return `  rea:      off (--rea off) — ${total} compiled artifact(s) left for the agent`;
    return `  rea:      not installed — ${total} compiled artifact(s) the source walk cannot read. Install rea to inspect them: --install-rea (see references/rea-companion.md)`;
  }
  const n = (s: string) => r.artifacts.filter((a) => a.status === s).length;
  if (r.status === "failed" && n("inspected") === 0) return `  rea:      failed — ${r.error ?? "unknown error"} (see ${REA_EVIDENCE_DIR}/INDEX.json)`;
  const ids = r.artifacts.reduce((k, a) => k + a.evidenceIds.length, 0);
  return `  rea:      inspected ${n("inspected")}/${total} compiled artifact(s) · ${ids} evidence id(s)${n("failed") ? ` · ${n("failed")} failed` : ""}${n("skipped") ? ` · ${n("skipped")} skipped` : ""} → ${REA_EVIDENCE_DIR}/INDEX.json`;
}

// ---------------------------------------------------------------------------
// Proposing the install. reconstruct never installs rea on its own: the user
// asks for it (`--install-rea`), sees exactly what will run, and confirms —
// interactively, or with `--yes` once they have agreed to an agent asking.
// ---------------------------------------------------------------------------

/**
 * The rea release `--install-rea` installs: an exact version, never a floating
 * latest, so the user approves a known package. The single source of the pin:
 * the CLI, the MCP server and the docs all quote it (tests/rea-install.test.ts
 * keeps them in step). Bump it deliberately, after checking the integration.
 */
export const REA_VERSION = "6.10.1";

/** The global npm install that puts `rea` on PATH (what `--rea` looks for). */
export const REA_INSTALL_COMMAND = ["npm", "install", "--global", `rea-agents@${REA_VERSION}`] as const;

/**
 * rea's documented Node support: 22.x from 22.23.4, 24.x from 24.22.1, 26.x
 * from 26.12.1, and later even majors. Odd majors and earlier patches are not.
 */
export function reaSupportsNode(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.replace(/^v/, "").split(/[.-]/).map(Number);
  const atLeast = (m: number, p: number) => minor > m || (minor === m && patch >= p);
  if (major === 22) return atLeast(23, 4);
  if (major === 24) return atLeast(22, 1);
  if (major === 26) return atLeast(12, 1);
  return major > 26 && major % 2 === 0;
}

export interface InstallReaDeps {
  env: NodeJS.ProcessEnv;
  nodeVersion: string;
  /** Whether a human can answer a prompt. */
  interactive: boolean;
  ask(question: string): Promise<boolean>;
  /** Run a command with inherited stdio; returns its exit status. */
  run(command: string, args: string[]): number;
  log(line: string): void;
}

/**
 * Offer to install rea: say what it is and exactly what will run, confirm,
 * install, then offer `rea setup` (registering rea with the user's agents).
 * Returns the exit status: 0 installed or already there, 1 failed, 2 not
 * confirmed (nothing was run).
 */
export async function installRea(opts: { yes: boolean }, deps: InstallReaDeps): Promise<number> {
  const { log } = deps;
  const existing = locateRea(deps.env);
  if (existing) {
    log(`reconstruct --install-rea: rea is already installed (${existing}).`);
    log("  Update it with `rea update`; check its engines with `rea doctor --json`.");
    return 0;
  }
  const command = REA_INSTALL_COMMAND.join(" ");
  log("reconstruct --install-rea: rea (https://github.com/morluto/rea) is not installed.");
  log("  It inspects what source analysis cannot read: native libraries and executables, WebAssembly,");
  log("  .NET, Android, Electron and JavaScript apps. Once it is installed, every scaffold of a repo that");
  log("  ships compiled artifacts writes citable evidence into <out>/evidence/rea/ (--rea, default auto).");
  log(`  This will run: ${command}   (a global install of rea ${REA_VERSION}, pinned; MIT-licensed, from the npm registry)`);
  if (!reaSupportsNode(deps.nodeVersion)) {
    log(`  ⚠ rea supports Node 22.23.4+, 24.22.1+ or 26.12.1+; this is Node ${deps.nodeVersion.replace(/^v/, "")} — it may refuse to run.`);
  }
  if (!opts.yes) {
    if (!deps.interactive) {
      log("  Nothing was run: confirm with the user, then re-run with --install-rea --yes (or run the command yourself).");
      return 2;
    }
    if (!(await deps.ask("Install rea now? [y/N] "))) {
      log("  Nothing was run. The command above installs it whenever you want.");
      return 2;
    }
  }
  const [npm, ...npmArgs] = REA_INSTALL_COMMAND;
  const status = deps.run(process.platform === "win32" ? `${npm}.cmd` : npm, npmArgs);
  if (status !== 0) {
    log(`  ✗ \`${command}\` exited ${status}. Fix the npm error above (permissions: use a Node version manager or set npm's prefix), then retry.`);
    return 1;
  }
  const installed = locateRea(deps.env);
  if (!installed) {
    log("  ✗ npm succeeded but `rea` is not on PATH — add npm's global bin directory to PATH, or point REA_BIN at it.");
    return 1;
  }
  log(`  ✓ rea installed (${installed}). Scaffolds now inspect compiled artifacts automatically.`);
  // Registering rea's own MCP server and skill with the user's agents is rea's
  // job, and an interactive one (it shows its plan and asks): offered, never forced.
  if (deps.interactive && !opts.yes && (await deps.ask("Register rea with your AI agents too (`rea setup` shows its plan first)? [y/N] "))) {
    deps.run(installed, ["setup"]);
  } else {
    log("  Optional: `rea setup` registers rea's MCP server and skill with your agents (it shows its plan first).");
  }
  log("  Optional engines, checked with `rea doctor --provider <id> --json`: Ghidra 12.1 + JDK 21 (GHIDRA_INSTALL_DIR),");
  log("  Hopper (`rea setup --install-hopper`), IDA; WABT 1.0.42 for WebAssembly (REA_WABT_BIN_DIRECTORY).");
  return 0;
}
