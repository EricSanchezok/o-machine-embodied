# Minecraft horizon, appearance and equipment

Artifact-Version: 1
Status: Approved

## Intent

Extend [visual attention](0016-minecraft-visual-attention.md) with distant terrain and voluntary self inspection. Preserve [physical evidence](0015-minecraft-effects-and-capabilities.md) when selecting equipment or interpreting a crafted item. Keep these capabilities within Minecraft.

## Contract

- Where a server offers compatible Distant Horizons data, negotiate that capability through the player's connection. Limit work by the server's allowance, visibility, cache and processing budgets. Use bounded private terrain caches scoped by server, binding, world and format. Refresh changed terrain and discard incompatible data. No external spectator, extra world generation or privileged map access.
- Merge approximate distant geometry with the avatar's local view. Keep local depth, interaction checks, collision and movement independent of the horizon. Missing, delayed, invalid or unsupported data cannot block the near view or physical control. Keep approximation, incomplete coverage and uncertain detail legible. Avoid idle redraw and redundant transmission.
- Allow the agent to inspect its own appearance voluntarily without moving, revealing hidden surroundings or substituting an external camera for its eyes. Distinguish actual skin and gear observations from approximations and unknown appearance.
- Honor equipment destinations and give the agent a way to take gear off into free storage. Validate the origin, destination, cursor and observed effects. Never silently clear another slot, drop a displaced item or infer success from unrelated changes.
- For `equip`, `slot` names the destination and optional `source_slot` selects a carried slot (9–45). Preserve a numeric `slot` alone as a main-hand selection. Reject contradictory or missing sources. A supplied item or display name constrains an exact source. Keep a matching equipped item in place for a name-only request. If different carried variants match and a change is needed, expose the choice of source instead of ranking gear for the caller. Bind both the selection and the affected destination before waiting for control. Check the actual worn or held item, including its variant, before confirming a change. Report the source and available durability without copying private components.
- Preserve item identity across recipes, client display and Body observations. Where the pack owns an ambiguous result, derive distinct labels and visual variants from recipe data while preserving ingredients, mechanics and compatible fallbacks. Keep protocol-specific details out of shared host tools. Do not change O-Machine core.

## Plan

Implement the protocol, caching and rendering in the Minecraft Body. Reuse the existing observation and inventory surfaces. Validate recipe outputs against installed plugins and update affected pack artifacts together.

## Verification

Test protocol handling, cache lifetime, transitions, visual depth, resource bounds, skin availability, equipment outcomes, recipe identity and existing near perception. Compare cold, warm, turning, moving, teleport and idle costs with the horizon disabled and enabled. Verify affected releases and the live service separately. Preserve blind observations and their original images.

## Evidence

- [Protocol, bounds and cache isolation](../../bodies/minecraft/tests/horizon.test.ts) exercise synthetic complete and flushed XZ, truncation, fragmentation, direction, fallback and server revalidation.
- [Browser verification](../../bodies/minecraft/tests/vision_browser.test.ts) checks local occlusion, front and back skin pixels, unavailable skin, equipment and idle behavior on both protocol families.
- [Inventory regressions](../../bodies/minecraft/tests/equipment.test.ts) cover all four armor destinations, cursor and storage safety and mismatched replacement items.
- [Selection tests](../../bodies/minecraft/tests/equipment_selection.test.ts) cover exact stacks, ambiguous variants, queued changes, repeated requests and split server updates. The [equipment incident](../postmortems/0011-minecraft-equipment-selection.md) describes the live failure.
- [Release v2.8.0](https://github.com/EricSanchezok/o-machine-embodied/releases/tag/smp-v2.8.0) packages the [recipe changes](../decisions/0040-minecraft-culinary-presentation.md). The isolated Paper test returned the recipe name and model identifier for a new dish and preserved an ordinary recipe.
- In a constrained Linux Chromium replay of server terrain with a fixed local scene, cold, turning, walking, fast travel, teleport, return, steady, glance and detail exposures completed. A stationary warm view requested no further sections during eight exposures and a four-second idle interval. The [operator guide](../../bodies/minecraft/README.md#checking-visual-delivery) explains visibility limits.
