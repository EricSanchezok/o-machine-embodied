import { createRequire } from "node:module";
import { expect, it } from "vitest";

const version = createRequire(import.meta.url)("minecraft-data")("1.21.4");
// The observation design enumerates configuration and play separately.
// Transport packets never become world facts, even when they contain bytes.
const channels = {
  play: {
    session:
      "login respawn kick_disconnect transfer start_configuration server_data update_view_position update_view_distance simulation_distance spawn_position difficulty game_state_change update_time set_ticking_state step_tick",
    border:
      "initialize_world_border world_border_center world_border_lerp_size world_border_size world_border_warning_delay world_border_warning_reach",
    terrain:
      "chunk_batch_start chunk_batch_finished map_chunk unload_chunk chunk_biomes update_light block_change multi_block_change tile_entity_data block_break_animation block_action acknowledge_player_digging",
    self: "position player_rotation face_player abilities update_health experience held_item_slot camera set_cooldown",
    entities:
      "spawn_entity spawn_entity_experience_orb entity_destroy entity_metadata entity_update_attributes entity_equipment entity_effect remove_entity_effect entity_velocity rel_entity_move entity_move_look entity_look entity_head_rotation entity_teleport sync_entity_position attach_entity set_passengers move_minecart vehicle_move set_projectile_power",
    interactions:
      "animation entity_status hurt_animation damage_event enter_combat_event end_combat_event death_combat_event collect explosion",
    inventory:
      "open_window open_horse_window window_items set_slot set_player_inventory set_cursor_item craft_progress_bar close_window trade_list open_book open_sign_entity",
    catalog:
      "declare_recipes recipe_book_add recipe_book_remove recipe_book_settings craft_recipe_response tags advancements select_advancement_tab statistics declare_commands tab_complete chat_suggestions",
    players:
      "player_info player_remove playerlist_header teams player_chat profileless_chat system_chat hide_message",
    hud: "map action_bar boss_bar set_title_text set_title_subtitle set_title_time clear_titles scoreboard_objective scoreboard_display_objective scoreboard_score reset_score",
    effects: "world_event world_particles sound_effect entity_sound_effect stop_sound",
    extensions:
      "custom_payload nbt_query_response add_resource_pack remove_resource_pack server_links custom_report_details",
    transport:
      "keep_alive ping ping_response debug_sample bundle_delimiter cookie_request store_cookie",
  },
  configuration: {
    registry: "registry_data tags feature_flags select_known_packs",
    configuration:
      "custom_payload reset_chat transfer finish_configuration disconnect remove_resource_pack add_resource_pack custom_report_details server_links",
    transport: "keep_alive ping cookie_request store_cookie",
  },
};

for (const stage of ["play", "configuration"] as const) {
  it("accounts for every 769 " + stage + " clientbound message once", () => {
    const names = Object.values(channels[stage]).flatMap((group) => group.split(" "));
    const protocol = version.protocol[stage].toClient.types.packet[1][0].type[1].mappings;
    expect(names.sort()).toEqual(Object.values(protocol).sort());
    expect(new Set(names).size).toBe(stage === "play" ? 131 : 17);
  });
}
