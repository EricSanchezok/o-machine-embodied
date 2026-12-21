# One equipment request kept changing the selected item

Artifact-Version: 1

## Executive summary

An agent could see the condition of several items but could not select a particular one for its other hand. Repeating a request swapped a good item for a worn one and back. Existing tests checked a single destination or a selected main-hand slot. They missed the combination of a named destination, several distinct copies and a delayed inventory update.

## Summary

The choice of a stack and its destination now travel together. An item name describes the desired equipment. The caller can choose a particular copy by its source slot. The Body checks both slots and the cursor before reporting the result, including when clearing equipment.

## Timeline

- After handing food to a companion, the agent tried to replace a partly worn item with an unused copy. It observed the item at 82 percent, then 18 percent, then 82 percent again.
- On an isolated Paper server, the same two name-only requests each caused three clicks. The server confirmed both changes, including through a protocol translator.
- During verification a split update briefly left the displaced item on the cursor. The destination was already correct. The next update returned the item to storage.
- Repeating the name-only request now sends no clicks. The caller can select either the unused or the more worn copy. Clearing both hands and removing armor on a full hotbar preserved every stack.

## Root cause

The original equipment argument selected either the source or the destination. A name search chose the first carried item, excluding the one already worn. After each exchange the displaced item became the first candidate. Successful completion of a driver call also passed for evidence of a change. A driver can predict a click locally, receive several updates, or see the server reject it. An early packet alone cannot establish the final state.

## Guardrails

- [Equipment selection](../../bodies/minecraft/tests/equipment_selection.test.ts) covers ambiguous variants, repeated requests, a queued substitution, an early cursor update, a missing return, full hotbars and stale observations.
- [Removal](../../bodies/minecraft/tests/equipment.test.ts) checks all armor destinations and verifies the item returned to storage.
- [Interaction](../../bodies/minecraft/tests/generic_interaction_and_feedback.test.ts) keeps the full-inventory and empty-hand cases on the same path used for direct equipment changes.
- [Equipment contract](../specs/0017-minecraft-horizon-and-appearance.md) keeps the choice of item with the caller.
