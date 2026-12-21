/** Bind one recipient and stack before moving. Only an explicit gift may approach. */
import type { Bot } from "mineflayer";
import pathfinderPkg from "mineflayer-pathfinder";
import { DELIVERY_APPROACH_M, readDeliveryStands, readDeliveryToss } from "../../../observation/read/delivery_geometry.js";
import type { ObservationStore } from "../../../observation/record/store.js";
import { smoothLookAngles, waitOnePhysicsTick } from "../../kinematics.js";
import type { AtomicActionOutcome } from "../../space_types.js";
import { navigateToGoal } from "../primitives/navigation.js";
import { observeDelivery } from "./delivery.js";
import { checkInventoryOpActive, countDroppableItem, resolveDrop, tossSelectedStacks } from "./slot_drop.js";

const { goals } = pathfinderPkg;

interface GiveOptions {
  player?: string;
  target?: string;
  slot?: number;
  count?: number;
  store?: ObservationStore;
  isCancelled: () => boolean;
  onCue?: (text: string) => void;
  onGiftTossed?: () => void;
  approach?: boolean;
  canSubmit?: () => boolean;
  onSubmitted?: () => void;
  markProgress?: () => void;
}

function resolveGift(bot: Bot, options: GiveOptions) {
  const username = options.player?.trim();
  if (!username) return { ok: false as const, summary: "give requires a visible 'player'." };
  checkInventoryOpActive(options.isCancelled);
  const recipient = bot.players[username]?.entity;
  if (!recipient) {
    return { ok: false as const, summary: `Player '${username}' is not visible nearby.` };
  }
  const drop = resolveDrop(bot, "give", options);
  if (!drop.ok) return drop;

  const sender = bot.entity;
  const world = options.store?.world;
  const stale = () =>
    bot.entity !== sender ||
    options.store?.world !== world ||
    bot.players[username]?.entity !== recipient;
  return { ...drop, username, sender, recipient, stale };
}

type Gift = Extract<ReturnType<typeof resolveGift>, { ok: true }>;

function deliveryChangedOutcome(username: string, options: GiveOptions): AtomicActionOutcome {
  return {
    ok: false,
    effect: "not_submitted",
    disposition: options.approach === false ? "benign" : "blocked",
    summary: `The recipient, supply or landing changed. Nothing tossed to ${username}.`,
  };
}

/** Explicit gifts and immediate food aid use one throw and pickup receipt. */
export async function giveItemToPlayer(bot: Bot, options: GiveOptions): Promise<AtomicActionOutcome> {
  const gift = resolveGift(bot, options);
  if (!gift.ok) return gift;
  const { sender, recipient, username, stale } = gift;
  const aimFromHere = () => sender.position.distanceTo(recipient.position) <= DELIVERY_APPROACH_M
    ? readDeliveryToss(bot, recipient)
    : undefined;
  const aim = aimFromHere();
  if (aim) return throwGift(bot, options, gift, aim);
  if (options.approach === false) return deliveryChangedOutcome(username, options);

  const stands = readDeliveryStands(bot, recipient);
  const blocked: AtomicActionOutcome = {
    ok: false,
    summary: `No clear landing within reach of ${username}. Leave about two blocks of space on firm, open ground. Nothing tossed.`,
  };
  if (!stands.length) return blocked;
  const start = sender.position.clone();
  const destinations = stands.map(({ x, y, z }) => new goals.GoalBlock(x, y, z));
  await navigateToGoal(bot, new goals.GoalCompositeAny(destinations), {
    timeoutMs: 8_000,
    isCancelled: () => options.isCancelled() || stale(),
  });
  if (options.isCancelled() || stale()) return deliveryChangedOutcome(username, options);

  // Another action may be moving before a late pickup. Measure at arrival.
  const moved = start.distanceTo(sender.position);
  const gap = sender.position.distanceTo(recipient.position);
  const arrivalAim = aimFromHere();
  const result = arrivalAim ? await throwGift(bot, options, gift, arrivalAim) : blocked;
  return {
    ...result,
    summary: `${result.summary} Moved ${moved.toFixed(2)}m from the start, ending ${gap.toFixed(2)}m from ${username} before the throw check.`,
    data: {
      ...result.data,
      moved_m: Number(moved.toFixed(2)),
      recipient_distance_m: Number(gap.toFixed(2)),
    },
  };
}

