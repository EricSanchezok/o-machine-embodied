import type { BodyExecuteAck, BodyExecuteCommand, DiscreteOption } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { needsPursuitReview } from "../observation/read/companion.js";
import { readPassage } from "../observation/read/passage.js";
import { rejectAction } from "../action/evidence.js";
import type { BlueprintBuilder } from "../action/skills/building/building.js";
import type { ObservationStore } from "../observation/record/store.js";
import { changesMeleeHand, targetEntity, verifyActionPreflight } from "../policy/cerebellum/preflight.js";
import type { OptionHistory } from "../policy/cerebellum/option_history.js";
import type { ActionChoice, DecisionMenu, Target } from "../projection/cerebellum_menu.js";
import type { Assignment } from "./assignment.js";
import type { WorldProject } from "./project.js";

/** Exclude unavailable writes before selection while allowing an ongoing operation to continue. */
export function availableChoices(
  candidates: DiscreteOption[],
  actions: DecisionMenu["actions"],
  now: number,
  bot: Bot,
  task: Assignment,
  history: OptionHistory,
  project: WorldProject,
  active: ActionChoice | null,
  report: (reason: string) => void,
) {
  const blocked = new Set<string>();
  const options = candidates.filter((candidate) => {
    const choice = actions.get(candidate.id);
    if (!choice || !task.permits(choice)) return false;
    if (active?.id === choice.id && active.target?.ref === choice.target?.ref) return true;
    if (changesMeleeHand(active, choice)) return false;
    if (history.blocks(choice.id)) return false;
    if (choice.operation.kind === "act") {
      const { params } = choice.operation;
      const conflict = project.conflict(params, bot);
      if (conflict?.attemptId) blocked.add(conflict.attemptId);
      const rejection = conflict?.reason ?? rejectAction(bot, params, task.activeParams?.allow_attacks);
      if (rejection) {
        if (
          !conflict?.attemptId &&
          task.current &&
          history.recordRejection(choice.id, rejection, task.revision, now, candidate.target_ref)
        )
          report(rejection);
        return false;
      }
      history.admit(choice.id);
    }
    return !history.isTabu(choice.id, now, candidate.target_ref);
  });
  if (task.current) {
    const review = project.takeReviewNotice(blocked, now);
    if (review) report(review);
  }
  if (!task.current?.params.temporary_passage) return options;
  const remaining = project.terrain?.grants.remaining(task.current.params, "temporary_passage") ?? 0;
  return options.map((option) => {
    const choice = actions.get(option.id);
    if (!choice?.primary || choice.operation.kind !== "move") return option;
    const span = readPassage(bot, bot.entity.position, choice.operation.target.pos, 8);
    if (!span) return option;
    const cost = span.cells.length + (span.cells.length === 1 ? " support" : " supports");
    return {
      ...option,
      label:
        option.label +
        ". Direct " +
        span.kind +
        " would leave " +
        cost +
        " (" +
        remaining +
        " allowed). Recovery is uncertain.",
    };
  });
}

const MENU_TTL_MS = 8_000;

export function matchesTarget(bot: Bot, store: ObservationStore, target: Target): boolean {
  if (target.block) {
    const currentRef = store.blockRef(target.pos);
    return (
      bot.blockAt(target.pos)?.name === target.block && currentRef !== null && currentRef === target.ref
    );
  }
  if (target.recipient) {
    const recipient = bot.players[target.recipient.name]?.entity;
    if (!recipient || !store.mobility.transit.fresh(recipient) ||
        store.entityRef(recipient.id, recipient.uuid) !== target.recipient.ref) return false;
  }
  if (target.player || target.entity !== undefined) {
    const entity = targetEntity(bot, target);
    return (
      !!entity &&
      store.mobility.transit.fresh(entity) &&
      store.entityRef(entity.id, entity.uuid) === target.ref
    );
  }
  return true;
}

/** A decision is valid for one observation, world and agreement. Check them
 * before updating history or switching input owners. */
export function resolveChoice(
  command: BodyExecuteCommand,
  menu: DecisionMenu | undefined,
  task: Assignment,
  bot: Bot | null,
  store: ObservationStore,
  plans: BlueprintBuilder,
  nowMs: number,
) {
  const reject = (status: BodyExecuteAck["status"], reason: string) =>
    ({ rejection: { sequence: command.sequence, status, reason } }) as const;
  const assignment = task.current;
  if (
    !menu ||
    !assignment ||
    menu.world !== store.world ||
    menu.connection !== store.connection ||
    nowMs - menu.issuedAt > MENU_TTL_MS ||
    command.directive_revision !== assignment.directive_revision ||
    command.valid_until_ms < nowMs ||
    !task.accepts(assignment, nowMs)
  ) {
    return reject("stale_dropped", "This activity or observation expired.");
  }
  if (!bot?.entity) return reject("safety_rejected", "Disconnected from Minecraft.");
  const payload = command.payload;
  if (payload.mode !== "discrete") return reject("safety_rejected", "Choose an offered action.");
  const choice = menu.actions.get(payload.option_id);
  const axes = payload.axis_choices;
  if (
    !choice ||
    !task.permits(choice) ||
    (choice.target && !matchesTarget(bot, store, choice.target)) ||
    (choice.window !== undefined && bot.currentWindow?.id !== choice.window) ||
    Object.entries(axes).some(
      ([name, value]) =>
        !menu.axes.some((axis) => axis.name === name && Object.hasOwn(axis.choices, value)),
    )
  ) {
    return reject("stale_dropped", "The selected action or target is unavailable.");
  }
  const { operation, target } = choice;
  if (operation.kind === "act" && target?.entity !== undefined) {
    const { action } = operation.params;
    const partner = task.protectedPartner;
    if (
      (action === "melee" || action === "hunt") && partner &&
      needsPursuitReview(bot, store, partner, target.entity, target.ref, menu.hitSequence)
    ) {
      return reject("stale_dropped", `You hit this target after that observation. Reassess the other threat to ${partner}.`);
    }
  }
  const preflight = verifyActionPreflight(bot, choice, store, plans);
  if (!preflight.ok) return reject("stale_dropped", preflight.reason);
  return { bot, assignment, choice, axes, gaze: menu.gaze.get(axes.gaze ?? "") };
}
