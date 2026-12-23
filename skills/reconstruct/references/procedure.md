# Large repos, monorepos, and trees that already exist

## Spend context well

- The analyzer is fast; your context is the cost. Orient from `SUMMARY.md` and slice the inventory:

  ```bash
  jq '.stack, .unknowns, .warnings' <OUT>/inventory.json
  jq '.features[] | {slug, files: (.files|length)}' <OUT>/inventory.json
  jq '.features[] | select(.slug=="05-billing")' <OUT>/inventory.json
  jq '.hints | map_values(length)' <OUT>/inventory.json
  ```

- `--include '<glob>'` and `--exclude '<glob>'` scope a run; give each scope its own `--out`.
- `--granularity coarse` (default) folds single files without a route into Core.
- Fidelity decides how much code lands in `<OUT>`; `--fidelity` overrides the default:

  | Fidelity | Result | Default for |
  | --- | --- | --- |
  | `mirror` | Real files in `source/` | preserve and light |
  | `embed` | Code inside the PRDs, so every reader pays for it. Lower `--max-embed-bytes` if they grow too long | preserve and complex, redesign and light |
  | `describe` | Text only | redesign and complex, and every plan without a repo |

  Translations, schemas and config are copied to `data/` in every case: never translate or derive them
  again.
- Say in the report which part `--include` or `--exclude` left out.

## Monorepo (`inventory.workspaces` is not empty)

Read [stack-guides/monorepo.md](./stack-guides/monorepo.md) and the guide of each workspace's own
stack. Check the `dependsOn` graph, which comes from the manifests, and add what they cannot show: base
URLs of a sibling app, shared queues and topics, env vars used by two workspaces, generated clients,
a shared database. Keep one `INTERFACES.md` and one `DATA-MODEL.md`, with a workspace column.

A dependency cycle turns the build order into path order: break it, or write the bootstrap order in
`REBUILD.md`. If the layout looks like a monorepo but no workspace was found, scope one run per
directory yourself and record it in `ARCHITECTURE.md`.

## Regroup the units

Units come from paths. **Split** one when two groups of users share it, when its routes share no entity,
when its halves could ship alone, or above about seven stories or three entities. **Merge** glue and
one-story units into a neighbour; configuration goes to project setup.

Give a split or renamed unit its own `features/<slug>/PRD.md` with the same headings. Leave
`inventory.json` alone: the gates read the PRDs on disk. Update the lists in `REBUILD.md` and
`00-overview/PRD.md`.

## Continue an existing tree

`--check --out <OUT>` never rewrites documents. Then:

| State | Next |
| --- | --- |
| Callouts or empty sections left | Finish writing |
| Clean, no `REVIEW.json`, or `ok: false` in it | `--review`: it flags only what changed |
| Review ok, no `VERIFY.json` | `--verify` |
| Both ledgers present | `--check --semantic` |

## The source has moved on

There is no refresh in place.

1. `--check --repo <REPO> --out <OUT>` lists stale evidence.
2. Scaffold the current source into `<OUT>.new`, with the same mode, level and fidelity.
3. Compare the two trees (`diff -ru` on `architecture/`, `data/` and `source/`, plus both
   `SUMMARY.md`) and the source commits if there is a Git history. New routes, removed units and schema
   changes matter most.
4. Carry each difference into the finished documents by hand. Only then replace `inventory.json`,
   `source/` and `data/` with the new ones: new citations need them, and they silence the stale-evidence
   warnings.
5. Run the loop again: the ledgers flag what changed. An edit in `architecture/` flags every unit.
6. Note the source commit and what changed in `REBUILD.md`, then delete the `<OUT>.new` that you made.

## Rewrite a bundle

`--specs --features --merge --out <OUT>`, without `--repo`, only rebuilds `SPECS.md` (everything except
source code), `FEATURES.md` and `RECONSTRUCTION.md` (everything, the largest).

## Hand it over

`REBUILD.md` holds the order: overview, architecture, then one PRD per session, with `data/` and
`source/` as ground truth. In `complex` level, `[keep-behavior]` items can be applied; a
`[behavior-change]` item needs the user's yes. A `REDACTED` value marks a secret that the person who
rebuilds must supply through the environment, not a string to copy.
