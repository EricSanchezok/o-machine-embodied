/**
 * Observation Ingest (`observation/ingest/packet_combat.ts`) — Combat, entity metadata,
 * cooldown, shield/totem status, death cause, sound, and explosion stimulus packet handlers.
 */

import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

import { isHostileMob, PROVOKABLE_NEUTRAL_MOBS } from "../../knowledge/entities.js";
import { getMinecraftRegistry } from "../../knowledge/registry.js";
import { classifySoundEvent } from "../../knowledge/sounds.js";
import { reconcileServerSneakDesync } from "../../shared/mineflayer_ext.js";
import { extractComponentPlainText } from "../decode/text.js";
import { readLoadout } from "../read/inventory.js";
import { hasActiveFuse, type EntityCombatMeta } from "../record/combat_telemetry.js";
import type { ObservationStore, SalientStimulus } from "../record/store.js";

export interface PacketHandlerCallbacks {
  onSelfUpdate?: () => void;
  onSalientStimulus?: (stimulus: SalientStimulus) => void;
}

export function handleEntityMetadataPacket(
  bot: Bot,
  store: ObservationStore,
  packet: Record<string, unknown>,
  callbacks: PacketHandlerCallbacks,
): void {
  if (typeof packet.entityId !== "number" || !Array.isArray(packet.metadata)) return;
  if (bot.entity && packet.entityId === bot.entity.id) {
    const keys = bot.registry.entitiesByName.player?.metadataKeys;
    const airKey = keys?.indexOf("air_supply") ?? -1;
    const poseKey = keys?.indexOf("pose") ?? -1;
    const flagsKey = keys?.indexOf("shared_flags") ?? 0;
    let sawSelfPostureOrFlags = false;
    for (const entry of packet.metadata) {
      if (entry.key === airKey && airKey >= 0) {
        store.previousAir =
          store.air?.positionCorrection === store.positionCorrection ? store.air : null;
        store.air = Number.isInteger(entry.value)
          ? {
              ticks: entry.value,
              observedAtMs: Date.now(),
              revision: store.revision + 1,
              positionCorrection: store.positionCorrection,
            }
          : null;
      }
      if (entry.key === poseKey || entry.key === flagsKey) sawSelfPostureOrFlags = true;
      if (entry.key === poseKey || entry.key === airKey || entry.key === flagsKey) {
        callbacks.onSelfUpdate?.();
      }
    }
    if (sawSelfPostureOrFlags) {
      queueMicrotask(() => {
        reconcileServerSneakDesync(bot);
      });
    }
    return;
  }

  ingestEntityCombatMetadata(
    bot,
    store,
    packet.entityId,
    packet.metadata as Array<{ key?: number; value?: unknown }>,
    callbacks,
  );
}

export function handleCooldownAndStatusPacket(
  bot: Bot,
  store: ObservationStore,
  kind: string,
  packet: Record<string, unknown>,
  callbacks: PacketHandlerCallbacks,
): void {
  if (kind === "set_cooldown") {
    const rawGroup =
      typeof packet.cooldownGroup === "string"
        ? packet.cooldownGroup
        : typeof packet.itemID === "number"
          ? ((getMinecraftRegistry(bot).items as Record<number, { name?: string }>)[packet.itemID]
              ?.name ?? "")
          : "";
    const ticks = Number(packet.cooldownTicks ?? 0);
    if (rawGroup) store.combat.setItemCooldown(rawGroup, ticks);
    return;
  }

  const captureLoadout = () => readLoadout(bot, store.inventory);
  if (kind === "entity_status" && bot.entity && packet.entityId === bot.entity.id) {
    const status = Number(packet.entityStatus);
    if (status === 3 && bot.health > 0) {
      store.combat.recordFatalLoadout(captureLoadout);
    } else if (status === 29) {
      store.combat.recordShieldSignal("status");
    } else if (status === 30) {
      store.eventLog.push("Shield broke or was disabled!");
      const stimulus = store.recordStimulus({
        kind: "sound",
        urgency: "alert",
        label: "shield broke",
        pos: bot.entity.position.clone(),
      });
      if (stimulus) callbacks.onSalientStimulus?.(stimulus);
    } else if (status === 35) {
      store.eventLog.push("Totem of Undying triggered!");
      const stimulus = store.recordStimulus({
        kind: "self_hurt",
        urgency: "alert",
        label: "totem of undying saved avatar",
        pos: bot.entity.position.clone(),
      });
      if (stimulus) callbacks.onSalientStimulus?.(stimulus);
    }
    return;
  }

  if (kind !== "death_combat_event" || !bot.entity) return;
  if (packet.playerId !== undefined && packet.playerId !== bot.entity.id) return;
  const cause = extractComponentPlainText(packet.message);
  if (bot.health > 0) {
    store.combat.recordFatalLoadout(captureLoadout);
    if (cause) store.combat.pendingDeathCause = cause;
  } else if (cause && store.lastDeath && !store.lastDeath.cause) {
    store.lastDeath.cause = cause;
  }
}

