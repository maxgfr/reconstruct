# From an idea to specs

There is no code to read, so the user is the source. The interview gives a `plan.json`; the engine
renders the same tree as for a repo, and you finish it.

## Interview

- Ask one question at a time and wait. Recommend an answer with its reason: people correct a proposal
  faster than they fill a blank.
- Do not ask what an earlier answer or a normal default settles. Decide it, and say so.
- Use concrete cases for the edges: "A customer changes their email, then an old order ships. Which one is
  on the invoice?"
- When a feature reveals a missing entity, go back and correct the plan.
- If the user cannot answer now, decide what you can, mark it as your assumption, and list those
  decisions in the report. Put the rest in the unknowns ledger.

Order: product (who, what, why) → stack → entities, fields, enums → operations with input, output, auth
and effects → services, policies, texts, design system if there is a UI → features → glossary and
decisions ([CONTEXT-FORMAT.md](./CONTEXT-FORMAT.md)). The contracts to fill are in
[buildability-checklist.md](./buildability-checklist.md).

`light` keeps to the product as described. `complex` also asks about alternatives, proposes extras marked
`[post-MVP]`, and records more decisions; suggest `--tdd` there.

## Render and finish

1. Write `plan.json`: [scratch-plan-schema.md](./scratch-plan-schema.md).
2. `node scripts/analyze.mjs --scratch --plan plan.json --out <OUT> --level <light|complex> [--tdd]`.
   Errors stop it. Fix the warnings too: an anonymous write to an entity owned by a user cannot work.
3. The shared tables are filled from the plan; the feature PRDs are not. Write those as for a repo, with
   the interview, `CONTEXT.md` and the ADRs as the evidence (`authority: plan`). `CONTEXT.md` and
   `docs/adr/` are never overwritten. Fidelity is always `describe`.
4. Run the same loop: [convergence-loop.md](./convergence-loop.md).
