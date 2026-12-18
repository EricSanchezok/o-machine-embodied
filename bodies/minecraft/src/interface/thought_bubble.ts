/**
 * Interface (`interface/thought_bubble.ts`) — Overhead 3D thought-bubble & ambient status
 * capsule controller for Paper 1.21.4 (`om-thought-bubble` plugin).
 *
 * Responsibility:
 * - Auto-detect `/om-bubble` availability via `ObservationStore.getAvailableCommands()` (silent
 *   zero-cost no-op on servers without the plugin).
 * - Translate domain-agnostic `body.activity` milestones into lively, non-debuggy Chinese phrases
 *   (Option A: crisp phrases & semantic tool cards, never leaking raw reasoning text, tool prefixes,
 *   JSON, file paths, or credentials).
 * - Maintain a single-source priority state machine (`Brain > Cerebellum Ambient > Hidden`),
 *   throttling/deduplicating commands, rotating thinking verbs gently on long turns, refreshing
 *   long-lived bubbles within plugin TTL, and clearing immediately when outgoing chat is spoken.
 *
 * Non-responsibility: Does NOT render Minecraft entities, mutate `BodyArbiter` locks, or emit
 * public chat messages.
 */

import type { BodyActivityEvent } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";

import { trySendSidebandCommand } from "../action/skills/social/chat.js";
import type { ObservationStore } from "../observation/record/store.js";
import type { BlueprintProgress } from "../shared/actions.js";

export type BubbleStage =
  | "thinking"
  | "observe"
  | "script"
  | "design"
  | "act"
  | "respond"
  | "ambient";

export interface BubblePayload {
  stage: BubbleStage;
  title: string;
  detail?: string;
}

const THINKING_VERBS: readonly string[] = [
  "酝酿主意",
  "灵光乍现",
  "细细推敲",
  "脑内预演",
  "头脑风暴",
  "琢磨妙招",
  "梳理脉络",
  "拼凑线索",
  "慢火细想",
  "灵感冒泡",
  "推演细节",
  "静心盘算",
  "构思方案",
  "寻思对策",
  "权衡取舍",
  "串联思路",
  "打磨想法",
  "推敲章法",
  "凝神思索",
  "斟酌细节",
  "灵机一动",
  "排布思路",
  "细品局势",
  "蓄势构想",
];

// Stay strictly under Paper/vanilla's 1.0 cmd/s `chatSpamTickCount` drain rate (20 ticks/cmd)
// so non-OP bots running rapid tool loops never trigger `disconnect.spam`.
const DEFAULT_MIN_EMIT_INTERVAL_MS = 1_150;
const DEFAULT_KEEPALIVE_MS = 10_000;
const DEFAULT_THINKING_ROTATE_MS = 5_500;
const DEFAULT_POST_AUTH_GRACE_MS = 3_500;
const POST_CHAT_HUSH_MS = 700;

const IDLE_AMBIENT_OPTIONS = new Set([
  "",
  "hold",
  "hold_position",
  "idle",
  "look",
  "chat_wait",
  "stand_by",
  "wait",
  "none",
  "wave",
  "nod",
  "friendly_wave",
  "friendly_nod",
  "crouch_nod",
  "emote",
]);