export function applyDamageEventPacket(
  bot: Bot,
  store: ObservationStore,
  packet: Record<string, unknown>,
  data: Record<string, unknown>,
  callbacks: PacketHandlerCallbacks,
): void {
  // Java 1.21.4 reserves 0 for no source and transmits entity ids plus one.
  const cause = Number(packet.sourceCauseId);
  const direct = Number(packet.sourceDirectId);
  const causeId = cause > 0 ? cause - 1 : null;
  const directId = direct > 0 ? direct - 1 : null;
  data.caused_by = causeId;
  data.direct_source = directId;
  data.cause_ref = causeId !== null ? store.entityRef(causeId) : null;
  data.direct_ref = directId !== null ? store.entityRef(directId) : null;

  ingestDamageEventAttribution(
    bot,
    store,
    Number(packet.entityId),
    causeId,
    directId,
    packet.sourcePosition as { x?: number; y?: number; z?: number } | undefined,
    callbacks,
  );
}

function ingestEntityCombatMetadata(
  bot: Bot,
  store: ObservationStore,
  entityId: number,
  entries: ReadonlyArray<{ key?: number; value?: unknown }>,
  callbacks: PacketHandlerCallbacks,
): void {
  const entity = bot.entities?.[entityId];
  const entityName = entity?.name;
  if (!entity || !entityName) return;
  const registry = getMinecraftRegistry(bot);
  const metadataKeys = (
    registry.entitiesByName as Record<string, { metadataKeys?: string[] } | undefined>
  )?.[entityName]?.metadataKeys;
  if (!Array.isArray(metadataKeys) || metadataKeys.length === 0) return;

  const nowMs = Date.now();
  const prev = store.combat.getEntityCombatMeta(entityId);
  const patch: Partial<EntityCombatMeta> = {};

  for (const entry of entries) {
    if (typeof entry.key !== "number" || entry.key < 0 || entry.key >= metadataKeys.length) {
      continue;
    }
    const field = metadataKeys[entry.key];
    const value = entry.value;
    if (field === "swell_dir" && typeof value === "number") {
      patch.creeperSwellDir = value;
    } else if (field === "is_ignited" && typeof value === "boolean") {
      patch.creeperIgnited = value;
    } else if (field === "is_powered" && typeof value === "boolean") {
      patch.creeperPowered = value;
    } else if (field === "living_entity_flags" && typeof value === "number") {
      const active = (value & 0x01) !== 0;
      patch.handActive = active;
      patch.handActiveSinceMs = active ? (prev?.handActiveSinceMs ?? nowMs) : null;
    } else if (field === "mob_flags" && typeof value === "number") {
      patch.mobAggressive = (value & 0x04) !== 0;
    } else if (field === "is_charging_crossbow" && typeof value === "boolean") {
      patch.pillagerCharging = value;
    } else if (field === "is_charging" && typeof value === "boolean") {
      patch.ghastCharging = value;
    } else if ((field === "creepy" || field === "stared_at") && typeof value === "boolean") {
      if (value) {
        patch.endermanAggro = true;
        store.combat.markProvokedNeutral(entityId, 35_000, nowMs);
      } else if (field === "creepy") {
        patch.endermanAggro = false;
      }
    } else if (field === "client_anger_level" && typeof value === "number") {
      patch.wardenAnger = value;
    } else if (field === "in_ground" && typeof value === "boolean") {
      patch.arrowInGround = value;
    }
  }

  if (!Object.keys(patch).length) return;
  const next = store.combat.updateEntityCombatMeta(entityId, patch, nowMs);
  if (
    !hasActiveFuse(prev) &&
    hasActiveFuse(next) &&
    bot.entity &&
    entity.position.distanceTo(bot.entity.position) <= 14
  ) {
    const stimulus = store.recordStimulus({
      kind: "creeper_fuse",
      urgency: "alert",
      label: "creeper igniting",
      pos: entity.position.clone(),
      entityId,
      entityRef: store.entityRef(entityId, entity.uuid),
    });
    if (stimulus) callbacks.onSalientStimulus?.(stimulus);
    callbacks.onSelfUpdate?.();
  }
}

