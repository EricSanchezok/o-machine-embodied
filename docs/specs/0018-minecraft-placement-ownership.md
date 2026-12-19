# Minecraft placement ownership

Artifact-Version: 1
Status: Implemented

The owner approved this contract on 2026-12-19.

## Intent

Keep recipe execution and station placement separately observable and controllable. The agent chooses when and where to provision a workspace. This revises the temporary crafting-table provision of [0009](0009-minecraft-agent-native-surface-and-architecture-pipeline.md) only.

## Contract

- The Minecraft Body uses inventory recipes or an existing reachable workstation for crafting. Recursive intermediates, specific ingredients, batches, compression and automatic tool replenishment inherit this boundary.
- Crafting may produce a station item as an explicit recipe output. It never silently manufactures a missing workstation, places one, or removes an existing one.
- When a known recipe needs a missing table, report that prerequisite and available choices. Preserve evidence of any earlier work. Distinguish unavailable ingredients or recipes from a known station requirement.
- The agent can travel to an existing station, or explicitly use the existing place action at a chosen location before retrying. Keep existing action names and arguments. World names, coordinates, player preferences and site policy stay outside the Body.
- Free placement in the local menu requires explicit delegation of placement and a named material. A material request, incidental target or inventory entry alone gives no permission. A supplied target and protected cells still constrain placement. Direct place and authorized blueprint construction remain available.
- Using a workstation, including an anvil, must not install it. Auxiliary installation requires affirmative intent, including explicit campfire provisioning for hive work. Preserve emergency protection, existing movement supports, explicitly requested planting, construction and workstation replacement tasks.
- Passenger rotation must not require walking ticks or inject passenger positions. Report a requested power toggle as unconfirmed if the observed state did not change. Never retry an interrupted click implicitly. If a cancelled driver call cannot unwind, retire that connection before a new owner may act.

## Plan

Resolve recipes before requiring a station. Share the resolution path across Minecraft crafting callers and align tool guidance.

## Verification

Exercise inventory-only recipes, existing and missing stations, mixed batch outcomes, station items in inventory, recursive paths and compression. Verify absence of unsolicited world edits using transport or placement spies. Check the model-visible description. On direct and translated connections, turn and click while riding, observe the changed block state, dismount and issue another action. Stop an in-flight turn and verify the next action cannot release an old click.

## Evidence

- [Crafting and UI hand safety](../../bodies/minecraft/tests/fast_craft_chest_and_builder.test.ts) and [placement delegation](../../bodies/minecraft/tests/coordination_locomotion_pickup.test.ts) cover prerequisites, partial work, positive and negative delegation and protected targets.
- [Hive protection](../../bodies/minecraft/tests/life_agriculture_husbandry.test.ts) checks the default when a campfire is available but smoke is absent.
- [Passenger protocol](../../bodies/minecraft/tests/passenger_actions.test.ts) and [interruption](../../bodies/minecraft/tests/action_interruption.test.ts) exercise real driver events and stalled cancellation.
- Isolated Paper 1.21.4 checks used both direct clients and 26.1 via ViaVersion. They verified an actual powered state, a subsequent turn and dismount, inventory-only crafting, a missing station with zero placement, explicit installation and successful reuse.
