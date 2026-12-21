# Let the Body signal a safe opportunity to resume an assignment

## Status

Superseded by [0049](0049-minecraft-contact-and-resumption.md)
Class: architecture

## Context and Problem Statement

A Brain turn can include several physical calls and a long interval reading their results. Reserving the body during that interval can prevent an urgent response. Releasing it after every call can interrupt a multi-step interaction or spend a resource that the next step needs. Only the Body can observe whether its local state admits a safe transfer.

## Decision Drivers

Keep one owner of the actuators, respect a stop and the current delegation, and allow a response to expire. A receiver must remain safe with an older sender. The extension must work without a list of game-specific hazards.

## Considered Options

- Shorten the reservation for every Body.
- Teach the shared scheduler which observations are urgent for each environment.
- Allow a Body to request evaluation of its current assignment from a fresh actionable observation.

## Decision Outcome

Use the optional projection field in the [Body protocol](../../protocol/om-body-0-beta.md). The sender determines when physical work has settled and which authorized responses remain feasible. The receiver checks the session, its physical leases, the age and ordering of the observation, and the authority of the directive. It can release only the interval between physical calls. The ordinary selector and executor still choose and validate an action. A fresh physical call can take control again.

In Minecraft, only an urgent protective or survival choice that survives the normal menu checks can request this transition. An open window or item in use keeps the interaction reserved. A continuing melee burst has one equipment choice for the same target instance. Other tactics and a different target stay available. A new burst has a fresh choice.

## Pros and Cons of the Options

- A shorter timer is simple but can disturb normal work and still reacts late to a sudden hazard.
- A scheduler with domain knowledge duplicates local authority checks and requires an update for every new Body.
- An explicit request preserves existing behavior by default and avoids a second action path. An unsupported receiver or uncertain clock may delay a response. Neither delivery nor an effective intervention is guaranteed.

## Links

- [Resumption contract](../specs/0020-body-directive-resumption.md)
- [Minecraft activity and effects](0043-minecraft-activity-and-effects.md)
- [Observed failures](../postmortems/0006-minecraft-activity-and-progress.md)