function ingestDamageEventAttribution(
  bot: Bot,
  store: ObservationStore,
  victimId: number,
  causeId: number | null,
  directId: number | null,
  rawSourcePos: { x?: number; y?: number; z?: number } | undefined,
  callbacks: PacketHandlerCallbacks,
): void {
  if (!bot.entity) return;
  const nowMs = Date.now();
  const attackerId = causeId ?? directId;
  const attackerEntity = attackerId === null ? undefined : bot.entities?.[attackerId];
  const sourceRef = attackerId === null ? null : store.entityRef(attackerId, attackerEntity?.uuid);
  const attackerName = attackerEntity?.name ?? attackerEntity?.username ?? null;
  const sourcePos =
    rawSourcePos &&
    typeof rawSourcePos.x === "number" &&
    typeof rawSourcePos.y === "number" &&
    typeof rawSourcePos.z === "number"
      ? new Vec3(rawSourcePos.x, rawSourcePos.y, rawSourcePos.z)
      : (attackerEntity?.position?.clone() ?? null);

  if (victimId === bot.entity.id) {
    store.combat.recordSelfDamage({
      sourceRef,
      atMs: nowMs,
      causeEntityId: causeId,
      causeName: attackerName,
      directEntityId: directId,
      sourcePos,
    });
    if (attackerId !== null && attackerName && PROVOKABLE_NEUTRAL_MOBS.has(attackerName)) {
      store.combat.markProvokedNeutral(attackerId, 35_000, nowMs);
    }
    const stimulus = store.recordStimulus({
      kind: "self_hurt",
      urgency: "alert",
      label: attackerName ? `hit by ${attackerName}` : "took damage",
      pos: sourcePos ?? bot.entity.position.clone(),
      entityId: attackerId ?? undefined,
      entityRef: sourceRef,
    });
    if (stimulus) callbacks.onSalientStimulus?.(stimulus);
    callbacks.onSelfUpdate?.();
    return;
  }

  const victim = bot.entities?.[victimId];
  if (victim && attackerId === bot.entity.id) {
    const ref = store.entityRef(victim.id, victim.uuid);
    if (ref)
      store.combat.recordDamageDealt({
        targetId: victim.id,
        targetPosition: victim.position?.clone(),
        targetRef: ref,
        target: victim.username ?? victim.name ?? "unknown",
        atMs: nowMs,
        via: directId === null ? "unknown" : directId === bot.entity.id ? "direct" : "indirect",
      });
  }
  const victimUsername =
    victim?.username ??
    Object.values(bot.players ?? {}).find((p) => p.entity?.id === victimId)?.username ??
    null;
  if (victim && victimUsername && victimUsername !== bot.username) {
    const dist = victim.position.distanceTo(bot.entity.position);
    if (dist <= 28 && attackerId !== bot.entity.id) {
      // Mineflayer also emits entityHurt for this same packet. Keep its
      // original participants and one submission record for the entire hit.
      store.combat.recordCompanionAttack({
        playerUsername: victimUsername,
        sourcePos,
        victimRef: store.entityRef(victim.id, victim.uuid),
        attackerRef: sourceRef,
        attackerEntityId: attackerId,
        attackerName: attackerName,
        atMs: nowMs,
        playerPos: victim.position.clone(),
      });
      if (attackerId !== null && attackerName && PROVOKABLE_NEUTRAL_MOBS.has(attackerName)) {
        store.combat.markProvokedNeutral(attackerId, 35_000, nowMs);
      }
      const stimulus = store.recordStimulus({
        kind: "player_hurt",
        urgency: "alert",
        label: attackerName
          ? `${victimUsername} attacked by ${attackerName}`
          : `${victimUsername} took damage`,
        pos: victim.position.clone(),
        entityId: attackerId ?? victim.id,
        entityRef: attackerId === null ? store.entityRef(victim.id, victim.uuid) : sourceRef,
        speaker: victimUsername,
      });
      if (stimulus) {
        store.eventLog.push(stimulus.label);
        callbacks.onSalientStimulus?.(stimulus);
      }
    }
  }
}

