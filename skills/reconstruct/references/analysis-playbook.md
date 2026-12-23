# Reading an unknown codebase

Works for any stack. A guide from [stack-guides/INDEX.md](./stack-guides/INDEX.md) gives shortcuts;
several can apply at once. `inventory.stack.libraries` only knows npm: for other ecosystems read
`inventory.dependencies`. No framework at all often means a library, a CLI or an engine, with its own
guide: [stack-guides/library-cli-sdk.md](./stack-guides/library-cli-sdk.md). Correct a wrong label in
`00-overview/PRD.md` and `ARCHITECTURE.md`, and go on. Start from `inventory.hints.entryPoints`.

## §Interface surface

One row per operation in `INTERFACES.md`. Start from `routes`, `hints.routeCandidates`,
`hints.apiCandidates`, `hints.realtimeCandidates` and `hints.authCandidates`, then open each file. Only
some frameworks have their routes resolved ([adapters.md](./adapters.md)). Zero resolved routes is
normal for the others.

| Style | Where the truth is |
| --- | --- |
| File-based routing | The path is the route; drop route groups; add middleware and layouts |
| Route tables, decorators | Where the route is registered, plus every prefix of the routers it is mounted on |
| tRPC, gRPC, GraphQL | Each procedure, `rpc` or field, not the single HTTP endpoint behind them |
| Sockets, events | Channels, event names and message shapes; they are in no route table |
| CLI | Every command, argument, default, exit code |
| Jobs, queues, webhooks | Trigger, handler, retry |

For each: input as the validation really checks it, output of every branch with its status code, auth
rule, what it writes and sends, and in which transaction.

## §Data model

From `hints.schemaCandidates`; copies are in `data/schema/`. Read models, migrations and raw SQL: the
last migration wins over an old schema file. Copy the types. Add relations, indexes, defaults, check
constraints and seed data. A value set enforced only in code is an enum too.

## §Contracts & buildability

Read the handlers, limiters, validators and service clients for the numbers and the signatures. The list
of ten: [buildability-checklist.md](./buildability-checklist.md).

## §Cross-cutting concerns

Session strategy, roles and guards; locale loading; `inventory.envVars` (names only, required or not);
caches and queues; logging and health checks; external services.

## Architecture document

- **preserve:** the layers and their boundaries, the directory layout, the conventions (naming, barrel
  files), the way data is stored. The rebuild must land in the same shape.
- **redesign:** same behaviour, and the interfaces and entities unchanged unless the user agrees. For
  each decision: current, proposed, why, and where each existing unit goes. End with the target tree.
- **complex:** tag each suggestion `[keep-behavior]` or `[behavior-change]`. The second kind stays
  optional.
