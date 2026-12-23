# `plan.json`

The result of the interview. The engine checks it, then renders the same tree as for a repo, with the
shared tables filled in. Only the fields marked REQUIRED are needed, but each one left out is a contract
that the rebuild will not have.

```jsonc
{
  "project": {                          // REQUIRED
    "name":     "string",               //   REQUIRED — repoName + 00-overview title
    "summary":  "string",               //   REQUIRED — product one-liner
    "audience": "string",               //   optional
    "value":    "string"                //   optional
  },
  "stack": {                            // REQUIRED
    "primaryLanguage": "string",        //   REQUIRED
    "languages":       ["string"],      //   default: [primaryLanguage]
    "frameworks":      ["string"],      //   default: []
    "libraries":       ["string"],      //   default: []
    "packageManagers": ["string"],      //   default: []
    "hasTypeScript":   true             //   default: inferred from primaryLanguage
  },
  "dependencies": [                     // optional, default: []
    { "manager": "string", "manifest": "string",
      "runtime": { "dep": "ver" },      //   default: {}
      "dev":     { "dep": "ver" } }     //   default: {}
  ],
  "envVars": ["string"],                // optional, default: []
  "i18n": {                             // optional, default: null (omit or null = no i18n)
    "locales":  ["string"],             //   REQUIRED when i18n is present
    "messages": {                       //   optional — the buildable message catalog
      "sourceLocale": "string",         //     locale the source strings are written in
      "namespaces":   ["string"],       //     top-level message namespaces
      "entries": [ { "key": "string", "source": "string" } ] } },  // keys + source strings
  "dataModel": [                        // optional, default: []
    { "entity": "string",
      "fields": [ { "name": "string", "type": "string",
                    "constraints": "string",   // PK/FK->table.col/not null/default/unique
                    "enumRef": "string" } ],   // optional: an enums[].name (sets the member set)
      "relations": ["string"],          //   optional; relations also seed CONTEXT.md
      "indexes":   ["string"],          //   optional: index definitions
      "uniques":   ["string"] }         //   optional: unique-constraint definitions
  ],
  "enums": [                            // optional, default: [] — named domain sets
    { "name": "string", "members": ["string"], "description": "string" } ],
  "interfaces": [                       // optional, default: []
    { "method": "string", "path": "string",
      "kind": "string", "auth": "string", "notes": "string",
      "input": "string",                //   exact input/request shape (fields + types)
      "output": "string",               //   exact output/response shape
      "sideEffects": ["string"] } ],    //   writes / emails / jobs / external calls
  "services": [                         // optional, default: [] — external integrations
    { "name": "string", "purpose": "string", "provider": "string",
      "operations": [ { "name": "string", "input": "string", "output": "string" } ],
      "request": "string", "response": "string",
      "timeout": "string", "onFailure": "string" } ],
  "policies": [                         // optional, default: [] — rate limits, validations
    { "name": "string", "kind": "string",   // rate-limit | validation | security | other
      "rule": "string",                     // concrete, testable (thresholds, regex, window)
      "appliesTo": ["string"] } ],          // interface paths / field names it governs
  "designSystem": {                     // optional — architecture/DESIGN-SYSTEM.md (UI products only)
    "tokens": {                         //   token sets, each entry a `name: value` string
      "colors":          ["primary-500: #1d4ed8"],
      "typographyScale": ["text-sm: 0.875rem/1.25rem"],
      "spacing": ["2: 0.5rem"], "sizing": ["container: 1280px"],
      "radii": ["md: 0.375rem"], "shadows": ["sm: 0 1px 2px rgba(0,0,0,.05)"], "zIndex": ["modal: 1000"] },
    "theme":      { "modes": ["light", "dark"], "scheme": "CSS vars on :root/.dark", "default": "system" },
    "typography": { "families": ["sans: Inter"], "weights": ["400", "600"], "loading": "next/font" },
    "breakpoints": ["sm: 640px", "lg: 1024px"],
    "iconography": "lucide-react · 24px · stroke 2",
    "motion":     { "durations": ["fast: 150ms"], "easings": ["standard: cubic-bezier(.4,0,.2,1)"],
                    "reducedMotion": "honor prefers-reduced-motion" },
    "components": [                      //   each primitive: variants + the states it must render
      { "name": "Button", "source": "owned", "variants": ["primary", "ghost"],
        "states": ["default", "hover", "disabled", "loading"] } ],
    "a11y":  { "target": "WCAG 2.1 AA", "requirements": ["full keyboard nav", "visible focus ring"] },
    "brand": "string" },                //   brand identity / voice notes (redesign anchors to this)
  "features": [                         // REQUIRED — at least one entry
    { "name": "string",                 //   REQUIRED
      "kind": "feature",                //   "feature" | "project-setup" | "internationalization" | "documentation"
      "tier": 1,                        //   0 | 1 | 2 — default: derived from kind
      "summary":    "string",
      "interfaces": ["string"],         //   paths/operations from interfaces[].path
      "entities":   ["string"],         //   entity names from dataModel[].entity
      "writes":     ["string"] } ],     //   subset of entities this feature WRITES
  "glossary": [                         // optional -> CONTEXT.md Language section
    { "term": "string", "definition": "string", "avoid": ["string"] } ],
  "decisions": [                        // optional -> one terse ADR each
    { "title": "string", "context": "string", "decision": "string", "why": "string" } ],
  "tdd": false                          // optional, default: false (same as --tdd)
}
```

`tier` comes from `kind` when omitted: setup and internationalization 0, feature 1, documentation 2. Inside
a tier the order of the plan is kept.

## Checks of `--scratch`

Errors stop it:

- a feature that names an entity or operation not in `dataModel` or `interfaces`;
- an entity defined twice, or a foreign key to a table that is not in `dataModel`;
- an enum without members, or an `enumRef` to an enum that does not exist.

Warnings, to fix as well:

- a public operation whose feature writes an entity with a required foreign key to the users table;
- `writes` that names an entity missing from the feature's `entities`;
- an enum field without members;
- a design-system component without variants and states.

## Where it goes

`project`, `stack` → overview · `dependencies`, `services`, `policies`, `i18n` → `ARCHITECTURE.md` ·
`dataModel`, `enums` → `DATA-MODEL.md` · `interfaces` → `INTERFACES.md` · `designSystem` →
`DESIGN-SYSTEM.md` · `features` → one PRD each, and the build order · `envVars` → checklist in
`REBUILD.md` · `glossary` → `CONTEXT.md` · `decisions` → `docs/adr/`.
