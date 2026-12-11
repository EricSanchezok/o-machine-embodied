/**
 * Public barrel for `@omachine/body-minecraft` organized by its 5 strict unidirectional layers:
 *   L0 protocol -> L1 perception -> L2 motor -> L3 control -> L4 runtime
 */

// L0: Wire protocol decoding, Brigadier commands, 1.21.4 inventory sync, and AuthMe/profiles
export * from "./protocol/auth.js";
export * from "./protocol/commands.js";
export * from "./protocol/inventory_sync.js";
export * from "./protocol/text.js";

// L1: Game catalog, spatial memory, single-source world sensors, and read-only world snapshot
export * from "./perception/catalog.js";
export * from "./perception/memory.js";
export * from "./perception/sensors.js";
export * from "./perception/snapshot.js";

// L2: Physical execution primitives (navigation, blocks, items, interaction, combat, blueprints)
export * from "./motor/actions.js";
export * from "./motor/blocks.js";
export * from "./motor/blueprint.js";
export * from "./motor/combat.js";
export * from "./motor/interaction.js";
export * from "./motor/items.js";
export * from "./motor/navigation.js";

// L3: System-0 reflexes, System-1 options & scheduler, System-2 query & domain tools
export * from "./control/options.js";
export * from "./control/query.js";
export * from "./control/reflex.js";
export * from "./control/tactics.js";
export * from "./control/tools.js";

// L4: Runtime shell, chat/system bridge, om-body handshake, 3D viewer, and headless vision
export * from "./runtime/adapter.js";
export * from "./runtime/chat_bridge.js";
export * from "./runtime/handshake.js";
export * from "./runtime/viewer.js";
export * from "./runtime/vision.js";