function resolveSoundResourceName(bot: Bot, packet: Record<string, unknown>): string | null {
  if (typeof packet.soundName === "string" && packet.soundName) return packet.soundName;
  const holder = packet.sound as
    | {
        soundId?: unknown;
        data?: { soundName?: unknown; resource?: unknown };
        soundName?: unknown;
        resource?: unknown;
      }
    | number
    | undefined;
  if (holder && typeof holder === "object") {
    if (typeof holder.data?.soundName === "string" && holder.data.soundName) {
      return holder.data.soundName;
    }
    if (typeof holder.data?.resource === "string" && holder.data.resource) {
      return holder.data.resource;
    }
    if (typeof holder.soundName === "string" && holder.soundName) return holder.soundName;
    if (typeof holder.resource === "string" && holder.resource) return holder.resource;
  }
  const nested = packet.soundEvent as { soundName?: unknown; resource?: unknown } | undefined;
  if (typeof nested?.soundName === "string" && nested.soundName) return nested.soundName;
  if (typeof nested?.resource === "string" && nested.resource) return nested.resource;

  const registry = getMinecraftRegistry(bot) as {
    soundsArray?: Array<{ id?: number; name?: string } | undefined>;
    sounds?: Record<number, { name?: string } | undefined>;
  };
  // Java 1.21.4 ItemSoundHolder (`registryEntryHolder`) decodes 0-based `packet.sound.soundId`.
  if (
    holder &&
    typeof holder === "object" &&
    typeof holder.soundId === "number" &&
    holder.soundId >= 0
  ) {
    const zeroIdx = holder.soundId;
    const byArray = registry.soundsArray?.[zeroIdx]?.name;
    if (typeof byArray === "string" && byArray) return byArray;
    const byMap = registry.sounds?.[zeroIdx + 1]?.name ?? registry.sounds?.[zeroIdx]?.name;
    if (typeof byMap === "string" && byMap) return byMap;
  }
  const rawId =
    typeof packet.soundId === "number"
      ? packet.soundId
      : typeof holder === "number"
        ? holder
        : null;
  if (rawId !== null && rawId >= 0) {
    const lookup =
      registry.sounds?.[rawId] ??
      registry.soundsArray?.[rawId] ??
      (rawId > 0 ? registry.sounds?.[rawId - 1] : undefined);
    if (typeof lookup?.name === "string" && lookup.name) return lookup.name;
  }
  return null;
}

