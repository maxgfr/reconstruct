# Brainstorm: before the product is decided

For a user who has a problem but no product, or an app and no next step. If the product is decided, go to
the interview or the repo.

`--brainstorm --out <DIR>` writes `BRAINSTORM.md` and never overwrites an edited one. On a directory with
an `inventory.json` it starts from the recovered features and entities. Its callouts say what each section
needs; `--check` fails until they are resolved.

- Start from the problem and who has it, not from a solution.
- Give at least three concepts that differ in user, business model, depth, or what they build against
  what they buy. Two that share a data model and main screens are one concept.
- For each, name the one assumption that would sink it.
- Write the decision rule next to the scores, then choose one. Do not blend them.
- Say what comes from the user and what you assume. This skill does not research a market; `construct`
  does.
- On an existing product, say which features and entities each concept extends, changes or retires.

**Next.** New product: the choice becomes `project.summary` and each rejected concept a `decisions[]`
entry, then [scratch-playbook.md](./scratch-playbook.md). Existing tree: write new or changed PRDs in it
and run the loop.
