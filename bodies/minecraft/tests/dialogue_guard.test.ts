import { BodyControl, type BodySessionHandle, type ToolCancelToken } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it, vi } from "vitest";

import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { BodyArbiter } from "../src/action/arbiter.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import {
  resolveWhisperCommand,
  sendChatMessage,
  sendCommandAndCapture,
} from "../src/action/skills/social/chat.js";
import { WorldProject } from "../src/interface/project.js";
import { alignedEscort } from "./fixtures/encounter.js";
import { BodyReporter } from "../src/interface/reporting.js";
import {
  isAnyWhisperLine,
  isOutgoingWhisperEcho,
  parsePluginPublicChat,
  parsePluginWhisper,
} from "../src/observation/decode/chat.js";
import { classifySystemMessage } from "../src/observation/decode/commands.js";
import { ChatIngest } from "../src/observation/ingest/chat.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { dispatchMinecraftTool, type MinecraftToolHost } from "../src/policy/brain/tools.js";
import { SecretRedactor } from "../src/shared/redaction.js";

function makeFakeBot(options: {
  username?: string;
  position?: Vec3;
  players?: Record<string, { username: string; uuid?: string; entity?: { id: number; position: Vec3; yaw?: number; pitch?: number } }>;
  chatSpy?: ReturnType<typeof vi.fn>;
} = {}): Bot {
  const username = options.username ?? "Emily";
  const pos = options.position ?? new Vec3(0, 64, 0);
  const chat = options.chatSpy ?? vi.fn();
  const players = options.players ?? {
    [username]: { username, entity: { id: 1, position: pos } },
    Eric: { username: "Eric", uuid: "uuid-eric", entity: { id: 2, position: new Vec3(4, 64, 0), yaw: 0, pitch: 0 } },
  };
  return {
    username,
    version: "1.21.4",
    health: 20,
    food: 20,
    entity: {
      id: 1,
      position: pos,
      yaw: 0,
      pitch: 0,
      onGround: true,
      velocity: new Vec3(0, 0, 0),
    },
    players,
    entities: {},
    inventory: { items: () => [], slots: [] },
    game: { dimension: "overworld", time: { timeOfDay: 1000 } },
    chat,
    look: vi.fn(async function (this: Bot, yaw: number, pitch: number) {
      this.entity.yaw = yaw;
      this.entity.pitch = pitch;
    }),
    setControlState: vi.fn(),
    clearControlStates: vi.fn(),
    blockAt: vi.fn(() => null),
  } as unknown as Bot;
}

function makeToolHost(bot: Bot, store: ObservationStore, options: {
  flushPendingDialogue?: ReturnType<typeof vi.fn>;
  sendCommandAndCapture?: ReturnType<typeof vi.fn>;
  redactor?: SecretRedactor;
} = {}): MinecraftToolHost {
  const redactor = options.redactor ?? new SecretRedactor();
  const arbiter = new BodyArbiter(new BodyControl());
  return {
    project: {
      summary: () => ({}),
      recentHandoffs: () => [],
      update: vi.fn(),
      submit: vi.fn(() => vi.fn()),
      saveDesign: vi.fn(),
      remember: vi.fn(),
    },
    getBot: () => bot,
    getServerLabel: () => "test-mc:25565",
    getObservationStore: () => store,
    getArbiter: () => arbiter,
    getUnreachableBlocks: () => new UnreachableBlocks(),
    getBlueprints: () => new BlueprintBuilder(),
    listSavedProfiles: () => [],
    getRedactor: () => redactor,
    getOnlinePlayers: () => Object.keys(bot.players).filter((p) => p !== bot.username),
    isVisionReady: () => false,
    getLastDisconnectReason: () => null,
    sendCommandAndCapture: options.sendCommandAndCapture ?? vi.fn(async () => ["ok"]),
    flushPendingDialogue: options.flushPendingDialogue ?? vi.fn(async () => {}),
    prunePlayerChatCues: () => store.eventLog.prunePlayerChat(),
    pushCue: (text) => store.eventLog.push(text),
    notifyGiftTossed: vi.fn(),
    joinServer: vi.fn(async () => ({})),
    leaveServer: vi.fn(async () => "left"),
  };
}

const dummySession = {} as BodySessionHandle;
const dummyCancel: ToolCancelToken = { isCancelled: false, onCancel: () => () => {} };