export function captureSalientPacketStimulus(
  bot: Bot,
  store: ObservationStore,
  kind: string,
  packet: Record<string, unknown>,
  onSalientStimulus?: (stimulus: SalientStimulus) => void,
): void {
  const selfPos = bot.entity?.position;
  if (!selfPos) return;

  if (kind === "sound_effect" || kind === "entity_sound_effect") {
    const soundName = resolveSoundResourceName(bot, packet);
    if (kind === "entity_sound_effect" && packet.entityId === bot.entity.id) {
      // A server can deliver a shield contact as a sound attached to this
      // avatar instead of a status event. Nearby sounds have no such identity.
      if (soundName === "item.shield.block" || soundName === "minecraft:item.shield.block")
        store.combat.recordShieldSignal("sound");
      return;
    }
    const classified = classifySoundEvent(soundName);
    if (classified.category === "ignore") return;

    let pos: Vec3 | null = null;
    let entityId: number | undefined;
    let entityRef: string | null | undefined;
    if (
      kind === "sound_effect" &&
      typeof packet.x === "number" &&
      typeof packet.y === "number" &&
      typeof packet.z === "number"
    ) {
      pos = new Vec3(packet.x / 8, packet.y / 8, packet.z / 8);
    } else if (kind === "entity_sound_effect" && typeof packet.entityId === "number") {
      entityId = packet.entityId;
      const entity = bot.entities?.[entityId];
      if (entity?.position) {
        pos = entity.position.clone();
        entityRef = store.entityRef(entityId, entity.uuid);
      }
    }
    if (pos) {
      const dist = pos.distanceTo(selfPos);
      if (dist > 28) return;
      if (dist < 0.85 && classified.category !== "alert") return;
    }
    const stimulus = store.recordStimulus({
      kind: "sound",
      urgency: classified.category,
      label: classified.label,
      pos,
      entityId,
      entityRef,
    });
    if (stimulus) onSalientStimulus?.(stimulus);
    return;
  }

  if (kind === "explosion") {
    const x = typeof packet.x === "number" ? packet.x : null;
    const y = typeof packet.y === "number" ? packet.y : null;
    const z = typeof packet.z === "number" ? packet.z : null;
    const pos = x !== null && y !== null && z !== null ? new Vec3(x, y, z) : null;
    if (pos && pos.distanceTo(selfPos) > 40) return;
    const stimulus = store.recordStimulus({
      kind: "explosion",
      urgency: "alert",
      label: "explosion",
      pos,
    });
    if (stimulus) onSalientStimulus?.(stimulus);
    return;
  }

  if (
    kind === "animation" &&
    typeof packet.entityId === "number" &&
    (packet.animation === 0 || packet.animation === 3) &&
    packet.entityId !== bot.entity.id
  ) {
    const entity = bot.entities?.[packet.entityId];
    if (entity?.type === "player" && entity.username && entity.position) {
      if (entity.position.distanceTo(selfPos) <= 14) {
        // Distinguish active melee combat swings from friendly waves.
        const swingingAtHostile = Object.values(bot.entities ?? {}).some(
          (other) =>
            Boolean(other) &&
            other !== entity &&
            other.isValid &&
            other.name &&
            isHostileMob(bot, other.name) &&
            other.position.distanceTo(entity.position) <= 4.8,
        );
        if (!swingingAtHostile) {
          const stimulus = store.recordStimulus({
            kind: "player_swing",
            urgency: "social",
            label: `${entity.username} waved`,
            pos: entity.position.clone(),
            entityId: entity.id,
            entityRef: store.entityRef(entity.id, entity.uuid),
            speaker: entity.username,
          });
          if (stimulus) onSalientStimulus?.(stimulus);
        }
      }
    }
    return;
  }

  if (kind === "spawn_entity" && typeof packet.entityId === "number") {
    const x = typeof packet.x === "number" ? packet.x : null;
    const y = typeof packet.y === "number" ? packet.y : null;
    const z = typeof packet.z === "number" ? packet.z : null;
    if (x === null || y === null || z === null) return;
    const pos = new Vec3(x, y, z);
    if (pos.distanceTo(selfPos) > 14) return;
    const entityTypeId = typeof packet.type === "number" ? packet.type : null;
    const entityDef =
      entityTypeId !== null
        ? (
            getMinecraftRegistry(bot).entities as Record<number, { name?: string } | undefined>
          )?.[entityTypeId]
        : undefined;
    const entityName = entityDef?.name;
    if (entityName && isHostileMob(bot, entityName)) {
      const stimulus = store.recordStimulus({
        kind: "hostile_appeared",
        urgency: "alert",
        label: `${entityName} appeared`,
        pos,
        entityId: packet.entityId,
        entityRef: store.entityRef(packet.entityId),
      });
      if (stimulus) onSalientStimulus?.(stimulus);
    }
  }
}
