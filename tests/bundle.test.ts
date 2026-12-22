import { describe, it, expect } from "vitest";
import { demoteHeadings, mergeArtifacts, mergeFeatures, mergeSpecs, stripSourceMaterial, summarize } from "../src/prd/bundle.js";
import type { Artifact, Inventory, Options, StackInfo } from "../src/types.js";

const STACK: StackInfo = {
  languages: ["TypeScript"],
  primaryLanguage: "TypeScript",
  frameworks: ["Next.js", "React"],
  libraries: ["Drizzle ORM", "tRPC"],
  packageManagers: ["bun"],
  hasTypeScript: true,
};

function makeInv(over: Partial<Inventory> = {}): Inventory {
  return {
    generatedWith: "reconstruct@test",
    generation: { mode: "preserve", level: "light", fidelity: "mirror", granularity: "coarse" },
    repoName: "demo",
    stack: STACK,
    fileCount: 42,
    totalLines: 1234,
    files: [],
    dependencies: [],
    routes: [
      { route: "/", file: "app/page.tsx", kind: "page" },
      { route: "/api/users", file: "app/api/users/route.ts", kind: "api" },
    ],
    i18n: { locales: ["en", "fr"], files: ["messages/en.json", "messages/fr.json"], keyCount: 3 },
    schemas: ["db/schema.ts"],
    configs: ["next.config.js"],
    docs: ["README.md"],
    envVars: ["DATABASE_URL"],
    scripts: {},
    features: [
      { slug: "01-core", name: "Core", description: "Foundations", kind: "feature", files: ["a.ts"], routes: [] },
      { slug: "02-auth", name: "Auth", description: "Login flow", kind: "feature", files: ["b.ts"], routes: [] },
    ],
    hints: {
      routeCandidates: ["x"],
      apiCandidates: ["y", "z"],
      schemaCandidates: ["db/schema.ts"],
      realtimeCandidates: [],
      authCandidates: [],
      designSystemCandidates: [],
      entryPoints: ["main.ts"],
    },
    unknowns: ["Map the tRPC procedures into INTERFACES.md"],
    excludedCount: 0,
    ...over,
  };
}

function makeOpts(over: Partial<Options> = {}): Options {
  return {
    repo: "/repo",
    out: "/out",
    mode: "preserve",
    level: "light",
    fidelity: "mirror",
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
    ...over,
  };
}

/** The artifacts a real render produces (markdown bodies trimmed to essentials). */
function sampleArtifacts(): Artifact[] {
  return [
    { relPath: "REBUILD.md", content: "# REBUILD — demo\n\nBuild order here.\n" },
    { relPath: "00-overview/PRD.md", content: "# Overview\n\nProduct summary.\n" },
    { relPath: "architecture/ARCHITECTURE.md", content: "# Architecture\n\n## Layers\nText.\n" },
    { relPath: "architecture/INTERFACES.md", content: "# Interfaces\n\nRoutes.\n" },
    { relPath: "architecture/DATA-MODEL.md", content: "# Data model\n\nEntities.\n" },
    { relPath: "architecture/DESIGN-SYSTEM.md", content: "# Design system\n\nTokens.\n" },
    { relPath: "architecture/diagram.md", content: "# Diagram\n\n```mermaid\ngraph TD\n```\n" },
    { relPath: "features/01-core/PRD.md", content: "# Core\n\nCore feature.\n" },
    { relPath: "features/02-auth/PRD.md", content: "# Auth\n\nAuth feature.\n" },
    { relPath: "inventory.json", content: '{"INVENTORY_SENTINEL":true}\n' },
  ];
}

describe("demoteHeadings", () => {
  it("adds one level to ATX headings", () => {
    expect(demoteHeadings("# Title")).toBe("## Title");
    expect(demoteHeadings("## Sub")).toBe("### Sub");
  });

  it("demotes by an arbitrary amount", () => {
    expect(demoteHeadings("# Title", 2)).toBe("### Title");
  });

  it("leaves headings inside ``` fenced code blocks untouched", () => {
    const md = ["# Real", "```sh", "# not a heading", "```", "## Also real"].join("\n");
    const out = demoteHeadings(md);
    expect(out).toContain("## Real");
    expect(out).toContain("### Also real");
    expect(out).toContain("\n# not a heading\n"); // unchanged inside the fence
  });

  it("respects ~~~ fences too", () => {
    const md = ["~~~", "# inside tilde", "~~~", "# outside"].join("\n");
    const out = demoteHeadings(md);
    expect(out).toContain("\n# inside tilde\n");
    expect(out).toContain("## outside");
  });

  it("ignores '#text' with no space (not a heading)", () => {
    expect(demoteHeadings("#hashtag stays")).toBe("#hashtag stays");
  });

  it("caps at h6 (never produces h7)", () => {
    expect(demoteHeadings("###### Deep")).toBe("###### Deep");
  });
});

