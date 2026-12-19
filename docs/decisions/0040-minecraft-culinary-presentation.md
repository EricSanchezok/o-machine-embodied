# Keep culinary identity in the recipe and render it with optional client assets

## Status

Accepted
Class: feature

## Context and Problem Statement

Distinct dishes share base items. The player, the Body and the server need to agree on a dish name even when a client lacks the optional assets.

## Decision Drivers

Preserve food mechanics, recipe provenance, owner customizations and support for ordinary clients. Keep release data reproducible.

## Considered Options

1. Infer names from base materials or past actions in the Body.
2. Replace the food and drink systems with custom items.
3. Use structured result names and model keys, with a generated resource pack.

## Decision Outcome

Use option 3. The kitchen assigns names at assembly. The journal identifies eligible outputs by cooking metadata, material and title before applying a model. BreweryX owns its quality labels, colors and model numbers. Clients receive the same tableware through full and incremental installs.

## Pros and Cons of the Options

- Inference is local but cannot distinguish two identical base items reliably.
- Replacement permits richer mechanics at the cost of migrating recipes and player inventories.
- Model keys preserve normal item behavior and allow a vanilla fallback. Packs overriding the same item definitions need coordination. Existing items with different metadata can occupy separate stacks.

## Links

- [Horizon and appearance contract](../specs/0017-minecraft-horizon-and-appearance.md)
- [Release ownership](0035-single-track-public-companion-smp-release-and-client-pack.md)
- [Pinned plugin versions and hashes](../../bodies/minecraft/docker/companion-smp/addons.manifest.json)
- [Minecraft 1.21.4 item model formats](https://www.minecraft.net/en-us/article/minecraft-java-edition-1-21-4)
- [BreweryX recipe model handling](https://github.com/BreweryTeam/BreweryX/blob/master/src/main/java/com/dre/brewery/recipe/BRecipe.java)