describe("Private whisper decoding and echo rejection", () => {
  it("parses Vanilla, Paper/EssentialsX, CJK, and tagged plugin whispers accurately", () => {
    expect(parsePluginWhisper("Eric whispers to you: keep the diamonds safe", "Emily")).toEqual({
      speaker: "Eric",
      text: "keep the diamonds safe",
    });
    expect(parsePluginWhisper("[Eric -> me] 秘密坐标 x=100", "Emily")).toEqual({
      speaker: "Eric",
      text: "秘密坐标 x=100",
    });
    expect(parsePluginWhisper("[Eric -> Emily] meet at cave", "Emily")).toEqual({
      speaker: "Eric",
      text: "meet at cave",
    });
    expect(parsePluginWhisper("Eric 悄悄对你说：别告诉别人", "Emily")).toEqual({
      speaker: "Eric",
      text: "别告诉别人",
    });
    expect(parsePluginWhisper("[私聊] Eric: 帮我留五个铁", "Emily")).toEqual({
      speaker: "Eric",
      text: "帮我留五个铁",
    });
    expect(parsePluginPublicChat("[VIP] Eric: hello everyone")).toEqual({
      speaker: "Eric",
      text: "hello everyone",
    });
    // Floodgate Bedrock players use a leading `.` prefix (and `_` for spaces).
    expect(parsePluginWhisper("[.Cool_Gamer -> me] 手机端进来了", "Emily")).toEqual({
      speaker: ".Cool_Gamer",
      text: "手机端进来了",
    });
    expect(parsePluginWhisper(".Alex whispers to you: meet at home", "Emily")).toEqual({
      speaker: ".Alex",
      text: "meet at home",
    });
    expect(parsePluginPublicChat("[Bedrock] .Cool_Gamer: hi all")).toEqual({
      speaker: ".Cool_Gamer",
      text: "hi all",
    });
  });

  it("strictly rejects outgoing whisper echoes and excludes whispers from system notices", () => {
    expect(isOutgoingWhisperEcho("[me -> Eric] 收到暗号", "Emily")).toBe(true);
    expect(isOutgoingWhisperEcho("[me -> .Cool_Gamer] 收到手机消息", "Emily")).toBe(true);
    expect(isOutgoingWhisperEcho("You whisper to .Alex: on my way", "Emily")).toBe(true);
    expect(parsePluginWhisper("[me -> .Cool_Gamer] 收到手机消息", "Emily")).toBeNull();
    expect(isOutgoingWhisperEcho("[我 -> Eric] 收到暗号", "Emily")).toBe(true);
    expect(isOutgoingWhisperEcho("You whisper to Eric: got it", "Emily")).toBe(true);
    expect(isOutgoingWhisperEcho("你悄悄对 Eric 说：收到", "Emily")).toBe(true);
    expect(isOutgoingWhisperEcho("[Emily -> Eric] got it", "Emily")).toBe(true);

    expect(parsePluginWhisper("[me -> Eric] 收到暗号", "Emily")).toBeNull();
    expect(parsePluginWhisper("You whisper to Eric: got it", "Emily")).toBeNull();
    expect(parsePluginWhisper("[Emily -> Eric] got it", "Emily")).toBeNull();

    expect(isAnyWhisperLine("[Eric -> me] hello", "Emily")).toBe(true);
    expect(isAnyWhisperLine("[me -> Eric] hello", "Emily")).toBe(true);
    expect(classifySystemMessage("[Eric -> me] hello", "Emily")).toBeNull();
    expect(classifySystemMessage("[me -> Eric] hello", "Emily")).toBeNull();
  });

  it("resolves preferred server whisper command root cleanly", () => {
    expect(resolveWhisperCommand(["help", "tell <target>", "w <target>"])).toBe("tell");
    expect(resolveWhisperCommand(["msg <target>", "tell <target>"])).toBe("msg");
    expect(resolveWhisperCommand(["minecraft:msg <targets> <message>", "help"])).toBe(
      "minecraft:msg",
    );
    expect(resolveWhisperCommand([])).toBe("msg");
  });
});

