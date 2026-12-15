import { describe, expect, it, vi } from "vitest";
import type { Bot } from "mineflayer";

import {
  formatBubbleCommand,
  serverSupportsThoughtBubble,
  ThoughtBubbleController,
  translateAmbientActivity,
  translateBrainActivity,
} from "../src/interface/thought_bubble.js";
import { ObservationStore } from "../src/observation/record/store.js";

function makeFakeStore(commands: string[]): ObservationStore {
  return {
    getAvailableCommands: () => ({ commands, totalCount: commands.length }),
  } as unknown as ObservationStore;
}

function makeFakeBot() {
  const sent: string[] = [];
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    chat: (msg: string) => {
      sent.push(msg);
    },
  } as unknown as Bot;
  return { bot, sent };
}

describe("Overhead ThoughtBubbleController & lively phrasing", () => {
  it("auto-detects om-bubble from Brigadier declare_commands and stays silent when absent", () => {
    const unsupported = makeFakeStore(["help", "msg <targets> <message>"]);
    const supported = makeFakeStore(["help", "om-bubble set <stage> <text>", "om-bubble clear"]);
    const namespaced = makeFakeStore(["om-thought-bubble:om-bubble set <stage> <text>"]);

    expect(serverSupportsThoughtBubble(unsupported)).toBe(false);
    expect(serverSupportsThoughtBubble(supported)).toBe(true);
    expect(serverSupportsThoughtBubble(namespaced)).toBe(true);

    const { bot, sent } = makeFakeBot();
    const ctrl = new ThoughtBubbleController({
      getBot: () => bot,
      getStore: () => unsupported,
      isAuthInProgress: () => false,
      keepaliveMs: 0,
      thinkingRotateMs: 0,
    });
    ctrl.onBrainActivity({ phase: "thinking", turn_id: 1, timestamp_ms: 1000 });
    ctrl.onAmbientUpdate("build_step", {
      name: "house",
      placed: 80,
      total: 100,
      complete: false,
    } as never);
    expect(sent).toEqual([]);
    ctrl.reset();
  });

  it("translates Brain activities into lively non-debug Chinese copy and unwraps om-call exec", () => {
    expect(
      translateBrainActivity({ phase: "thinking", turn_id: 1, timestamp_ms: 1000 }, "酝酿主意"),
    ).toEqual({ stage: "thinking", title: "酝酿主意" });

    expect(
      translateBrainActivity(
        {
          phase: "tool_running",
          tool_name: "ext_workspace_ws__exec",
          tool_hint: "om-call minecraft design_blueprint dry_run",
          timestamp_ms: 1000,
        },
        "酝酿主意",
      ),
    ).toEqual({ stage: "design", title: "勾画草图", detail: "试编蓝图与剖面" });

    expect(
      translateBrainActivity(
        {
          phase: "tool_running",
          tool_name: "ext_workspace_ws__exec",
          tool_hint: "bg:om-call minecraft query entities",
          timestamp_ms: 1000,
        },
        "酝酿主意",
      ),
    ).toEqual({ stage: "script", title: "布置哨兵", detail: "开启后台巡察" });

    expect(
      translateBrainActivity(
        {
          phase: "tool_running",
          tool_name: "ext_workspace_ws__exec",
          tool_hint: "python3 mc_toolkit.py",
          timestamp_ms: 1000,
        },
        "酝酿主意",
      ),
    ).toEqual({ stage: "design", title: "精细推演", detail: "校核动线与结构" });

    expect(
      translateBrainActivity(
        {
          phase: "tool_running",
          tool_name: "read_skill",
          tool_hint: "minecraft-ops/references/building-and-architecture.md",
          timestamp_ms: 1000,
        },
        "酝酿主意",
      ),
    ).toEqual({ stage: "observe", title: "翻阅手札", detail: "建筑工艺篇" });

    expect(
      translateBrainActivity(
        {
          phase: "tool_running",
          tool_name: "ext_embodied_b_minecraft__query",
          tool_hint: "volume",
          timestamp_ms: 1000,
        },
        "酝酿主意",
      ),
    ).toEqual({ stage: "observe", title: "扫描三维地形", detail: "细看方块与采光" });
  });

  it("renders minimal ambient capsules only for real Cerebellum work and stays blank on idle", () => {
    expect(translateAmbientActivity("hold_position", null)).toBeNull();
    expect(translateAmbientActivity("idle", null)).toBeNull();
    expect(translateAmbientActivity("brain:craft:0", null)).toBeNull();
    expect(translateAmbientActivity("friendly_wave", null)).toBeNull();

    expect(
      translateAmbientActivity("build_step", {
        name: "cottage",
        placed: 68,
        total: 165,
        complete: false,
      } as never),
    ).toEqual({ stage: "ambient", title: "❖ 砌筑中 · 68/165" });

    expect(translateAmbientActivity("mine_ore", null)).toEqual({
      stage: "ambient",
      title: "⛏ 探矿采掘",
    });
    expect(translateAmbientActivity("follow_player", null)).toEqual({
      stage: "ambient",
      title: "» 结伴同行",
    });
    expect(translateAmbientActivity("kite_hostile", null)).toEqual({
      stage: "ambient",
      title: "⚔ 临阵周旋",
    });
  });

  it("enforces Brain > Ambient > Hidden priority, immediate clear on outgoing chat, and tag sanitization", () => {
    let clock = 10_000;
    const { bot, sent } = makeFakeBot();
    const store = makeFakeStore(["om-bubble set <stage> <text>", "om-bubble clear"]);
    const ctrl = new ThoughtBubbleController({
      getBot: () => bot,
      getStore: () => store,
      isAuthInProgress: () => false,
      nowMs: () => clock,
      minEmitIntervalMs: 300,
      keepaliveMs: 0,
      thinkingRotateMs: 0,
    });

    // Ambient starts when Brain is idle.
    ctrl.onAmbientUpdate("mine_ore", null);
    expect(sent).toEqual(["/om-bubble set ambient ⛏ 探矿采掘"]);

    // Brain wakes up -> takes precedence over ambient.
    clock += 500;
    ctrl.onBrainActivity({ phase: "thinking", turn_id: 2, timestamp_ms: clock });
    expect(sent.at(-1)).toMatch(/^\/om-bubble set thinking /);

    // Ambient updates while Brain is active must NOT overwrite Brain bubble.
    clock += 500;
    ctrl.onAmbientUpdate("follow_player", null);
    expect(sent).toHaveLength(2);

    // Outgoing chat clears immediately and hushes stale thinking/responding briefly.
    ctrl.onOutgoingChat();
    expect(sent.at(-1)).toBe("/om-bubble clear");

    // When Brain ends -> falls back cleanly to latest ambient pill (`follow_player`).
    clock += 1000;
    ctrl.onBrainActivity({ phase: "idle", timestamp_ms: clock });
    expect(sent.at(-1)).toBe("/om-bubble set ambient » 结伴同行");

    // When Cerebellum goes idle -> clears bubble.
    clock += 500;
    ctrl.onAmbientUpdate("hold_position", null);
    expect(sent.at(-1)).toBe("/om-bubble clear");

    // Sanitizer strips MiniMessage brackets, pipes, and newlines.
    expect(
      formatBubbleCommand({
        stage: "observe",
        title: "<red>bad|title\nline2",
        detail: "<b>ok</b> | detail",
      }),
    ).toBe("/om-bubble set observe red bad title line2 | b ok /b detail");

    ctrl.reset();
  });

  it("throttles rapid bursts with trailing coalescing and never emits during auth handshake", () => {
    vi.useFakeTimers();
    try {
      let clock = 20_000;
      let authInProgress = true;
      const { bot, sent } = makeFakeBot();
      const store = makeFakeStore(["om-bubble set <stage> <text>"]);
      const ctrl = new ThoughtBubbleController({
        getBot: () => bot,
        getStore: () => store,
        isAuthInProgress: () => authInProgress,
        nowMs: () => clock,
        minEmitIntervalMs: 400,
        keepaliveMs: 0,
        thinkingRotateMs: 0,
      });

      ctrl.onBrainActivity({ phase: "thinking", turn_id: 3, timestamp_ms: clock });
      expect(sent).toEqual([]);

      // Even immediately after auth finishes, post-auth grace keeps /om-bubble silent to avoid AuthMe fast-command kicks.
      authInProgress = false;
      ctrl.onBrainActivity({
        phase: "tool_running",
        turn_id: 3,
        tool_name: "ext_embodied_b_minecraft__query",
        tool_hint: "terrain",
        timestamp_ms: clock,
      });
      expect(sent).toEqual([]);

      // Once the 3.5s post-auth grace elapses, the deferred bubble flushes cleanly.
      clock += 3_600;
      vi.advanceTimersByTime(3_600);
      expect(sent).toEqual(["/om-bubble set observe 端详地势 | 打量四周起伏"]);

      // Burst 100ms later -> deferred until throttle window completes with latest state.
      clock += 100;
      ctrl.onBrainActivity({
        phase: "tool_running",
        turn_id: 3,
        tool_name: "ext_embodied_b_minecraft__materials",
        timestamp_ms: clock,
      });
      expect(sent).toHaveLength(1);

      clock += 350;
      vi.advanceTimersByTime(350);
      expect(sent).toEqual([
        "/om-bubble set observe 端详地势 | 打量四周起伏",
        "/om-bubble set design 盘点建材 | 核算物料缺口",
      ]);
      ctrl.reset();
    } finally {
      vi.useRealTimers();
    }
  });
});
