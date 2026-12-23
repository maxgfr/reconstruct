# The loop: when to go on, when to stop

One round: write or fix, `--check`, `--review`, judge, `--review --apply`, then `--verify`, judge,
`--verify --apply`, then `--check --semantic`. Run the rounds yourself without asking to continue.

**Stop** when `--check --semantic` exits 0, when `REVIEW.json` shows `staleRounds` of 2 or more, or
after five rounds. The engine does not enforce the last two.

`REVIEW.json` after `--review --apply`:

| Field | Meaning |
| --- | --- |
| `ok` | No blocker left that was not refuted |
| `residual`, `failures` | The blockers left: ids, and details |
| `noProgress`, `staleRounds` | Same blockers as last round, and for how many rounds |
| `changedSet` | Units whose PRD changed |

- An id is made of the unit, the category and the exact `problem` text. Keep the text of a finding
  that comes back, or the engine cannot see that you are stuck.
- Blockers of a unit you did not look at are carried over, so `ok` cannot hide them.
- Stop at zero blockers, not at zero findings. List the majors that you leave.

**When you are stuck**, look at the shared contract first: the fault is more often in `INTERFACES.md` or
`DATA-MODEL.md` than in the PRD. Editing either flags every unit again; that is intended.

**When you stop without a pass**, write each remaining blocker in `REBUILD.md` under
`## Known gaps / unresolved blockers` (unit, problem, what was tried), record it in the unknowns ledger,
and put it at the top of your report. A bug of the original that the rebuild must keep also goes there:
do not loop on it.

**The final gate** reads both ledgers again and resolves each citation, so an edited `ok: true` does not
pass. It fails on a missing ledger, a requirement never judged, a `gap`, a verdict or a review for text
that has changed since, and an open `blocker` unknown. A new `--review` does not repair an old
`VERIFY.json`, nor the reverse. `partial` verdicts do not fail it: they stay `open` in
`OBLIGATIONS.json`, so report them.