describe("Whisper isolation, dedup, channel-pure batching, and zero leakage", () => {
  it("keeps whispers out of eventLog and commandCaptures, deduplicates hybrid events, and splits public/whisper batches", async () => {
    vi.useFakeTimers();
    const emitEvent = vi.fn();
    const store = new ObservationStore();
    const redactor = new SecretRedactor();
    redactor.register("SuperSecretPwd99");
    const stimuli: Array<{ label: string }> = [];
    const reporter = new BodyReporter({
      getBot: () => null,
      getActiveSession: () => ({ emitEvent }),
      getActiveOptionId: () => null,
      log: vi.fn(),
    });
    const bot = makeFakeBot();
    const capturedCmdLines: string[] = [];
    const chatIngest = new ChatIngest(store, redactor, {
      onPlayerMessage: (line) => reporter.queuePlayerChat(line),
      onSalientStimulus: (s) => stimuli.push({ label: s.label }),
    });
    const releaseCapture = chatIngest.captureCommandResponse((line) => capturedCmdLines.push(line));

    try {
      // Public message #1
      chatIngest.handleIncomingPlayerChat(bot, "Eric", "大家好", "chat");
      // Whisper #2 arrives through both Mineflayer listeners.
      const packet = {};
      chatIngest.handleIncomingSystemMessage(
        bot,
        "[Eric -> me] 密码是 SuperSecretPwd99 和 暗号A",
        "system",
        packet,
      );
      chatIngest.handleIncomingPlayerChat(
        bot,
        "Eric",
        "密码是 SuperSecretPwd99 和 暗号A",
        "whisper",
        packet,
      );
      // Outgoing echo must be completely ignored (both raw messagestr and Mineflayer's buggy whisper("me", ...) event)!
      chatIngest.handleIncomingSystemMessage(bot, "[me -> Eric] 收到暗号A");
      chatIngest.handleIncomingPlayerChat(bot, "me", "收到暗号A", "whisper");
      // Public message #3 right after whisper
      chatIngest.handleIncomingPlayerChat(bot, "Eric", "走吧", "chat");

      await vi.advanceTimersByTimeAsync(1000);
      releaseCapture();

      // Zero whisper leakage into eventLog, command capture, or stimulus label!
      const eventTexts = store.eventLog.list().map((e) => e.text).join("\n");
      expect(eventTexts).toContain("<Eric> 大家好");
      expect(eventTexts).toContain("<Eric> 走吧");
      expect(eventTexts).not.toContain("暗号A");
      expect(eventTexts).not.toContain("SuperSecretPwd99");
      expect(capturedCmdLines).toEqual([]);
      expect(stimuli.some((s) => s.label === "Eric whispered")).toBe(true);
      expect(stimuli.map((s) => s.label).join("\n")).not.toContain("暗号A");

      // Channel-pure batching: Batch 1 = public(#1, pending=true), Batch 2 = whisper(#2, pending=true), Batch 3 = public(#3, pending=false)
      const events = emitEvent.mock.calls.map(([e]) => e);
      expect(events).toHaveLength(3);
      expect(events[0]).toMatchObject({
        event_kind: "dialogue",
        pending: true,
        lines: [{ sequence: 1, channel: "public", speaker: "Eric", text: "大家好" }],
      });
      expect(events[1]).toMatchObject({
        event_kind: "dialogue",
        pending: true,
        lines: [{ sequence: 2, channel: "whisper", peer: "Eric", speaker: "Eric", relevant: true }],
      });
      expect(events[1].lines[0].text).toContain("暗号A");
      expect(events[1].lines[0].text).not.toContain("SuperSecretPwd99");
      expect(events[2]).toMatchObject({
        event_kind: "dialogue",
        pending: false,
        lines: [{ sequence: 3, channel: "public", speaker: "Eric", text: "走吧" }],
      });
    } finally {
      reporter.clearPendingTimers();
      vi.useRealTimers();
    }
  });

  it("blocks Mineflayer LEGACY_VANILLA_CHAT_REGEX from mis-emitting EssentialsX whispers as public chat", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const fakeEventBot = {
      ...makeFakeBot(),
      on: (ev: string, fn: (...args: unknown[]) => void) => listeners.set(ev, fn),
      off: (ev: string) => listeners.delete(ev),
      once: vi.fn(),
    } as unknown as Bot;
    const store = new ObservationStore();
    const received: Array<{ channel: string; text: string }> = [];
    const chatIngest = new ChatIngest(store, new SecretRedactor(), {
      onPlayerMessage: (line) => received.push({ channel: line.channel ?? "public", text: line.text }),
    });
    chatIngest.attach(fakeEventBot);

    const rawIncoming = { toString: () => "[Eric -> me] 秘密暗号-ALPHA-9" };
    const rawOutgoing = { toString: () => "[me -> Eric] 收到暗号-BETA-7" };

    // Simulate Mineflayer firing whisper + bogus public chat + messagestr(system) for one EssentialsX whisper
    listeners.get("whisper")?.("Eric", "秘密暗号-ALPHA-9", null, rawIncoming);
    listeners.get("chat")?.("Eric", "me] 秘密暗号-ALPHA-9", null, rawIncoming);
    listeners.get("messagestr")?.("[Eric -> me] 秘密暗号-ALPHA-9", "system", rawIncoming);

    // Simulate Mineflayer firing bogus whisper("me") + bogus chat("me") + messagestr for outgoing echo
    listeners.get("whisper")?.("me", "收到暗号-BETA-7", null, rawOutgoing);
    listeners.get("chat")?.("me", "Eric] 收到暗号-BETA-7", null, rawOutgoing);
    listeners.get("messagestr")?.("[me -> Eric] 收到暗号-BETA-7", "system", rawOutgoing);

    expect(received).toEqual([{ channel: "whisper", text: "秘密暗号-ALPHA-9" }]);
    const repeat = { ...rawIncoming };
    listeners.get("messagestr")?.(repeat.toString(), "system", repeat);
    listeners.get("whisper")?.("Eric", "秘密暗号-ALPHA-9", null, repeat);
    listeners.get("whisper")?.("Eric", "秘密暗号-ALPHA-9", null, rawIncoming);
    expect(received).toHaveLength(2);
    expect(store.dialogue.latestRelevantSeq).toBe(2);
    expect(store.eventLog.list()).toHaveLength(0);
    expect(store.dialogue.checkWhisperLeakGuard()).toMatchObject({ blocked: true, peer: "Eric" });
  });

  it("ingests Paper 1.21.4 custom AsyncChatEvent.renderer player_chat via senderUuid without duplicate or colon false-matching", () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const fakeEventBot = {
      ...makeFakeBot(),
      players: {
        Emily: { username: "Emily", uuid: "uuid-emily" },
        Eric: { username: "Eric", uuid: "uuid-eric" },
      },
      on: (ev: string, fn: (...args: unknown[]) => void) => listeners.set(ev, fn),
      off: (ev: string) => listeners.delete(ev),
      once: vi.fn(),
    } as unknown as Bot;
    const store = new ObservationStore();
    const received: Array<{ speaker: string; text: string }> = [];
    const chatIngest = new ChatIngest(store, new SecretRedactor(), {
      onPlayerMessage: (line) => received.push({ speaker: line.speaker, text: line.text }),
    });
    chatIngest.attach(fakeEventBot);

    // Paper 1.21.4 custom ChatRenderer sends translate="%s", plain text in msg, styled text in msg.unsigned.
    const ericMsg = {
      translate: "%s",
      toString: () => "time: 22:30 看一下铁剑",
      unsigned: { toString: () => "Eric » time: 22:30 看一下铁剑" },
    };
    listeners.get("message")?.(ericMsg, "chat", "uuid-eric");
    // Even if Mineflayer's legacy regex mis-fires `chat` on the colon inside `time: 22:30`, it is ignored.
    listeners.get("chat")?.("time", "22:30 看一下铁剑", "%s", ericMsg);

    // Self-authored message with colon must NOT be re-ingested via legacy regex either.
    const selfMsg = {
      translate: "%s",
      toString: () => "note: 铁剑已经放箱子了",
      unsigned: { toString: () => "Emily » note: 铁剑已经放箱子了" },
    };
    listeners.get("message")?.(selfMsg, "chat", "uuid-emily");
    listeners.get("chat")?.("note", "铁剑已经放箱子了", "%s", selfMsg);

    expect(received).toEqual([{ speaker: "Eric", text: "time: 22:30 看一下铁剑" }]);
  });
});

