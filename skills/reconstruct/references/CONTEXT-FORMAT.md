# `CONTEXT.md` and decision records

## `CONTEXT.md`: the glossary

```md
# {Name}
{One or two sentences.}

## Language
**Order**: A customer's request for products.
_Avoid_: purchase, transaction

## Relationships
- An **Order** produces one or more **Invoices**

## Example dialogue
> **Dev:** "Is the **Invoice** created with the **Order**?"
> **Expert:** "No, once a **Fulfillment** is confirmed."

## Flagged ambiguities
- "account" meant both **Customer** and **User**: they are two things.
```

Only terms of this product, one sentence each, saying what the thing is and not how it works. Pick one
word and list the others as `_Avoid_`. Add a term when it is settled, not at the end.

One file at the root is the normal case. If a `CONTEXT-MAP.md` exists, it lists several contexts: use the
one that the subject belongs to, and ask if it is not clear.

## `docs/adr/NNNN-slug.md`: decisions

A title and one to three sentences: context, decision, why. Take the next free number. Add options or
consequences only if a reader needs them.

Write one only when the decision is hard to reverse, **and** surprising without its context, **and** the
result of a real trade-off. Typical: the shape of the system, a database or auth provider, an ownership
boundary, a deliberate departure from the usual way, a constraint that the code does not show, an
option rejected for a reason that is not obvious.
