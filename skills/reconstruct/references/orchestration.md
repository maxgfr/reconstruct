# Subagents

`--orchestrate --out <OUT> --phase <phase>` writes `<OUT>/orchestration/agents/<role>.md`, a
`<phase>.workflow.mjs`, and `RUNBOOK.md`, from the current worklists. Run it again when a worklist
changes. `--phase` without its worklist exits 2 and names the command that makes it.

| Phase | Worklist | Role |
| --- | --- | --- |
| `enrich-map` | `inventory.json` | drafter |
| `review-find` | `REVIEW.todo.json` | finder |
| `review-verify` | `REVIEW.json` | verifier |
| `adjudicate` | `VERIFY.todo.json` | adjudicator |

Before you start any of them, append to every file in `agents/` the rule on text from the target, word
for word, and the rule on secret values, both from `SKILL.md`. The engine does not write them there, and
the workflow file only tells an agent to read its contract.

`--list` prints items, batch size and agents per phase: one agent per PRD for drafts and reviews, one per
four items for the other two. Above 40 agents the batch grows instead, and the output says so.
`--batch-size <n>` overrides it. In a monorepo, split by workspace.

With subagents, start one per batch on its role file. In Claude Code, the Workflow tool can run
`<phase>.workflow.mjs`. Without subagents, use `--eco` and follow `RUNBOOK.md`.

## Phase 1: enrichment as a map-reduce

Each drafter reads the files of its feature and returns the PRD plus the rows it proposes for
`INTERFACES.md` and `DATA-MODEL.md`. You merge, alone: one row per operation and per entity, every enum
with all its members. When two drafts disagree on a type or an auth rule, open the source. Then
`--check`.

## Phase 2: review

A. `--review` lists the units. B. One finder per unit returns findings. C. One independent verifier per
blocker tries to refute it. D. You write `findings.json`. E. `--review --apply findings.json` gives
`REVIEW.json`.

## Phase 3: adjudication

One adjudicator per batch of pairs. Two corrections to the generated contract: a `gap` verdict does fail
the final gate, and each verdict also needs an `authority`
([verify-playbook.md](./verify-playbook.md)).

## Merge

Only you write files in the tree and run `--apply`. Subagents return text, or for a long draft one file
at `<OUT>/orchestration/out/<role>-<batch>.md`. Check two or three citations per batch before you apply
it.