describe("Outgoing chat(whisper_to) and deterministic anti-leakage guardrail", () => {
  it("blocks accidental public chat after unread whisper, allows whisper_to, allows confirm_public, and rejects invalid/offline targets", async () => {
    const store = new ObservationStore();
    store.setAvailableCommands(["msg <target>", "tell <target>"], 2);
    const chatSpy = vi.fn();
    const bot = makeFakeBot({ chatSpy });
    const host = makeToolHost(bot, store);
    const chatIngest = new ChatIngest(store, host.getRedactor());

    // Eric sends a private whisper
    chatIngest.handleIncomingPlayerChat(bot, "Eric", "悄悄把金苹果留给我", "whisper");

    // 1. Accidental public chat without whisper_to MUST be deterministically blocked
    const { result: blocked } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_pub_blocked",
        tool_name: "chat",
        args: { message: "好的我给你留金苹果" },
        blobs: {},
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(blocked.is_error).toBe(true);
    expect(JSON.stringify(blocked.parts)).toContain("whisper_privacy_guard");
    expect(JSON.stringify(blocked.parts)).toContain("whisper_to='Eric'");
    expect(chatSpy).not.toHaveBeenCalled();

    // 2. Sending whisper to offline player or malformed username fails cleanly
    const { result: offline } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_offline",
        tool_name: "chat",
        args: { message: "hi", whisper_to: "GhostPlayer" },
        blobs: {},
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(offline.is_error).toBe(true);
    expect(JSON.stringify(offline.parts)).toContain("not currently online");

    const { result: injected } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_inject",
        tool_name: "chat",
        args: { message: "hi", whisper_to: "Eric /op Emily" },
        blobs: {},
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(injected.is_error).toBe(true);

    // 3. Replying privately via whisper_to succeeds (case-normalized) and clears unread whisper lock
    const { result: privOk } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_priv_ok",
        tool_name: "chat",
        args: { message: "收到，留好了", whisper_to: "eric" },
        blobs: {},
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(privOk.is_error).toBe(false);
    expect(chatSpy).toHaveBeenCalledWith("/msg Eric 收到，留好了");

    // 4. Subsequent public chat is now unlocked! (advance past 350ms outgoing rate-limit)
    await new Promise((resolve) => setTimeout(resolve, 380));
    const { result: pubAfterReply } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_pub_after",
        tool_name: "chat",
        args: { message: "天气真好" },
        blobs: {},
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(pubAfterReply.is_error).toBe(false);
    expect(chatSpy).toHaveBeenCalledWith("天气真好");

    // 5. Explicit confirm_public=true allows intentional public message even with unread whisper
    chatIngest.handleIncomingPlayerChat(bot, "Eric", "顺便公屏喊一声出发", "whisper");
    await new Promise((resolve) => setTimeout(resolve, 380));
    const { result: pubConfirmed } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_pub_confirm",
        tool_name: "chat",
        args: { message: "准备出发啦！", confirm_public: true },
        blobs: {},
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(pubConfirmed.is_error).toBe(false);
    expect(chatSpy).toHaveBeenCalledWith("准备出发啦！");
  });
});

