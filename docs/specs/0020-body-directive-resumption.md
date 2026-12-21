# Body requests to resume an active directive

Artifact-Version: 1
Status: Implemented

## Intent

A settled physical tool can leave a valid assignment suspended while the Brain continues the turn. Let a Body signal a safe handoff when waiting for the rest of the turn would leave a time-sensitive intervention unattended.

## Contract

- An optional boolean `projection.request_directive_resume` in a pushed `om-body/0-beta` perception requests a fresh evaluation of that projection's existing assignment. Omission and false preserve the ordinary turn reservation. Older receivers can ignore the request. A sender cannot depend on acceptance.
- Only a fresh, actionable frame for the current control and directive can end a post-tool reservation. The Body must have a safe local handoff point and a current reason to respond. A request during an active physical call is discarded. A read-only snapshot is never a request.
- The receiver retains all safety, human ownership, cancellation and command admission checks. This hint cannot create, extend or replace a directive, pick an action, bypass a lock or revive revoked work. The next physical tool still takes exclusive control. No domain vocabulary crosses into the scheduler.

The Minecraft Body also recognizes a time-sensitive loss of contact under the [activity contract](0019-minecraft-shared-activity-and-evidence.md). Observe the same player leaving the shared walking range on an ongoing escort. Require recent evidence from the assignment and a still permitted follow option. Preserve the ordinary reservation for a stationary partner, a new identity, a lost observation, a stationary task, sleep or an unresolved physical interaction. A request never forces locomotion or implies permission to assist.

## Plan

Describe the optional field once in the [protocol](../../protocol/om-body-0-beta.md) and mirror it in the SDKs. In the Minecraft Body derive it from live, authorized responses and safe transfer of local control. Offer one continuing equipment choice during an active melee burst. Reopen selection on a new burst. Preserve other targets, withdrawal and changes of authority.

## Verification

Check both wire shapes, stale controls, danger with and without a usable response, a held tool, an open window and an ordinary quiet frame. Exercise continued attacks, restrictions, target replacement and hand loss.

## Evidence

[TypeScript](../../sdks/typescript/tests/contract.test.ts) and [Python](../../sdks/python/tests/test_sdk.py) exercise the optional field. [Follow handoff](../../bodies/minecraft/tests/follow_handoff.test.ts) exercises horizontal and vertical departures, authority, instance replacement and occupied hands. [Companion safety](../../bodies/minecraft/tests/companion_safety.test.ts) checks intervention, delegation and quiet or occupied states. [Assignment evidence](../../bodies/minecraft/tests/assignment_evidence.test.ts) and [combat primitives](../../bodies/minecraft/tests/orthogonal_combat_primitives.test.ts) cover late choices, interruptions, wear and hand loss. The [incident record](../postmortems/0006-minecraft-activity-and-progress.md) describes the original timing failure. The [decision](../decisions/0049-minecraft-contact-and-resumption.md) records the trade-offs.
