# Review: can someone build from this?

`--check` proves the structure. This review judges the substance. For each unit marked `needsReview` in
`REVIEW.todo.json`, read its PRD, the architecture documents it uses and the ground truth (`source/`,
`data/`; without code, `CONTEXT.md` and the ADRs). Look for reasons why it could **not** be built.

## The nine checks

| Category | A blocker if |
| --- | --- |
| `stories` | A role or an ability is missing. Count anonymous visitors, admins and system actors such as jobs |
| `requirements` | One cannot be tested from outside, hides behind "etc.", or skips validation and errors |
| `acceptance` | Criteria are vague ("works correctly"), or no failure path says what is not written |
| `write-contract` | A required column or foreign key has no stated source, or an anonymous write needs an owner |
| `enum` | A value is not in the list in `DATA-MODEL.md`, or the list is incomplete |
| `consistency` | An operation or entity is missing from the architecture documents, or the two disagree on a type, an auth rule or a cardinality |
| `faithfulness` | A behaviour is invented, dropped or guessed. Compare constants, status codes and conditions with the source, not with the README |
| `i18n` | A declared locale is not covered. A string without a key is a major |
| `rebuild-test` | A fresh agent with only this PRD and the architecture documents would get a contract wrong. Name the main reason |

`blocker`: someone would build the wrong thing, or could not build it. `major`: a real gap. `minor`:
polish.

## Findings file

```json
{ "findings": [{
  "feature": "06-public-directory", "severity": "blocker", "category": "write-contract",
  "problem": "submitContactRequest requires doctorProfileId, which an anonymous caller cannot know",
  "fix": "resolve the slug to doctorProfileId on the server",
  "verdict": "confirmed", "verifierNote": "the form has no profile id field" }] }
```

`feature` is the unit's slug and is required. An empty list means that the flagged units pass.

`verdict` (`confirmed` or `refuted`) comes from a second look that tries to refute the blocker, by an
agent that did not write the finding when you have one. A refuted blocker no longer counts. A blocker is
resolved when a later round no longer finds it, not when you believe you fixed it. Repair from the
source: an invented fix trades one finding for another.