describe("Pre-commit checkAction dialogue watermark gate and relevance filtering", () => {
  it("intercepts mutating act/command calls on newer relevant dialogue, flushes reporter immediately, and exempts survival/positioning/read-only actions", async () => {
    const store = new ObservationStore();
    const bot = makeFakeBot({
      players: {
        Emily: { username: "Emily", entity: { id: 1, position: new Vec3(0, 64, 0) } },
        Eric: { username: "Eric", entity: { id: 2, position: new Vec3(5, 64, 0) } },
        Stranger: { username: "Stranger", entity: { id: 3, position: new Vec3(80, 64, 0) } },
      },
    });
    const flushSpy = vi.fn(async () => {});
    const sendCmdSpy = vi.fn(async () => ["ok"]);
    const host = makeToolHost(bot, store, {
      flushPendingDialogue: flushSpy,
      sendCommandAndCapture: sendCmdSpy,
    });
    const chatIngest = new ChatIngest(store, host.getRedactor(), {
      getActivePartner: () => "Eric",
    });

    // Distant stranger (>24m on 3-player server, not partner, no name mention) -> relevant = false!
    chatIngest.handleIncomingPlayerChat(bot, "Stranger", "今天天气不错", "chat");
    expect(store.dialogue.latestSeq).toBe(1);
    expect(store.dialogue.latestRelevantSeq).toBe(0);

    // Mutating command with watermark=0 MUST NOT be blocked by distant unrelated chatter!
    const { result: cmdAllowed } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_cmd_ok",
        tool_name: "command",
        args: { command: "/list" },
        blobs: {},
        dialogue_watermark: 0,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(cmdAllowed.is_error).toBe(false);
    expect(sendCmdSpy).toHaveBeenCalledWith("/list", 650, expect.any(Function));

    // Now partner Eric yells "停！别拆了！" (#2, relevant = true!)
    chatIngest.handleIncomingPlayerChat(bot, "Eric", "停！别拆了！", "chat");
    expect(store.dialogue.latestRelevantSeq).toBe(2);

    // 1. Mutating act(mine) with stale watermark=0 MUST be intercepted BEFORE touching world!
    const { result: mineBlocked } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_mine_block",
        tool_name: "act",
        args: { action: "mine", pos: { x: 1, y: 64, z: 0 } },
        blobs: {},
        dialogue_watermark: 0,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(mineBlocked.is_error).toBe(true);
    expect(mineBlocked.dialogue_watermark).toBe(2);
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mineBlocked.parts)).toContain("[dialogue_interrupted]");
    expect(JSON.stringify(mineBlocked.parts)).toContain("停！别拆了！");

    // 2. Command with stale watermark=0 MUST also be intercepted!
    sendCmdSpy.mockClear();
    const { result: cmdBlocked } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_cmd_block",
        tool_name: "command",
        args: { command: "/home" },
        blobs: {},
        dialogue_watermark: 0,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(cmdBlocked.is_error).toBe(true);
    expect(cmdBlocked.dialogue_watermark).toBe(2);
    expect(sendCmdSpy).not.toHaveBeenCalled();

    // 3. Survival/combat/positioning actions (`look`, `melee`, `shoot`, `retreat`) & read-only tools (`server_status`)
    //    MUST NOT be intercepted even when Eric just shouted "跑快点！" (#3)!
    chatIngest.handleIncomingPlayerChat(bot, "Eric", "跑快点！", "chat");
    expect(store.dialogue.latestRelevantSeq).toBe(3);

    const { result: lookAllowed } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_look_exempt",
        tool_name: "act",
        args: { action: "look", yaw: 0.5, pitch: 0 },
        blobs: {},
        dialogue_watermark: 0,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(lookAllowed.is_error).toBe(false);
    expect(bot.entity.yaw).toBeCloseTo(0.5);

    const { result: meleeAllowed } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_melee_exempt",
        tool_name: "act",
        args: { action: "melee" },
        blobs: {},
        dialogue_watermark: 0,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    // `melee` / `shoot` / `retreat` may report a normal domain outcome, NEVER `[dialogue_interrupted]`!
    expect(JSON.stringify(meleeAllowed.parts)).not.toContain("[dialogue_interrupted]");

    const { result: shootAllowed } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_shoot_exempt",
        tool_name: "act",
        args: { action: "shoot" },
        blobs: {},
        dialogue_watermark: 0,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(JSON.stringify(shootAllowed.parts)).not.toContain("[dialogue_interrupted]");

    // 4. Distant stranger mentioning "Emily" IS relevant -> triggers checkAction!
    chatIngest.handleIncomingPlayerChat(bot, "Stranger", "Emily 等等别放方块", "chat");
    expect(store.dialogue.latestRelevantSeq).toBe(4);
    const { result: placeBlocked } = await dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "c_place_mention",
        tool_name: "act",
        args: { action: "place", target: "cobblestone", pos: { x: 1, y: 64, z: 0 } },
        blobs: {},
        dialogue_watermark: 3,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    expect(placeBlocked.is_error).toBe(true);
    expect(placeBlocked.dialogue_watermark).toBe(4);
    expect(JSON.stringify(placeBlocked.parts)).toContain("Emily 等等别放方块");

    // 5. Intimate 2-player server: even >40m away without name mention, Eric is relevant!
    const twoPlayerStore = new ObservationStore();
    const twoPlayerBot = makeFakeBot({
      players: {
        Emily: { username: "Emily", entity: { id: 1, position: new Vec3(0, 64, 0) } },
        Eric: { username: "Eric", entity: { id: 2, position: new Vec3(90, 64, 0) } },
      },
    });
    const twoPlayerIngest = new ChatIngest(twoPlayerStore, new SecretRedactor());
    twoPlayerIngest.handleIncomingPlayerChat(twoPlayerBot, "Eric", "先别拆", "chat");
    expect(twoPlayerStore.dialogue.latestRelevantSeq).toBe(1);
  });
});

