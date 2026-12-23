# `--verify`: does each requirement come from the source?

A PRD can be complete and buildable and still describe software that never existed. `--verify` pairs
each requirement with captured evidence; you open the evidence and judge.

## What is judged

Only **list items** under `## Functional requirements` and `## Acceptance criteria`, in every PRD on
disk. Paragraphs and tables there are not read (`--check` warns, `RC032`). Pairs are matched by shared
words, so a pair can point at the wrong place: find the right evidence and cite it yourself.

The worklist holds 60 pairs unless `--max-verify <n>` says more, but the final gate counts every
requirement. Look at `coverage` in `VERIFY.todo.json`, and raise the number until nothing is left out.

## The verdict file

A list, or `{ "verdicts": [...] }`, or an edited copy of `VERIFY.todo.json`. Missing fields are filled in
from the worklist by `claimId`:

```json
[{ "claimId": "C17", "verdict": "partial", "confidence": "inferred", "authority": "source",
   "evidenceRef": "ev_67666b2dbcc69a9a", "note": "email is validated; the 30-day expiry is not in the code" }]
```

| Field | Values |
| --- | --- |
| `verdict` | `supported`; `partial` (says more than the evidence); `unsupported` (nothing backs it); `refuted` (contradicted). The last two fail the gate |
| `confidence` | `confirmed` (read and decisive); `inferred` (indirect, a convention); `gap` (thin; fails the gate) |
| `authority` | `source`, `test`, `config`, `manifest`, `doc` (can be out of date), `plan` (interview, `CONTEXT.md`, ADR), `analyzer` (rea), `agent` (your reasoning; `supported` becomes `partial`) |
| `evidenceRef` | `ev_…`, `path:line`, `path:12-30`, `route POST /x`, `entity users`, `rea:ev_…` |

- `supported` and `partial` need a citation that exists in `inventory.json`; an invented one is rejected.
  It exists does not mean it proves: read the line.
- When unsure, take the harsher verdict. Then fix the requirement, not the verdict.
- For a `gap`, find better evidence, or mark it `partial` and record an unknown.
- Without source code (greenfield), the interview, `CONTEXT.md` and the ADRs are the evidence. A
  requirement that comes from no decision is `unsupported`.

## Edits make verdicts void

Each pair has a `fingerprint` of the whole requirement and its evidence. After an edit, the final gate
rejects the old verdict, and `--apply` refuses a worklist older than the text. Run `--verify` again and
judge the pairs again. Do not write a fingerprint yourself, and do not delete rows.

`--apply` also writes `OBLIGATIONS.json`: [evidence-model.md](./evidence-model.md).