describe("mergeArtifacts", () => {
  const out = mergeArtifacts(sampleArtifacts(), makeInv(), makeOpts());

  it("has exactly one top-level H1 (the bundle title)", () => {
    const h1s = out.split("\n").filter((l) => /^# (?!#)/.test(l));
    expect(h1s.length).toBe(1);
    expect(h1s[0]).toContain("demo");
  });

  it("includes a table of contents linking to section anchors", () => {
    expect(out).toMatch(/## Contents/i);
    expect(out).toContain("(#overview)");
    expect(out).toContain("(#feature-01-core)");
    expect(out).toContain('id="overview"');
  });

  it("demotes each embedded document's headings", () => {
    expect(out).toContain("## Overview"); // was "# Overview"
    expect(out).toContain("## Core"); // was "# Core"
    expect(out).toContain("### Layers"); // was "## Layers"
  });

  it("excludes inventory.json, SUMMARY.md and RECONSTRUCTION.md", () => {
    const arts = [
      ...sampleArtifacts(),
      { relPath: "SUMMARY.md", content: "# SUMMARY_SENTINEL\n" },
      { relPath: "RECONSTRUCTION.md", content: "# MERGE_SENTINEL\n" },
    ];
    const merged = mergeArtifacts(arts, makeInv(), makeOpts());
    expect(merged).not.toContain("INVENTORY_SENTINEL");
    expect(merged).not.toContain("SUMMARY_SENTINEL");
    expect(merged).not.toContain("MERGE_SENTINEL");
  });

  it("orders sections: overview → architecture → features → build order", () => {
    const iOverview = out.indexOf("Overview");
    const iArch = out.indexOf("## Architecture");
    const iCore = out.indexOf("## Core");
    const iAuth = out.indexOf("## Auth");
    const iRebuild = out.indexOf("REBUILD");
    expect(iOverview).toBeLessThan(iArch);
    expect(iArch).toBeLessThan(iCore);
    expect(iCore).toBeLessThan(iAuth); // inventory feature order preserved
    expect(iAuth).toBeLessThan(iRebuild); // build order closes the document
  });

  it("includes the design system section, anchored between data model and features", () => {
    expect(out).toContain("## Design system");
    expect(out).toContain("(#design-system)"); // TOC link
    expect(out).toContain('id="design-system"'); // section anchor
    const iDataModel = out.indexOf("## Data model");
    const iDesign = out.indexOf("## Design system");
    const iCore = out.indexOf("## Core");
    expect(iDataModel).toBeLessThan(iDesign);
    expect(iDesign).toBeLessThan(iCore);
  });
});

describe("summarize", () => {
  const out = summarize(makeInv(), makeOpts());

  it("leads with the repo name and the stack", () => {
    expect(out).toContain("demo");
    expect(out).toContain("TypeScript");
    expect(out).toContain("Next.js");
  });

  it("reports notable libraries and size", () => {
    expect(out).toContain("Drizzle ORM");
    expect(out).toContain("42"); // file count
    expect(out).toContain("1234"); // total lines
  });

  it("lists every feature in build order with its PRD path", () => {
    expect(out).toContain("Core");
    expect(out).toContain("features/01-core/PRD.md");
    expect(out).toContain("Auth");
    expect(out).toContain("features/02-auth/PRD.md");
  });

  it("surfaces locales, counts and unknowns to resolve", () => {
    expect(out).toContain("en");
    expect(out).toContain("fr");
    expect(out).toMatch(/Map the tRPC procedures/);
  });

  it("points to REBUILD.md as the next step", () => {
    expect(out).toContain("REBUILD.md");
  });
});

describe("summarize (scratch mode)", () => {
  // A greenfield inventory: no files/lines/routes by construction — the surface
  // lives in the pre-filled interfaces/dataModel/enums instead.
  const scratchInv = makeInv({
    generation: { mode: "scratch", level: "complex", fidelity: "describe", granularity: "coarse" },
    fileCount: 0,
    totalLines: 0,
    routes: [],
    interfaces: [
      { method: "POST", path: "/api/rolls", kind: "REST" },
      { method: "GET", path: "/api/rolls", kind: "REST" },
      { method: "DELETE", path: "/api/rolls/:id", kind: "REST" },
    ],
    dataModel: [
      { entity: "Roll", fields: [{ name: "id", type: "string" }] },
      { entity: "User", fields: [{ name: "id", type: "string" }] },
    ],
    enums: [{ name: "Visibility", members: ["public", "private"] }],
    features: [
      {
        slug: "01-rolls",
        name: "Rolls",
        description: "Create and share rolls",
        kind: "feature",
        files: [],
        routes: [],
        interfaces: ["POST /api/rolls"],
        entities: ["Roll"],
      },
    ],
    unknowns: [],
  });
  const out = summarize(scratchInv, makeOpts({ scratch: true, mode: "scratch", fidelity: "describe" }));

  it("does not report file/line/route sizes (all zero by construction)", () => {
    expect(out).not.toContain("0 files");
    expect(out).not.toContain("**Routes:** 0");
  });

  it("reports the plan surface instead: operations, entities, enums", () => {
    expect(out).toContain("3 operation(s)");
    expect(out).toContain("2 entit");
    expect(out).toContain("1 enum(s)");
  });

  it("annotates each feature with its interface/entity counts instead of file counts", () => {
    expect(out).not.toContain("(0 file(s))");
    expect(out).toMatch(/1 operation\(s\) · 1 entit/);
  });

  it("keeps the code path unchanged", () => {
    const code = summarize(makeInv(), makeOpts());
    expect(code).toContain("42 files");
    expect(code).toContain("**Routes:** 2");
    expect(code).toContain("(1 file(s))");
  });
});

describe("mergeFeatures", () => {
  const out = mergeFeatures(sampleArtifacts(), makeInv(), makeOpts());

  it("has exactly one top-level H1 (the features title)", () => {
    const h1s = out.split("\n").filter((l) => /^# (?!#)/.test(l));
    expect(h1s.length).toBe(1);
    expect(h1s[0]).toContain("demo");
    expect(h1s[0]).toMatch(/Features/i);
  });

  it("includes only the feature PRDs, in build order", () => {
    expect(out).toContain("## Core"); // was "# Core"
    expect(out).toContain("## Auth"); // was "# Auth"
    expect(out.indexOf("## Core")).toBeLessThan(out.indexOf("## Auth"));
  });

  it("excludes overview, architecture, diagram and build-order docs", () => {
    expect(out).not.toContain("## Overview");
    expect(out).not.toContain("## Architecture");
    expect(out).not.toContain("## Interfaces");
    expect(out).not.toContain("## Data model");
    expect(out).not.toContain("Build order here.");
    expect(out).not.toContain("INVENTORY_SENTINEL");
  });

  it("links to feature anchors in its table of contents", () => {
    expect(out).toMatch(/## Contents/i);
    expect(out).toContain("(#feature-01-core)");
    expect(out).toContain('id="feature-02-auth"');
  });

  it("points back to RECONSTRUCTION.md for the full tree", () => {
    expect(out).toContain("RECONSTRUCTION.md");
  });

  it("handles a tree with no features gracefully", () => {
    const noPrds = sampleArtifacts().filter((a) => !a.relPath.startsWith("features/"));
    const empty = mergeFeatures(noPrds, makeInv({ features: [] }), makeOpts());
    expect(empty).toMatch(/No features detected/i);
  });
});

const FEAT_WITH_SOURCE = [
  "# Core",
  "",
  "## Functional requirements",
  "1. Does the thing.",
  "",
  "## Source material",
  "",
  "Key source for this unit:",
  "",
  "#### `src/core.ts`",
  "```ts",
  "export const SOURCE_CODE_SENTINEL = 1;",
  "## not a heading (inside the code fence)",
  "```",
  "",
  "## Definition of done",
  "- [ ] Built.",
  "",
].join("\n");

describe("stripSourceMaterial", () => {
  const out = stripSourceMaterial(FEAT_WITH_SOURCE);

  it("removes the ## Source material section, including its fenced code", () => {
    expect(out).not.toContain("## Source material");
    expect(out).not.toContain("SOURCE_CODE_SENTINEL");
    expect(out).not.toContain("#### `src/core.ts`");
  });

  it("keeps the sections before and after it", () => {
    expect(out).toContain("## Functional requirements");
    expect(out).toContain("1. Does the thing.");
    expect(out).toContain("## Definition of done");
    expect(out).toContain("- [ ] Built.");
  });

  it("does not end the section early on a ## line inside the code fence", () => {
    expect(out).not.toContain("## not a heading (inside the code fence)");
  });

  it("is a no-op when there is no Source material section", () => {
    const md = "# Feature\n\n## Functional requirements\n1. x.\n";
    expect(stripSourceMaterial(md).trim()).toBe(md.trim());
  });

  it("strips ONLY Source material — a fenced snippet in another section survives", () => {
    const md = [
      "# Feature",
      "",
      "## Interfaces & data",
      "Input shape:",
      "```ts",
      "const KEPT_CONTRACT_SNIPPET = z.object({ id: z.string() });",
      "```",
      "",
      "## Source material",
      "```ts",
      "const DROPPED_IMPLEMENTATION = 1;",
      "```",
      "",
      "## Definition of done",
      "- [ ] done",
      "",
    ].join("\n");
    const out = stripSourceMaterial(md);
    expect(out).toContain("KEPT_CONTRACT_SNIPPET"); // contract notation in a spec section is preserved
    expect(out).not.toContain("DROPPED_IMPLEMENTATION"); // the implementation dump is removed
    expect(out).toContain("## Definition of done");
  });
});

describe("mergeSpecs", () => {
  // The implement-from spec: the WHOLE tree (overview + architecture + features)
  // with every feature's `## Source material` (embedded code) stripped.
  const arts: Artifact[] = [
    { relPath: "00-overview/PRD.md", content: "# Overview\n\nProduct summary.\n" },
    { relPath: "architecture/ARCHITECTURE.md", content: "# Architecture\n\n## Layers\nText.\n" },
    { relPath: "architecture/INTERFACES.md", content: "# Interfaces\n\nThe full interface surface.\n" },
    { relPath: "architecture/DATA-MODEL.md", content: "# Data model\n\nEntities and enums.\n" },
    { relPath: "features/01-core/PRD.md", content: FEAT_WITH_SOURCE },
    {
      relPath: "features/02-auth/PRD.md",
      content: "# Auth\n\n## Functional requirements\n1. Login.\n\n## Source material\n\n```ts\nconst AUTH_SOURCE_SENTINEL = 1;\n```\n",
    },
    { relPath: "REBUILD.md", content: "# REBUILD\n\nBuild order.\n" },
    { relPath: "inventory.json", content: "{}\n" },
  ];
  const out = mergeSpecs(arts, makeInv(), makeOpts());

  it("titles itself 'Specs' with a single H1", () => {
    const h1s = out.split("\n").filter((l) => /^# (?!#)/.test(l));
    expect(h1s.length).toBe(1);
    expect(h1s[0]).toMatch(/— Specs$/);
  });

  it("is self-sufficient: includes the architecture (interfaces + data model) and overview", () => {
    expect(out).toContain("## Overview"); // demoted from "# Overview"
    expect(out).toContain("## Architecture");
    expect(out).toContain("## Interfaces");
    expect(out).toContain("## Data model");
    expect(out).toContain("The full interface surface.");
    expect(out).toContain("Entities and enums.");
  });

  it("keeps the feature spec prose but strips every feature's embedded source code", () => {
    expect(out).toContain("### Functional requirements"); // demoted from ##
    expect(out).not.toContain("SOURCE_CODE_SENTINEL");
    expect(out).not.toContain("AUTH_SOURCE_SENTINEL");
    // A surviving "## Source material" would demote to "### Source material".
    expect(out).not.toContain("### Source material");
  });

  it("points back to RECONSTRUCTION.md (the same tree with source)", () => {
    expect(out).toContain("RECONSTRUCTION.md");
  });
});

describe("demoteHeadings — fenced code next to a setext underline", () => {
  it("never turns a closing fence into a heading", () => {
    const md = "Intro\n\n```\ncode\n```\n===\n";
    expect(demoteHeadings(md)).not.toMatch(/^#+ ```/m);
    expect(demoteHeadings(md)).toContain("```\n===");
  });

  it("still converts a real setext H1", () => {
    expect(demoteHeadings("Title\n===\n")).toBe("## Title\n");
  });
});