it("links only fresh visible command surfaces without copying their contents", async () => {
  const store = new ObservationStore();
  store.record("open_book", { pages: ["old"] });
  const host = makeToolHost(makeFakeBot(), store, {
    sendCommandAndCapture: vi.fn(async () => {
      store.record("chat", { message: "private content" });
      store.record("open_book", { pages: ["private content"], page_count: 1 });
      store.record("open_window", { title: "private content" });
      return [];
    }),
  });
  const { result } = await dispatchMinecraftTool({
    control_revision: 1, call_id: "cmd", tool_name: "command", args: {command: "/menu"},
    blobs: {}, dialogue_watermark: 0, timeout_ms: 5000,
  }, host, dummySession, dummyCancel);
  const receipt = JSON.stringify(result.parts);
  expect(receipt).toContain("open_book");
  expect(receipt).toContain("open_window");
  expect(receipt).toContain("since_revision");
  expect(receipt).not.toContain("private content");
  const part = result.parts.find(p => p.kind === "json");
  expect(part?.value.observed_changes).toEqual([
    { revision: store.revision - 1, read: { kind: "changes", query: "open_book", since_revision: store.revision - 2, limit: 1 } },
    { revision: store.revision, read: { kind: "changes", query: "open_window", since_revision: store.revision - 1, limit: 1 } },
  ]);
});

it("does not carry command references through a world change", async () => {
  const store = new ObservationStore();
  const host = makeToolHost(makeFakeBot(), store, {
    sendCommandAndCapture: vi.fn(async () => {
      store.record("open_book", { page_count: 2 });
      store.world++;
      store.record("open_window", {});
      return ["OK"];
    }),
  });
  const { result } = await dispatchMinecraftTool({
    control_revision: 1, call_id: "cmd", tool_name: "command", args: {command: "/menu"},
    blobs: {}, dialogue_watermark: 0, timeout_ms: 5000,
  }, host, dummySession, dummyCancel);
  expect(result.parts.find(p => p.kind === "json")?.value).toEqual({ replies: ["OK"] });
});

