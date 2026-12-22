import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

describe("scripts/parity.mjs", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "rc-parity-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const parity = (plan: string) => {
    const r = spawnSync(process.execPath, [root("scripts/parity.mjs"), "--plan", plan], { encoding: "utf8" });
    return { status: r.status, text: r.stdout + r.stderr };
  };

  it("passes on the example plan and fails on one that only raises a consistency warning", () => {
    const example = root("tests/fixtures/scratch-plan/example.plan.json");
    expect(parity(example).status).toBe(0);
    const plan = JSON.parse(readFileSync(example, "utf8"));
    const card = plan.designSystem.components.find((c: { name: string }) => c.name === "BookCard");
    delete card.variants;
    delete card.states;
    const file = join(dir, "plan.json");
    writeFileSync(file, JSON.stringify(plan));
    const r = parity(file);
    expect(r.status).toBe(1);
    expect(r.text).toContain("`BookCard` declares no variants or states");
  });
});
