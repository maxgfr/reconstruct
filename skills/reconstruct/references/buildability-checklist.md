# What a specification must contain to be buildable

A name is not a contract. For each of the ten, write the content, or say that the product has none.

1. **Data model.** Every entity and field: exact type (copied, not paraphrased), nullable, keys, target
   and `on delete` of each foreign key, default, unique constraints, indexes. → `DATA-MODEL.md`
2. **Enums and domain sets.** Every status, role, type or category with all its members, once.
   → `DATA-MODEL.md`, `## Enums & domain types`
3. **Operations.** Every route, procedure, command and job: input with its validation, output, auth
   rule, side effects, transactional or not. → `INTERFACES.md` and the PRD
4. **Writes that can succeed.** A source for every required column and foreign key. An anonymous caller
   cannot supply an owner: it writes to an entity without one, or the server resolves the key.
5. **Formats.** The length, pattern or checksum of slugs, phone numbers and registry codes. If the
   source checks nothing, say so.
6. **External services.** Provider, functions called with their exact parameters, request, response,
   timeout, and what happens on failure. → `ARCHITECTURE.md`, `## External services & integrations`
7. **Policies with numbers.** Rate limits: threshold, window, key, store. Security rules.
   → `ARCHITECTURE.md`, `## Cross-cutting policies`
8. **Texts.** Every key with its source string, in every locale. In code mode the real files are in
   `data/translations/`; record the namespaces and how the locale is chosen.
9. **UI components.** Props, the states to render (empty, loading, error, filled), validation, and the
   design-system parts used.
10. **Design system, if there is a UI.** Token values (colours per role and scale, type, spacing, radii,
    shadows, z-index, breakpoints), light and dark themes and where they are set, fonts and how they
    load, icons, motion with reduced motion, and the accessibility target. → `DESIGN-SYSTEM.md`

Before `--check`, read each PRD against the architecture documents: same names, types, constraints and
locales, and two units that share an entity agree on it.

## Filled example

An anonymous visitor sends a message to a listed professional. "The form validates input and sends an
email. Handles errors, rate limiting, etc." passes `--check` and cannot be built. This can:

```markdown
## Functional requirements
1. [confirmed] `message` is 20 to 2000 characters after trim; otherwise 400 naming the field.
2. [confirmed] The slug resolves to a published professional on the server. Unknown or unpublished: 404, the
   same answer, nothing written.
3. [confirmed] A valid request inserts one `contactRequests` row, `status` = `PENDING`, and returns 201 `{ id }`.
4. [confirmed] An email is queued after the commit. If the queue fails, the response is still 201.
5. [confirmed] 3 requests per 10 minutes per client IP, in memory. The 4th gets 429 with `Retry-After`.
6. [inferred] Two identical messages create two rows.

### Write contract
| Column | Type | Source |
| --- | --- | --- |
| `id` | uuid | DB default |
| `professionalId` | uuid, FK to `professionals.id` | resolved on the server from the slug, never client input |
| `message` | text | request body, rule 1 |
| `status` | `ContactRequestStatus` | literal `PENDING` |

## Acceptance criteria
- Given one IP that sent 3 requests in the last 10 minutes, when it sends a 4th, then 429 with
  `Retry-After` and no row is written.

## Edge cases & failure modes
| Case | Behaviour |
| --- | --- |
| Exactly 20 or 2000 characters | Accepted |
| Rate limiter not reachable | Request accepted and logged (the source fails open) |
```

Say what is **not** written in every failure case, and what happens when a dependency is down. "Same as
the original" means nothing to a reader who does not have it.