describe("Dialogue while queued for the wire or actuator", () => {
  it("cancels a command after rate limiting and checks public privacy at dispatch", async () => {
    vi.useFakeTimers();
    try {
      const bot = makeFakeBot();
      const store = new ObservationStore();
      const redactor = new SecretRedactor();
      const ingest = new ChatIngest(store, redactor);
      const host = makeToolHost(bot, store);
      host.sendCommandAndCapture = (cmd, wait, check) =>
        sendCommandAndCapture(bot, cmd, ingest, redactor, wait, check);
      await sendChatMessage(bot, "first");
      const issue = (tool_name: string, args: Record<string, unknown>) =>
        dispatchMinecraftTool(
          {
            control_revision: 1,
            call_id: "paced",
            tool_name,
            args,
            blobs: {},
            dialogue_watermark: 0,
            timeout_ms: 5000,
          },
          host,
          dummySession,
          dummyCancel,
        );

      const command = issue("command", { command: "/home" });
      const publicMessage = issue("chat", { message: "second", confirm_public: true });
      ingest.handleIncomingPlayerChat(bot, "Eric", "change of plan", "whisper");
      await vi.advanceTimersByTimeAsync(1200);
      expect((await command).result).toMatchObject({ is_error: true, dialogue_watermark: 1 });
      expect(JSON.stringify((await publicMessage).result.parts)).toContain("whisper_privacy_guard");
      expect(bot.chat).toHaveBeenCalledTimes(1);
      expect(bot.chat).toHaveBeenCalledWith("first");
      expect(store.dialogue.checkWhisperLeakGuard().blocked).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the original watermark when the physical queue releases", async () => {
    const bot = makeFakeBot();
    const store = new ObservationStore();
    const host = makeToolHost(bot, store);
    const ingest = new ChatIngest(store, new SecretRedactor());
    let release!: () => void;
    const busy = host.getArbiter().runBrainAction(
      bot,
      "busy",
      async () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const queued = dispatchMinecraftTool(
      {
        control_revision: 1,
        call_id: "queued",
        tool_name: "act",
        args: { action: "mine", pos: { x: 1, y: 64, z: 0 } },
        blobs: {},
        dialogue_watermark: 0,
        timeout_ms: 5000,
      },
      host,
      dummySession,
      dummyCancel,
    );
    ingest.handleIncomingPlayerChat(bot, "Eric", "another place", "chat");
    release();
    await busy;
    const { result } = await queued;
    expect(result).toMatchObject({ is_error: true, dialogue_watermark: 1 });
    expect(JSON.stringify(result.parts)).toContain("not_submitted");
    expect(host.project.submit).not.toHaveBeenCalled();
    expect(host.flushPendingDialogue).toHaveBeenCalledOnce();
  });
});

it.each([0, 170])("revokes a direct hold after %i ms without asking for a spurious review", async elapsed => {
  vi.useFakeTimers();
  const { bot, store } = alignedEscort();
  const project = new WorldProject("", "test");
  const host = { ...makeToolHost(bot, store), project };
  try {
    const pending = dispatchMinecraftTool(
      { tool_name: "act", control_revision: 1, call_id: "guard", timeout_ms: 3500,
        args: { action: "shield", player: "Morgan", entity_id: 4 } },
      host, dummySession, dummyCancel,
    );
    if (elapsed) {
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(bot.activateItem).toHaveBeenCalledOnce();
      store.combat.recordShieldSignal("sound");
    }
    host.getArbiter().stopAll(bot);
    await vi.advanceTimersByTimeAsync(3000);
    const { result } = await pending;
    expect(result.is_error).toBe(true);
    expect(JSON.stringify(result.parts)).not.toContain("update_project");
    expect(project.pendingEffects()).toHaveLength(0);
    if (elapsed) {
      expect(result.parts.find(p => p.kind === "json")?.value).toMatchObject({
        effect: "partial", shield_blocked: true, shield_raised: true, aligned: true,
      });
      expect(project.summary().recent).toMatchObject([{ effect: "partial" }]);
    } else {
      expect(bot.activateItem).not.toHaveBeenCalled();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("reviews injuries and attacks together without extending live danger", async () => {
  const store = new ObservationStore();
  const bot = makeFakeBot();
  Object.assign(bot, { findBlock: () => null, findBlocks: () => [], registry: getMinecraftRegistry(null) });
  const host = makeToolHost(bot, store);
  const atMs = Date.now() - 15_000;
  const targetRef = store.entityRef(46, "source")!;
  store.combat.recordCompanionAttack({
    atMs, playerUsername: "Alex", attackerName: "stray", attackerRef: targetRef,
    attackerEntityId: 46, playerPos: null,
  });
  store.combat.recordDamageDealt({ targetRef, target: "stray", targetId: 46, atMs: atMs + 500, via: "direct" });
  const status = await dispatchMinecraftTool(
    { tool_name: "server_status", control_revision: 1, call_id: "review", args: {}, timeout_ms: 1500 },
    host, dummySession, dummyCancel,
  );
  expect(status.result.is_error).toBe(false);
  const report = status.result.parts.find(p => p.kind === "json")?.value;
  expect(report).toMatchObject({
    recent_player_damage: [{ player: "Alex", at_ms: atMs, source_ref: targetRef }],
    recent_combat: [{ target_ref: targetRef, direct_hits: 1 }],
  });
  expect(report).not.toHaveProperty("companion_under_attack");
});

it("reports earlier autonomous hits even when the requested strike is too late", async () => {
  const bot = makeFakeBot();
  const store = new ObservationStore();
  const host = makeToolHost(bot, store);
  const atMs = Date.now() - 7200;
  const targetRef = store.entityRef(84, "first")!;
  store.combat.recordDamageDealt({ targetRef, target: "zombie", targetId: 84, via: "direct", atMs });
  store.combat.recordDeath({}, targetRef, atMs + 25);
  const attack = async () =>
    (
      await dispatchMinecraftTool(
        {
          tool_name: "act",
          control_revision: 1,
          call_id: "attack",
          args: { action: "melee", entity_id: 84 },
          timeout_ms: 1500,
        },
        host,
        dummySession,
        dummyCancel,
      )
    ).result;
  const result = await attack();
  expect(result.is_error).toBe(true);
  expect(result.parts.find((p) => p.kind === "json")?.value).toMatchObject({
    effect: "not_submitted",
    recent_combat: [{ entity_id: 84, hits_by_you: 1, death_observed_at_ms: atMs + 25 }],
  });
  expect(JSON.stringify(result.parts)).toContain("death observed");
  bot.entities[84] = { ...bot.entity, id: 84, uuid: "second", isValid: false };
  expect(JSON.stringify((await attack()).parts)).not.toContain("recent_combat");
});

describe("Combat identity across the Brain queue", () => {
  function combatQueue() {
    const bot = makeFakeBot();
    const store = new ObservationStore();
    const host = makeToolHost(bot, store);
    const spawn = (id: number, uuid: string, distance: number) => {
      const target = {
        ...bot.entity,
        id,
        uuid,
        name: "zombie",
        isValid: true,
        position: new Vec3(distance, 64, 0),
      };
      bot.entities[id] = target;
      const targetRef = store.entityRef(id, uuid)!;
      store.combat.recordDamageDealt({
        targetRef,
        targetId: id,
        target: target.name,
        atMs: Date.now() - 500,
        via: "direct",
      });
      return targetRef;
    };
    const attack = async (args: Record<string, unknown>) => {
      const { result } = await dispatchMinecraftTool(
        { tool_name: "act", control_revision: 1, call_id: "strike", args, timeout_ms: 1500 },
        host,
        dummySession,
        dummyCancel,
      );
      return result.parts.find((p) => p.kind === "json")?.value;
    };
    let release!: () => void;
    const busy = host.getArbiter().runBrainAction(
      bot,
      "busy",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    return {
      bot,
      store,
      spawn,
      attack,
      finish: () => {
        release();
        return busy;
      },
    };
  }

  it("keeps a name bound to the original opponent when another moves closer", async () => {
    const { spawn, attack, finish } = combatQueue();
    const ref = spawn(10, "one", 7);
    const result = attack({ action: "shoot", target: "zombie" });
    spawn(11, "two", 3);
    await finish();
    expect(await result).toMatchObject({
      entity_id: 10,
      target_ref: ref,
      recent_combat: [{ target_ref: ref }],
    });
  });

  it.each(["shoot", "melee"])(
    "does not redirect queued %s on ID reuse or rewrite the original evidence",
    async (action) => {
      const { bot, spawn, attack, finish } = combatQueue();
      const ref = spawn(10, "one", 4);
      const result = attack({ action, entity_id: 10 });
      spawn(10, "two", 4);
      await finish();
      expect(await result).toMatchObject({
        effect: "not_submitted",
        recent_combat: [{ target_ref: ref }],
      });
      expect(bot.look).not.toHaveBeenCalled();
    },
  );

  it.each([
    { action: "consume", target: "potion" },
    { action: "use", slot: 36 },
    { action: "use" },
  ])("drops a queued $action if the selected bottle changes", async args => {
    const { bot, attack: request, finish } = combatQueue();
    const contents = { potionId: "healing" };
    const bottle = { name: "potion", slot: 36, count: 1, components: [{ type: "potion_contents", data: contents }] };
    Object.assign(bot.inventory, { items: () => [bottle] });
    Object.assign(bot.inventory.slots, { 36: bottle });
    const activateItem = vi.fn(() => { bottle.count--; });
    const equip = vi.fn(async () => {});
    Object.assign(bot, { heldItem: bottle, activateItem, equip });
    const queued = request(args);
    await new Promise(resolve => setImmediate(resolve));
    contents.potionId = "harming";
    await finish();
    expect(await queued).toMatchObject({ effect: "not_submitted" });
    expect(equip).not.toHaveBeenCalled();
    expect(activateItem).not.toHaveBeenCalled();
  });

  it.each(["interact", "mount", "hunt", "look"])(
    "does not direct a queued %s at a later spawn in the same object",
    async (action) => {
      const { store, bot, spawn, attack, finish } = combatQueue();
      spawn(10, "one", 2);
      const ready = vi.fn();
      Object.assign(bot, { mount: ready, activateEntity: ready, attack: ready });
      const result = attack({ action, entity_id: 10 });
      store.trackedEntities.set(10, 42);
      await finish();
      const evidence = await result;
      expect(bot.look).not.toHaveBeenCalled();
      expect(ready).not.toHaveBeenCalled();
      expect(evidence).toMatchObject({ effect: "not_submitted" });
      expect(evidence).not.toHaveProperty("recent_combat");
    },
  );

  it("never binds a missing target to a later arrival", async () => {
    const { spawn, attack, finish } = combatQueue();
    const result = attack({ action: "shoot", target: "zombie" });
    spawn(12, "two", 5);
    await finish();
    const evidence = await result;
    expect(evidence).toMatchObject({ effect: "not_submitted" });
    expect(evidence).not.toHaveProperty("recent_combat");
    expect(evidence).not.toHaveProperty("entity_id");
  });

  it("withholds ambiguous history even when a reused ID fell outside the latest target summaries", async () => {
    const { bot, spawn, attack, finish } = combatQueue();
    spawn(10, "first", 7);
    for (let i = 20; i < 32; i++) spawn(i, String(i), 6);
    spawn(10, "second", 5);
    delete bot.entities[10];
    await finish();
    const result = await attack({ action: "melee", entity_id: 10 });
    expect(result).toMatchObject({ effect: "not_submitted" });
    expect(result).not.toHaveProperty("recent_combat");
  });
});