function sanitizeBubbleFragment(raw: string, maxChars: number): string {
  const cleaned = raw
    .replace(/[\r\n\t|<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, maxChars).join("");
}

/** Formats a safe `/om-bubble set ...` command guaranteed to stay below Minecraft's 256-char cap. */
export function formatBubbleCommand(payload: BubblePayload): string {
  const title = sanitizeBubbleFragment(payload.title, 24);
  if (!title) return "/om-bubble clear";
  const detail = payload.detail ? sanitizeBubbleFragment(payload.detail, 26) : "";
  return detail
    ? `/om-bubble set ${payload.stage} ${title} | ${detail}`
    : `/om-bubble set ${payload.stage} ${title}`;
}

/** Detects whether the connected server advertised `/om-bubble` in its Brigadier command tree. */
export function serverSupportsThoughtBubble(store: ObservationStore): boolean {
  const { commands } = store.getAvailableCommands();
  for (const signature of commands) {
    const root = signature.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
    if (root === "om-bubble" || root === "om-thought-bubble:om-bubble") {
      return true;
    }
  }
  return false;
}

function skillChapterLabel(hint: string | undefined): string | undefined {
  if (!hint) return undefined;
  const lower = hint.toLowerCase();
  if (lower.includes("building")) return "建筑工艺篇";
  if (lower.includes("cerebellum") || lower.includes("directive")) return "双脑协同篇";
  if (lower.includes("combat") || lower.includes("escort")) return "战术护卫篇";
  if (lower.includes("mining") || lower.includes("logistics")) return "采矿物流篇";
  if (lower.includes("farming") || lower.includes("villager")) return "农耕贸易篇";
  if (lower.includes("cli") || lower.includes("watcher")) return "工程哨兵篇";
  if (lower.includes("minecraft-reference")) return "世界图鉴";
  if (lower.includes("minecraft-ops")) return "冒险手札";
  return undefined;
}

function translateMinecraftOperation(op: string, hint: string | undefined): BubblePayload {
  const lowerHint = (hint ?? "").toLowerCase();

  switch (op) {
    case "query": {
      const kind = lowerHint.split(/[:\s]/)[0] ?? "";
      if (kind === "volume") return { stage: "observe", title: "扫描三维地形", detail: "细看方块与采光" };
      if (kind === "terrain" || kind === "slice") return { stage: "observe", title: "端详地势", detail: "打量四周起伏" };
      if (kind === "containers") return { stage: "observe", title: "翻箱倒柜", detail: "清点箱内物资" };
      if (kind === "inventory") return { stage: "observe", title: "整理行囊", detail: "核对随身物料" };
      if (kind === "recipes") return { stage: "observe", title: "翻看配方", detail: "查核合成路径" };
      if (kind === "resources" || kind === "blocks") return { stage: "observe", title: "四下探寻", detail: "寻找附近资源" };
      if (kind === "villagers") return { stage: "observe", title: "打量集市", detail: "查看村民交易" };
      if (kind === "entities" || kind === "players") return { stage: "observe", title: "留心四周", detail: "察看周边动静" };
      return { stage: "observe", title: "环顾四周", detail: "收集周围信息" };
    }
    case "observe":
      return { stage: "observe", title: "举目环顾", detail: "细看眼前光景" };
    case "design_blueprint":
      if (lowerHint.includes("dry_run") || lowerHint.includes("preview")) {
        return { stage: "design", title: "勾画草图", detail: "试编蓝图与剖面" };
      }
      return { stage: "design", title: "落笔定稿", detail: "铺开建造蓝图" };
    case "inspect_blueprint":
      return { stage: "design", title: "核对图纸", detail: "检查建造进度" };
    case "materials":
      return { stage: "design", title: "盘点建材", detail: "核算物料缺口" };
    case "pin_waypoint":
      return { stage: "observe", title: "标记路标", detail: "记下这处坐标" };
    case "update_project":
      return { stage: "design", title: "梳理规划", detail: "更新工程笔记" };
    case "server_status":
    case "join_server":
    case "leave_server":
      return { stage: "observe", title: "检查连线", detail: "确认当前状态" };
    case "act": {
      const action = lowerHint.split(/[:\s]/)[0] ?? "";
      if (action === "craft") return { stage: "act", title: "巧手合成", detail: "打造所需物件" };
      if (action === "chest") return { stage: "act", title: "打理仓储", detail: "存取箱中物资" };
      if (action === "smelt") return { stage: "act", title: "照看炉火", detail: "熔炼手头原料" };
      if (action === "mine") return { stage: "act", title: "挥镐掘进", detail: "开采目标方块" };
      if (action === "place") return { stage: "act", title: "砌筑方块", detail: "精准摆放结构" };
      if (action === "farm") return { stage: "act", title: "侍弄田垄", detail: "照料农田作物" };
      if (action === "trade") return { stage: "act", title: "讨价还价", detail: "与村民交易" };
      if (action === "station") return { stage: "act", title: "工坊忙碌", detail: "使用功能台" };
      if (action === "shoot") return { stage: "act", title: "拉弓狙击", detail: "远程压制目标" };
      if (action === "melee") return { stage: "act", title: "近身迎敌", detail: "贴身交锋周旋" };
      if (action === "reposition") return { stage: "act", title: "腾挪换位", detail: "调整有利站位" };
      if (action === "retreat") return { stage: "act", title: "战略撤离", detail: "脱身拉开距离" };
      if (action === "aid_heal") return { stage: "act", title: "紧急驰援", detail: "递补给助队友" };
      if (action === "equip_gear" || action === "consume") return { stage: "act", title: "整备行装", detail: "调整装备补给" };
      if (action === "recover_corpse") return { stage: "act", title: "寻回遗物", detail: "清理并收回装备" };
      if (action === "move_to" || action === "mount" || action === "glide" || action === "pearl") {
        return { stage: "act", title: "迈步动身", detail: "前往目标位置" };
      }
      return { stage: "act", title: "动手操办" };
    }
    case "set_directive":
      return { stage: "respond", title: "定下节奏", detail: "切入敏捷行动" };
    case "stop":
      return { stage: "respond", title: "先稳住脚步" };
    default:
      return { stage: "act", title: "处理事务" };
  }
}

function translateExecHint(hint: string | undefined): BubblePayload {
  if (!hint) return { stage: "script", title: "伏案演算", detail: "跑一段小工具" };
  const isBackground = hint.startsWith("bg:");
  const body = isBackground ? hint.slice(3).trim() : hint.trim();
  const lower = body.toLowerCase();

  if (isBackground) {
    return { stage: "script", title: "布置哨兵", detail: "开启后台巡察" };
  }

  // Unwrap `om-call <namespace> <op> ...` seamlessly so exec-native MC calls feel natural.
  if (lower.startsWith("om-call ")) {
    const tokens = body.split(/\s+/);
    const op = tokens[2]?.toLowerCase() ?? "";
    const kindTok = tokens.find((t) => t.startsWith("kind="))?.slice(5);
    const actionTok = tokens.find((t) => t.startsWith("action="))?.slice(7);
    const dryRun = tokens.includes("dry_run") ? "dry_run" : undefined;
    const innerHint = [kindTok, actionTok, dryRun].filter(Boolean).join(":");
    if (op) return translateMinecraftOperation(op, innerHint || undefined);
    return { stage: "script", title: "检索指令" };
  }

  if (
    lower.includes("mc_toolkit") ||
    lower.includes("mc_design") ||
    lower.includes("mc_routes")
  ) {
    return { stage: "design", title: "精细推演", detail: "校核动线与结构" };
  }
  if (lower.startsWith("python") || lower.startsWith("uv") || lower.startsWith("node")) {
    return { stage: "script", title: "伏案演算", detail: "运行工程脚本" };
  }
  return { stage: "script", title: "工作台演算", detail: "处理本地数据" };
}

/** Pure translator from domain-agnostic `body.activity` into lively Minecraft bubble copy. */
export function translateBrainActivity(
  event: BodyActivityEvent,
  thinkingVerb: string,
): BubblePayload | null {
  switch (event.phase) {
    case "idle":
      return null;
    case "thinking":
      return { stage: "thinking", title: thinkingVerb };
    case "responding":
      return { stage: "respond", title: "组织措辞" };
    case "tool_running": {
      const rawName = event.tool_name ?? "";
      const shortName = rawName.includes("__")
        ? rawName.slice(rawName.lastIndexOf("__") + 2)
        : rawName;
      if (shortName === "exec" || shortName === "proc") {
        return translateExecHint(event.tool_hint);
      }
      if (shortName === "read_skill") {
        return {
          stage: "observe",
          title: "翻阅手札",
          detail: skillChapterLabel(event.tool_hint),
        };
      }
      if (shortName === "chat" || shortName === "talk") {
        return { stage: "respond", title: "组织措辞" };
      }
      if (rawName.includes("memory") || shortName.includes("search")) {
        return { stage: "observe", title: "翻找记忆", detail: "检索过往线索" };
      }
      return translateMinecraftOperation(shortName, event.tool_hint);
    }
  }
}

/** Pure translator for calm single-line ambient Cerebellum status capsules when Brain is idle. */
export function translateAmbientActivity(
  activeOptionId: string | null | undefined,
  blueprintProgress: BlueprintProgress | null | undefined,
): BubblePayload | null {
  const raw = (activeOptionId ?? "").trim();
  if (!raw || raw.startsWith("brain:")) return null;
  const id = raw.toLowerCase();
  if (IDLE_AMBIENT_OPTIONS.has(id)) return null;

  if (id.includes("build") || id.includes("blueprint") || id.includes("scaffold")) {
    if (blueprintProgress && blueprintProgress.total > 0) {
      const placed = Math.max(0, Math.min(blueprintProgress.total, blueprintProgress.placed));
      return {
        stage: "ambient",
        title: `❖ 砌筑中 · ${placed}/${blueprintProgress.total}`,
      };
    }
    return { stage: "ambient", title: "❖ 施工砌筑" };
  }
  if (id.includes("mine") || id.includes("dig") || id.includes("tunnel") || id.includes("quarry")) {
    return { stage: "ambient", title: "⛏ 探矿采掘" };
  }
  if (id.includes("shoot")) {
    return { stage: "ambient", title: "🏹 拉弓狙击" };
  }
  if (id.includes("melee")) {
    return { stage: "ambient", title: "⚔ 近身迎敌" };
  }
  if (id.includes("reposition") || id.includes("strafe")) {
    return { stage: "ambient", title: "⚡ 腾挪换位" };
  }
  if (id.includes("retreat")) {
    return { stage: "ambient", title: "↺ 战略撤离" };
  }
  if (
    id.includes("attack") ||
    id.includes("fight") ||
    id.includes("kite") ||
    id.includes("shield")
  ) {
    return { stage: "ambient", title: "⚔ 临阵周旋" };
  }
  if (id.includes("follow") || id.includes("approach") || id.includes("escort")) {
    return { stage: "ambient", title: "» 结伴同行" };
  }
  if (
    id.includes("collect") ||
    id.includes("pickup") ||
    id.includes("drop") ||
    id.includes("sweep")
  ) {
    return { stage: "ambient", title: "✦ 拾取整理" };
  }
  if (id.includes("chop") || id.includes("tree") || id.includes("wood") || id.includes("harvest") || id.includes("gather")) {
    return { stage: "ambient", title: "⚒ 采集物资" };
  }
  if (id.includes("fish")) {
    return { stage: "ambient", title: "◈ 悠闲垂钓" };
  }
  if (id.includes("trade") || id.includes("villager")) {
    return { stage: "ambient", title: "◈ 集市议价" };
  }
  if (id.includes("farm") || id.includes("crop") || id.includes("breed") || id.includes("feed")) {
    return { stage: "ambient", title: "✿ 照料农庄" };
  }
  if (
    id.includes("craft") ||
    id.includes("chest") ||
    id.includes("smelt") ||
    id.includes("deposit") ||
    id.includes("withdraw") ||
    id.includes("sort")
  ) {
    return { stage: "ambient", title: "⚒ 整理物资" };
  }
  if (
    id.includes("eat") ||
    id.includes("heal") ||
    id.includes("shelter") ||
    id.includes("sleep") ||
    id.includes("corpse") ||
    id.includes("extinguish")
  ) {
    return { stage: "ambient", title: "♥ 休整补给" };
  }
  if (
    id.includes("travel") ||
    id.includes("move") ||
    id.includes("walk") ||
    id.includes("boat") ||
    id.includes("mount") ||
    id.includes("glide") ||
    id.includes("pearl") ||
    id.includes("portal") ||
    id.includes("explore") ||
    id.includes("roam")
  ) {
    return { stage: "ambient", title: "» 赶路途中" };
  }
  return null;
}

export interface ThoughtBubbleControllerOptions {
  getBot: () => Bot | null;
  getStore: () => ObservationStore;
  isAuthInProgress: () => boolean;
  enabled?: boolean;
  nowMs?: () => number;
  minEmitIntervalMs?: number;
  keepaliveMs?: number;
  thinkingRotateMs?: number;
  postAuthGraceMs?: number;
}

export class ThoughtBubbleController {
  private readonly getBot: () => Bot | null;
  private readonly getStore: () => ObservationStore;
  private readonly isAuthInProgress: () => boolean;
  private readonly enabled: boolean;
  private readonly nowMs: () => number;
  private readonly minEmitIntervalMs: number;
  private readonly keepaliveMs: number;
  private readonly thinkingRotateMs: number;
  private readonly postAuthGraceMs: number;

  private brainEvent: BodyActivityEvent | null = null;
  private ambientPayload: BubblePayload | null = null;
  private thinkingVerbIndex = 0;
  private activeTurnId: number | undefined;
  private hushUntilMs = 0;
  private readyAtMs = 0;
  private suspendedUntilMs = 0;

  private lastSentCommand: string | null = null;
  private lastSentAtMs = 0;
  private pendingFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private thinkingRotateTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ThoughtBubbleControllerOptions) {
    this.getBot = options.getBot;
    this.getStore = options.getStore;
    this.isAuthInProgress = options.isAuthInProgress;
    this.enabled =
      options.enabled ??
      (process.env.OMACHINE_MC_BUBBLE_ENABLED ?? "true").trim().toLowerCase() !== "false";
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.minEmitIntervalMs = options.minEmitIntervalMs ?? DEFAULT_MIN_EMIT_INTERVAL_MS;
    this.keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
    this.thinkingRotateMs = options.thinkingRotateMs ?? DEFAULT_THINKING_ROTATE_MS;
    this.postAuthGraceMs = Math.max(0, options.postAuthGraceMs ?? DEFAULT_POST_AUTH_GRACE_MS);
  }

  /** Arms the post-login / post-AuthMe command grace window so `/om-bubble` never triggers fast-command kicks. */
  markConnected(): void {
    if (!this.enabled) return;
    const nextReady = this.nowMs() + this.postAuthGraceMs;
    if (nextReady > this.readyAtMs) {
      this.readyAtMs = nextReady;
    }
  }

  onBrainActivity(event: BodyActivityEvent): void {
    if (!this.enabled) return;
    if (event.phase === "idle") {
      this.brainEvent = null;
      this.activeTurnId = undefined;
      this.stopThinkingRotation();
      this.sync(true);
      return;
    }

    const isNewTurn =
      event.turn_id !== undefined ? event.turn_id !== this.activeTurnId : this.brainEvent === null;
    if (isNewTurn) {
      this.activeTurnId = event.turn_id;
      this.thinkingVerbIndex =
        (this.thinkingVerbIndex + 1 + ((event.turn_id ?? 0) % 5)) % THINKING_VERBS.length;
    }
    this.brainEvent = event;
    if (event.phase === "thinking") {
      this.startThinkingRotation();
    } else {
      this.stopThinkingRotation();
    }
    this.sync(false);
  }

  onAmbientUpdate(
    activeOptionId: string | null | undefined,
    blueprintProgress: BlueprintProgress | null | undefined,
  ): void {
    if (!this.enabled) return;
    const next = translateAmbientActivity(activeOptionId, blueprintProgress);
    const same =
      next?.stage === this.ambientPayload?.stage &&
      next?.title === this.ambientPayload?.title &&
      next?.detail === this.ambientPayload?.detail;
    if (same) return;
    this.ambientPayload = next;
    // Ambient updates never interrupt an active Brain thought bubble.
    if (!this.brainEvent) {
      this.sync(false);
    }
  }

  /** Immediately fades out the thought bubble so Emily's live chat message takes the stage. */
  onOutgoingChat(): void {
    if (!this.enabled) return;
    this.hushUntilMs = this.nowMs() + POST_CHAT_HUSH_MS;
    if (
      this.brainEvent &&
      (this.brainEvent.phase === "thinking" || this.brainEvent.phase === "responding")
    ) {
      this.brainEvent = null;
      this.stopThinkingRotation();
    }
    this.emitClearImmediate();
  }

  /**
   * Detects server/minigame rejection of a recently emitted `/om-bubble` command and automatically
   * pauses sideband bubble traffic so plugins with strict command whitelists never spam chat.
   * Returns `true` when the message was attributable to our sideband bubble rejection.
   */
  onServerSystemMessage(text: string): boolean {
    if (!this.enabled || this.lastSentAtMs <= 0) return false;
    const now = this.nowMs();
    if (now - this.lastSentAtMs > 2_000) return false;
    if (
      !/can't use that command|cannot use that command|command.{0,24}(blocked|disabled|not allowed)|while playing/i.test(
        text,
      )
    ) {
      return false;
    }
    this.suspendedUntilMs = now + 45_000;
    this.lastSentCommand = null;
    this.clearTimers();
    return true;
  }

  /** Resets all state and timers on server disconnect, world swap, or transport reset. */
  reset(): void {
    this.brainEvent = null;
    this.ambientPayload = null;
    this.activeTurnId = undefined;
    this.hushUntilMs = 0;
    this.readyAtMs = 0;
    this.suspendedUntilMs = 0;
    this.lastSentCommand = null;
    this.lastSentAtMs = 0;
    this.clearTimers();
  }

  private resolveDesiredPayload(): BubblePayload | null {
    const now = this.nowMs();
    if (this.brainEvent) {
      if (
        now < this.hushUntilMs &&
        (this.brainEvent.phase === "thinking" || this.brainEvent.phase === "responding")
      ) {
        return null;
      }
      const verb = THINKING_VERBS[this.thinkingVerbIndex % THINKING_VERBS.length] ?? "细细推敲";
      return translateBrainActivity(this.brainEvent, verb);
    }
    return this.ambientPayload;
  }

  private sync(immediateClear: boolean): void {
    if (this.nowMs() < this.suspendedUntilMs) return;
    const desired = this.resolveDesiredPayload();
    if (!desired) {
      this.stopKeepalive();
      if (this.lastSentCommand && this.lastSentCommand !== "/om-bubble clear") {
        if (immediateClear) {
          this.emitClearImmediate();
        } else {
          this.scheduleOrEmit("/om-bubble clear", true);
        }
      }
      return;
    }

    const command = formatBubbleCommand(desired);
    this.ensureKeepalive();
    if (command === this.lastSentCommand && this.nowMs() - this.lastSentAtMs < this.keepaliveMs) {
      return;
    }
    this.scheduleOrEmit(command, false);
  }

  private computeDeferWaitMs(bypassThrottle: boolean): number {
    const now = this.nowMs();
    if (this.isAuthInProgress()) {
      const authReady = now + this.postAuthGraceMs;
      if (authReady > this.readyAtMs) this.readyAtMs = authReady;
      return Math.max(250, this.readyAtMs - now);
    }
    const graceWait = this.readyAtMs > now ? this.readyAtMs - now : 0;
    const throttleWait = bypassThrottle
      ? 0
      : Math.max(0, this.minEmitIntervalMs - (now - this.lastSentAtMs));
    return Math.max(graceWait, throttleWait);
  }

  private flushDeferred(): void {
    const waitMs = this.computeDeferWaitMs(false);
    if (waitMs > 0) {
      if (!this.pendingFlushTimer) {
        this.pendingFlushTimer = setTimeout(() => {
          this.pendingFlushTimer = null;
          this.flushDeferred();
        }, waitMs);
      }
      return;
    }
    const latest = this.resolveDesiredPayload();
    const nextCmd = latest
      ? formatBubbleCommand(latest)
      : this.lastSentCommand && this.lastSentCommand !== "/om-bubble clear"
        ? "/om-bubble clear"
        : null;
    if (nextCmd && nextCmd !== this.lastSentCommand) {
      this.transmit(nextCmd);
    }
  }

  private scheduleOrEmit(command: string, bypassThrottle: boolean): void {
    const waitMs = this.computeDeferWaitMs(bypassThrottle);
    if (waitMs <= 0) {
      if (this.pendingFlushTimer) {
        clearTimeout(this.pendingFlushTimer);
        this.pendingFlushTimer = null;
      }
      this.transmit(command);
      return;
    }
    if (this.pendingFlushTimer) return;
    this.pendingFlushTimer = setTimeout(() => {
      this.pendingFlushTimer = null;
      this.flushDeferred();
    }, waitMs);
  }

  private emitClearImmediate(): void {
    this.stopKeepalive();
    if (this.pendingFlushTimer) {
      clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = null;
    }
    if (this.lastSentCommand && this.lastSentCommand !== "/om-bubble clear") {
      this.transmit("/om-bubble clear");
    }
  }

  private transmit(command: string): void {
    const now = this.nowMs();
    if (now < this.suspendedUntilMs) return;
    if (this.isAuthInProgress()) {
      const authReady = now + this.postAuthGraceMs;
      if (authReady > this.readyAtMs) this.readyAtMs = authReady;
      return;
    }
    if (now < this.readyAtMs) return;
    const bot = this.getBot();
    if (!bot?.entity) return;
    if (!serverSupportsThoughtBubble(this.getStore())) return;
    try {
      const sent = trySendSidebandCommand(bot, command, {
        nowMs: now,
        isClear: command === "/om-bubble clear",
      });
      if (!sent) {
        // Shared anti-spam bucket is busy serving real chat/commands; defer bubble cleanly.
        if (command !== "/om-bubble clear" && !this.pendingFlushTimer) {
          this.pendingFlushTimer = setTimeout(() => {
            this.pendingFlushTimer = null;
            this.flushDeferred();
          }, this.minEmitIntervalMs);
        }
        return;
      }
      this.lastSentCommand = command;
      this.lastSentAtMs = this.nowMs();
    } catch {
      // Sideband visual feedback never interrupts gameplay.
    }
  }

  private startThinkingRotation(): void {
    if (this.thinkingRotateTimer || this.thinkingRotateMs <= 0) return;
    this.thinkingRotateTimer = setInterval(() => {
      if (this.brainEvent?.phase !== "thinking") {
        this.stopThinkingRotation();
        return;
      }
      this.thinkingVerbIndex = (this.thinkingVerbIndex + 1) % THINKING_VERBS.length;
      this.sync(false);
    }, this.thinkingRotateMs);
  }

  private stopThinkingRotation(): void {
    if (this.thinkingRotateTimer) {
      clearInterval(this.thinkingRotateTimer);
      this.thinkingRotateTimer = null;
    }
  }

  private ensureKeepalive(): void {
    if (this.keepaliveTimer || this.keepaliveMs <= 0) return;
    this.keepaliveTimer = setInterval(() => {
      const desired = this.resolveDesiredPayload();
      if (!desired) {
        this.stopKeepalive();
        return;
      }
      if (this.nowMs() - this.lastSentAtMs >= this.keepaliveMs) {
        this.transmit(formatBubbleCommand(desired));
      }
    }, Math.min(this.keepaliveMs, 2_500));
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.pendingFlushTimer) {
      clearTimeout(this.pendingFlushTimer);
      this.pendingFlushTimer = null;
    }
    this.stopKeepalive();
    this.stopThinkingRotation();
  }
}