async function throwGift(
  bot: Bot,
  options: GiveOptions,
  gift: Gift,
  aim: NonNullable<ReturnType<typeof readDeliveryToss>>,
): Promise<AtomicActionOutcome> {
  const { sender, recipient, username, stale, matches, requestedCount } = gift;
  const { itemName, displayName, slot } = gift;
  checkInventoryOpActive(options.isCancelled);
  await smoothLookAngles(bot, aim.yaw, aim.pitch, {
    speed: "purposeful",
    isCancelled: options.isCancelled,
  });
  await waitOnePhysicsTick(bot);
  if (options.isCancelled() || !bot.entity) return { ok: false, summary: "give cancelled." };

  const receipt = observeDelivery(bot, recipient, matches, requestedCount);
  let tossedDelta: number, slotRemaining: number;
  let received: number, returned: number, collectedByOthers: number;
  const deliveryChanged = new Error("Handoff changed during a throw. Inspect inventory and recipient.");
  let submitted = false;
  try {
    ({ dropped: tossedDelta, remaining: slotRemaining } = await tossSelectedStacks(bot, gift, {
      isCancelled: options.isCancelled,
      store: options.store,
      beforeThrow() {
        if (stale() || !readDeliveryToss(bot, recipient, { facing: sender }) || options.canSubmit?.() === false)
          throw deliveryChanged;
        options.onSubmitted?.();
        submitted = true;
        receipt.arm();
      },
    }));
    if (tossedDelta > 0 && !options.isCancelled()) {
      options.onGiftTossed?.();
      options.markProgress?.();
    }
    // The item is already in flight. A new action can own the controls while
    // the old receipt listens for this exact drop and recipient.
    ({ received, returned, collectedByOthers } = await receipt.wait(
      stale,
      tossedDelta === requestedCount ? 3200 : 0,
    ));
  } catch (error) {
    if (options.approach === false && !submitted && error === deliveryChanged) return deliveryChangedOutcome(username, options);
    throw error;
  } finally {
    receipt.dispose();
  }
  if (!submitted) return deliveryChangedOutcome(username, options);
  const remaining = countDroppableItem(bot, itemName);
  const label = displayName ? `${itemName} ("${displayName}")` : itemName;
  const counts = {
    player: username,
    item: itemName,
    tossed: tossedDelta,
    received,
    ...(returned > 0 && { returned }),
    ...(collectedByOthers > 0 && { collected_by_others: collectedByOthers }),
    remaining,
  };
  if (tossedDelta !== requestedCount) {
    return {
      ok: false,
      summary: `Requested ${requestedCount}x ${label}. Inventory decreased by ${tossedDelta}. Check inventory and recipient before continuing.`,
      data: { ...counts, slot, requested: requestedCount },
    };
  }
  if (returned === requestedCount) {
    return {
      ok: false,
      effect: "no_effect",
      summary: `Picked up all ${returned}x ${label} again. ${username} received none. Make space before handing it over.`,
      data: counts,
    };
  }
  if (collectedByOthers > 0) {
    return {
      ok: false,
      summary: `Of ${requestedCount}x ${label}, ${username} picked up ${received} and others picked up ${collectedByOthers}. Check before sending more.`,
      data: counts,
    };
  }
  const confirmedReceived = received === requestedCount;
  const deliveryStatus: "confirmed_received" | "tossed_uncollected" = confirmedReceived
    ? "confirmed_received"
    : "tossed_uncollected";

  if (!options.isCancelled())
    options.onCue?.(
      confirmedReceived
        ? `Gave ${requestedCount}x ${label} to ${username} (picked up)`
        : `Tossed ${requestedCount}x ${label} toward ${username} (receipt unconfirmed)`,
    );

  return {
    ok: true,
    deliveryStatus,
    summary: confirmedReceived
      ? `Delivered ${requestedCount}x ${label}${slot !== undefined ? ` from slot ${slot}` : ""} to ${username} (confirmed picked up; remaining=${remaining}).`
      : `Tossed ${requestedCount}x ${label}${slot !== undefined ? ` from slot ${slot}` : ""} toward ${username} (remaining=${remaining}; receipt unconfirmed).`,
    data: {
      ...counts,
      ...(slot !== undefined ? { slot, slot_remaining: slotRemaining } : {}),
      ...(displayName ? { display_name: displayName } : {}),
      delivery_status: deliveryStatus,
      receipt_confirmed: confirmedReceived,
    },
  };
}
