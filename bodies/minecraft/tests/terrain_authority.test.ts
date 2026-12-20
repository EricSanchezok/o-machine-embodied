import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Vec3 } from "vec3";
import { WorldProject } from "../src/interface/project.js";
import { BlueprintBuilder } from "../src/action/skills/building/building.js";
import { ObservationStore } from "../src/observation/record/store.js";
import type { ActivityParams } from "../src/shared/activity.js";
import { ActionAttempt } from "../src/action/evidence.js";
import { executeScaffoldClear, scaffoldCoordKey } from "../src/action/skills/building/scaffolding.js";
import { UnreachableBlocks } from "../src/action/reachability.js";
import { executeFallCushion } from "../src/action/skills/combat/cushion.js";
import { guardedDig } from "../src/action/removal.js";
import { mayReclaim, withTerrainAction, withTerrainRole, writeTerrain } from "../src/action/terrain.js";
import { createFakeBot } from "./fixtures/world.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const never = () => false;
const a = new Vec3(2, 64, 0);
const b = a.offset(1, 0, 0);
const c = b.offset(1, 0, 0);

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mc-grants-"));
  dirs.push(dir);
  const bot = createFakeBot({
    invItems: [
      { name: "dirt", count: 8, slot: 9 },
      { name: "torch", count: 3 },
    ],
  });
  const store = new ObservationStore();
  const plan = new BlueprintBuilder();
  let task: ActivityParams = { activity: "follow", partner: "Lee" };
  let revision = 0;
  const open = () => {
    const project = new WorldProject(dir, "mine", () => task);
    project.open(bot, "local", store, plan);
    return project;
  };
  let work = open();
  const assign = (extra: ActivityParams = {}) => {
    const ongoing = task;
    task = { activity: "follow", partner: "Lee", ...extra };
    work.terrain!.grants.accept(task, ongoing);
  };
  const change = (pos: Vec3, name: string, properties = {}) => {
    const before = bot.blockAt(pos)!.name;
    bot.__setBlock(pos.x, pos.y, pos.z, name, 15, 0, properties);
    work.terrain!.observe(pos, before, name);
    store.markBlockReplacement(pos, ++revision);
  };
  const debit = () => {
    const item = bot.heldItem!;
    item.count--;
    store.inventory.confirmPlayerSlot(item.slot, {
      name: item.name,
      count: item.count,
      is_custom: false,
    });
  };
  const placeDirt = (pos: Vec3) => {
    change(pos, "dirt");
    debit();
  };
  const run = <T,>(execute: () => T) =>
    withTerrainAction(bot, { autonomous: true, cancelled: never }, execute);
  const place = (pos: Vec3, submit = () => placeDirt(pos), beforeWrite?: () => void) =>
    run(() =>
      withTerrainRole("passage", () =>
        writeTerrain(
          bot,
          {
            pos,
            item: "dirt",
            expected: "dirt",
            cancelled: never,
            beforeWrite,
          },
          async () => submit(),
        ),
      ),
    );
  const report = () => work.summary().terrain!;
  return {
    bot,
    dir,
    store,
    run,
    place,
    debit,
    placeDirt,
    change,
    assign,
    report,
    get work() {
      return work;
    },
    reload() {
      work.flushSync();
      work = open();
    },
    owned: (pos: Vec3) => run(() => mayReclaim(bot, pos, "dirt")),
  };
}

const grant = { materials: ["dirt"], max_placements: 2 };

describe("terrain and recovery authority", () => {
  it("separates protection, reserves, access, lighting and passage at the actual write", async () => {
    const f = fixture();
    const write = vi.fn();
    await expect(f.place(a, write)).rejects.toThrow(/allowance/);
    f.assign({ temporary_passage: grant, protected: [a] });
    await expect(f.place(a, write)).rejects.toThrow(/protected/);
    f.assign({ temporary_passage: grant, reserve: { dirt: 8 } });
    await expect(f.place(b, write)).rejects.toThrow(/unreserved/);
    f.assign({ temporary_passage: grant });
    f.change(c, "stone");
    f.bot.dig = write;
    await expect(
      f.run(() => withTerrainRole("access", () => guardedDig(f.bot, f.bot.blockAt(c)!, never))),
    ).rejects.toThrow(/excavation/);
    await expect(
      f.run(() =>
        withTerrainRole("lighting", () =>
          writeTerrain(
            f.bot,
            {
              pos: b,
              item: "torch",
              expected: "torch",
              cancelled: never,
            },
            write,
          ),
        ),
      ),
    ).rejects.toThrow(/mining_supplies/);
    expect(write).not.toHaveBeenCalled();
    const task = { excavation: { center: c, radius: 3, materials: ["stone"], max_removals: 1 } };
    f.assign(task);
    f.bot.dig = async () => f.change(c, "air");
    await f.run(() => withTerrainRole("access", () => guardedDig(f.bot, f.bot.blockAt(c)!, never)));
    expect(f.report().grants.at(-1)).toMatchObject({ purpose: "excavation", used: 1 });
  });

  it("scopes the primary target and separately authorized access steps independently", async () => {
    const f = fixture();
    f.assign({ target: c, temporary_passage: grant, protected: [b] });
    await f.place(a);
    expect(f.owned(a)).toBe(true);
    await expect(f.place(b)).rejects.toThrow(/protected/);
    expect(f.report().grants[0]).toMatchObject({ used: 1, reserved: 0 });
  });

  it("counts one verified and one uncertain step through retries, review and restart", async () => {
    const f = fixture();
    f.assign({ temporary_passage: grant });
    await expect(
      f.place(
        a,
        () => {},
        () => {
          throw new Error("not sent");
        },
      ),
    ).rejects.toThrow(/not sent/);
    await f.place(a);
    expect(f.owned(a)).toBe(true);
    await f.place(b, () => {});
    const first = f.report();
    expect(first.grants[0]).toMatchObject({ reserved: 1, used: 1, limit: 2 });
    f.assign({ temporary_passage: { ...grant, max_placements: 5 } });
    await expect(f.place(c)).rejects.toThrow(/allowance/);
    f.reload();
    expect(f.owned(a)).toBe(false);
    f.assign({ temporary_passage: grant });
    await expect(f.place(c)).rejects.toThrow(/allowance/);
    f.assign({ temporary_passage: { ...grant, reference: first.grants[0]!.reference } });
    await expect(f.place(c)).rejects.toThrow(/allowance/);
    f.change(b, "dirt");
    expect(f.report().grants[0]).toMatchObject({ used: 2, reserved: 0 });
    expect(f.owned(b)).toBe(false);
    f.assign({
      temporary_passage: { ...grant, reference: first.grants[0]!.reference, max_placements: 3 },
    });
    await f.place(c);
    expect(f.report().grants[0]).toMatchObject({ used: 3, reserved: 0 });
  });

  it.each([
    "one echo",
    "no debit",
    "other slot",
    "different state",
    "extra change",
    "revoked",
    "after settlement",
  ])("requires one placement and a matching server debit for automatic cleanup (%s)", async (state) => {
    vi.useFakeTimers();
    const f = fixture();
    f.assign({ temporary_passage: grant });
    const result = f.place(a, () => {
      f.change(a, "dirt", { variant: 1 });
      setTimeout(() => {
        f.change(a, "dirt", { variant: state === "different state" ? 2 : 1 });
        if (state === "extra change") f.change(a, "dirt", { variant: 1 });
        if (state === "revoked") f.work.terrain!.revoke();
        if (state === "other slot")
          f.store.inventory.confirmPlayerSlot(10, { name: "dirt", count: 7, is_custom: false });
        else if (state !== "no debit") f.debit();
      }, 40);
    });
    await vi.advanceTimersByTimeAsync(350);
    await result;
    if (state === "after settlement") {
      expect(f.owned(a)).toBe(true);
      f.change(a, "dirt", { variant: 1 });
    }
    expect(f.owned(a)).toBe(state === "one echo");
    expect(f.report().grants[0]).toMatchObject({ used: 1, reserved: 0 });
  });

  it.each([
    "clicked face",
    "other face",
    "placed then echoed",
    "extra echo",
    "missing debit",
    "replaced",
    "rejected",
  ])("keeps prior authority only across a verified placement on that support (%s)", async (state) => {
    vi.useFakeTimers();
    const f = fixture();
    f.assign({ temporary_passage: grant });
    await f.place(a);
    const write = f.run(() =>
      withTerrainRole("passage", () =>
        writeTerrain(
          f.bot,
          {
            pos: b,
            support: state === "other face" ? c : a,
            item: "dirt",
            expected: "dirt",
            cancelled: never,
          },
          async () => {
            if (state === "placed then echoed") f.change(b, "dirt");
            if (state === "replaced") f.change(a, "air");
            f.change(a, "dirt");
            expect(f.owned(a)).toBe(false);
            if (state === "extra echo") f.change(a, "dirt");
            if (state !== "placed then echoed" && state !== "rejected") f.change(b, "dirt");
            if (state !== "missing debit") f.debit();
          },
        ),
      ),
    );
    await vi.advanceTimersByTimeAsync(450);
    await write;
    expect(f.owned(a)).toBe(state === "clicked face");
    expect(f.owned(b)).toBe(state !== "missing debit" && state !== "rejected");
    expect(f.report().grants[0]).toMatchObject({ used: state === "rejected" ? 1 : 2 });
  });

  it.each(["old coordinate", "same material", "reconnected", "shared", "floor removed", "owned"])(
    "requires a live scaffold receipt and safe footing at removal (%s)",
    async (state) => {
      const f = fixture();
      const scaffoldCells = new Set([scaffoldCoordKey(a)]);
      const build = <T,>(op: () => T) =>
        withTerrainAction(f.bot, { role: "blueprint", cancelled: never }, op);
      if (state === "old coordinate") f.change(a, "dirt");
      else
        await build(() =>
          withTerrainRole("scaffold", () =>
            writeTerrain(f.bot, { pos: a, item: "dirt", expected: "dirt", cancelled: never }, async () =>
              f.placeDirt(a),
            ),
          ),
        );
      if (state === "same material") f.change(a, "dirt");
      if (state === "reconnected") f.reload();
      f.bot.entity.position = a.offset(0.5, 1, 0.5);
      f.bot.entity.onGround = true;
      f.bot.entities[1] = f.bot.entity;
      const dig = vi.fn(async () => {
        f.change(a, "air");
        f.bot.entity.position = a.offset(0.5, 0, 0.5);
      });
      Object.assign(f.bot, {
        dig,
        tool: {
          equipForBlock: async () => {
            if (state === "floor removed") f.change(a.offset(0, -1, 0), "air");
            if (state === "shared") f.bot.entities[2] = { ...f.bot.entity, id: 2 };
          },
        },
      });
      const result = await build(() =>
        executeScaffoldClear(f.bot, {
          scaffoldCells,
          unreachable: new UnreachableBlocks(),
          isCancelled: never,
        }),
      );
      const owned = state === "owned";
      expect(dig).toHaveBeenCalledTimes(owned ? 1 : 0);
      expect(result.ok).toBe(owned);
      expect(scaffoldCells.size).toBe(owned ? 0 : 1);
    },
  );

  it.each(["settled", "airborne", "blocked"])(
    "never skips a level during a scaffold descent (%s)",
    async (state) => {
      vi.useFakeTimers();
      const f = fixture();
      const build = <T,>(run: () => T) =>
        withTerrainAction(f.bot, { role: "blueprint", cancelled: never }, run);
      const cells = [a, a.offset(0, 1, 0), a.offset(0, 2, 0)];
      for (const pos of cells)
        await build(() =>
          withTerrainRole("scaffold", () =>
            writeTerrain(f.bot, { pos, item: "dirt", expected: "dirt", cancelled: never }, async () =>
              f.placeDirt(pos),
            ),
          ),
        );
      const top = cells[2]!;
      if (state === "blocked") f.change(top, "dirt");
      const self = f.bot.entity;
      self.position = top.offset(0.5, 1, 0.5);
      self.onGround = true;
      const order: number[] = [];
      f.bot.dig = async (block) => {
        const pos = block.position;
        order.push(pos.y);
        f.change(pos, "air");
        self.onGround = false;
        if (state === "settled")
          setTimeout(() => {
            self.position = pos.offset(0.5, 0, 0.5);
            self.onGround = true;
          }, 160);
      };
      const scaffoldCells = new Set(cells.map(scaffoldCoordKey));
      const work = build(() =>
        executeScaffoldClear(f.bot, {
          scaffoldCells,
          unreachable: new UnreachableBlocks(),
          isCancelled: never,
        }),
      );
      await vi.advanceTimersByTimeAsync(120);
      expect(order).toEqual(state === "blocked" ? [] : [top.y]);
      await vi.advanceTimersByTimeAsync(1_000);
      await work;
      expect(order).toEqual(state === "settled" ? [66, 65, 64] : state === "blocked" ? [] : [66]);
      expect(scaffoldCells.size).toBe(3 - order.length);
    },
  );

  it("does not refund cleanup or remove occupied and replaced supports", async () => {
    const f = fixture();
    f.assign({ temporary_passage: grant });
    await f.place(a);
    await f.place(b);
    f.bot.entities[2] = { position: a.offset(0.5, 1, 0.5), isValid: true } as any;
    expect(f.owned(a)).toBe(false);
    delete f.bot.entities[2];
    expect(f.owned(a)).toBe(true);
    f.change(b, "dirt");
    expect(f.owned(b)).toBe(false);
    f.bot.dig = async () => f.change(a, "air");
    await f.run(() => withTerrainRole("cleanup", () => guardedDig(f.bot, f.bot.blockAt(a)!, never)));
    expect(f.report().counts).toMatchObject({ restored: 1, temporary: 1 });
    await expect(f.place(c)).rejects.toThrow(/allowance/);
  });

  it("waits across the server's correction of a predicted dig and commits one final result", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.change(a, "iron_ore");
    const op = { action: "mine" as const, target: "iron_ore", pos: a };
    let delivered = false;
    f.bot.dig = async () => {
      f.bot.__setBlock(a.x, a.y, a.z, "air");
      f.work.terrain!.observe(a, "iron_ore", "air", false);
      f.change(a, "iron_ore");
      setTimeout(() => {
        delivered = true;
        f.change(a, "air");
      }, 45);
    };
    const result = withTerrainAction(f.bot, { operation: op, cancelled: never }, () =>
      guardedDig(f.bot, f.bot.blockAt(a)!, never),
    );
    await vi.advanceTimersByTimeAsync(40);
    expect(delivered).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    await result;
    expect(delivered).toBe(true);
    expect(f.work.terrain!.conflicts(a)).toBeUndefined();
    expect(f.report().changes).toEqual([]);
    expect(f.owned(a)).toBe(false);
  });

  it("never treats a locally predicted dig as proof or releases its allowance on a timer", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.change(a, "stone");
    f.assign({ excavation: { center: a, radius: 2, materials: ["stone"], max_removals: 1 } });
    f.bot.dig = async () => {
      f.bot.__setBlock(a.x, a.y, a.z, "air");
      f.work.terrain!.observe(a, "stone", "air", false);
    };
    const pending = expect(
      f.run(() => withTerrainRole("access", () => guardedDig(f.bot, f.bot.blockAt(a)!, never))),
    ).rejects.toThrow(/server evidence/);
    await vi.advanceTimersByTimeAsync(1_500);
    await pending;
    expect(f.report().counts).toEqual({ unknown: 1 });
    expect(f.report().grants[0]).toMatchObject({ used: 0, reserved: 1 });
    expect(f.work.terrain!.conflicts(a)).toBeTruthy();
    f.change(a, "air");
    expect(f.report().grants[0]).toMatchObject({ used: 1, reserved: 0 });
    expect(f.report().changes[0]?.status).toBe("missing_material");
  });

  it("retains original shape and dependents until exact repair across tasks", async () => {
    const f = fixture();
    const torch = a.offset(0, 1, 0);
    f.change(a, "oak_stairs", { facing: "west", half: "top" });
    f.change(torch, "torch");
    const op = { action: "mine" as const, mode: "clear", pos: a };
    const attempt = new ActionAttempt(op, (p, id) => f.work.submit(f.bot, p, undefined, id));
    await attempt.run(() =>
      withTerrainAction(
        f.bot,
        { attempt: attempt.id, operation: op, cancelled: never, submit: () => attempt.submit(never) },
        async () => {
          await writeTerrain(
            f.bot,
            { pos: a, dependents: [torch], expected: "air", cancelled: never },
            async () => {
              const file = path.join(f.dir, readdirSync(f.dir)[0]!);
              const checkpoint = JSON.parse(readFileSync(file, "utf8"));
              expect(checkpoint.pending).toMatchObject([{ attempt_id: attempt.id }]);
              expect(checkpoint.terrain.cells["2,64,0"].pending.before.name).toBe("oak_stairs");
              expect(checkpoint.terrain.cells["2,65,0"].pending.before.name).toBe("torch");
              f.change(a, "air");
              f.change(torch, "air");
            },
          );
          return { ok: true, summary: "Two cells changed" };
        },
      ),
    );
    f.assign({ activity: "guard", partner: "Sam" });
    const report = f.report();
    expect(report.changes).toHaveLength(2);
    expect(report.changes[0]).toMatchObject({
      before: { properties: { facing: "west" } },
      attempt: attempt.id,
    });
    expect(report.changes[1]).toMatchObject({ support: "2,64,0", status: "open" });
    f.change(a, "oak_stairs", { facing: "east", half: "top" });
    expect(f.report().total).toBe(2);
    f.change(a, "oak_stairs", { facing: "west", half: "top" });
    expect(f.report().total).toBe(1);
    // Revisit every member after the support itself was initially restored.
    f.change(a, "oak_stairs", { facing: "east", half: "top" });
    expect(f.report().changes.find((c) => c.cell === "2,64,0")?.status).toBe("changed_elsewhere");
    f.change(a, "oak_stairs", { facing: "west", half: "top" });
    f.change(torch, "torch");
    expect(f.report().total).toBe(0);
  });
});

describe("emergency landing", () => {
  it.each(["settled", "stopped", "miss", "interrupted", "replaced", "shared", "recovered"])(
    "waits for eye reach and never collects an unverified source (%s)",
    async (state) => {
      vi.useFakeTimers();
      const f = fixture();
      const { bot } = f;
      const hand = bot.heldItem!;
      const hold = (name: string) => {
        Object.assign(hand, { name, count: 1 });
        f.store.inventory.confirmPlayerSlot(hand.slot, { name, count: 1, is_custom: false });
      };
      hold("water_bucket");
      bot.entity.position = a.offset(0.5, 4, 0.5);
      bot.entity.velocity = new Vec3(0, -0.8, 0);
      bot.entity.onGround = false;
      let cancelled = false;
      const stopped = () => cancelled;
      const use = vi.fn(() => {
        if (state === "miss") return;
        if (hand.name === "bucket") {
          f.change(a, "air");
          hold("water_bucket");
          return;
        }
        f.change(a, "water");
        hold("bucket");
        setTimeout(() => {
          if (state === "interrupted") cancelled = true;
          if (state === "replaced") f.change(a, "water");
          bot.entity.position = a.offset(0.5, 0, 0.5);
          bot.entity.onGround = true;
          if (state === "shared") bot.entities[9] = { ...bot.entity, id: 9 };
        }, 100);
      });
      bot.activateItem = use;
      const result = withTerrainAction(bot, { role: "cushion", cancelled: stopped }, () =>
        executeFallCushion(bot, "water_bucket", stopped),
      );
      await vi.advanceTimersByTimeAsync(60);
      expect(use).not.toHaveBeenCalled();
      if (state === "stopped") cancelled = true;
      if (state === "settled") bot.entity.onGround = true;
      bot.entity.position = a.offset(0.5, 2, 0.5);
      await vi.advanceTimersByTimeAsync(1_500);
      await result;
      const before = state === "settled" || state === "stopped";
      expect(use).toHaveBeenCalledTimes(before ? 0 : state === "recovered" ? 2 : 1);
      expect(bot.blockAt(a)?.name).toBe(
        before || state === "recovered" || state === "miss" ? "air" : "water",
      );
      if (state === "miss") expect(f.report().counts).toEqual({ unknown: 1 });
      if (state === "recovered") expect(f.report().counts).toEqual({ restored: 1 });
    },
  );
});

describe("write-ahead evidence", () => {
  it("leaves no crash-time reservation when the action is rejected at submission", async () => {
    const f = fixture();
    f.assign({ temporary_passage: grant });
    f.work.update("Before submission");
    f.work.flushSync();
    const file = path.join(f.dir, readdirSync(f.dir)[0]!);
    const write = vi.fn();
    await expect(
      f.place(a, write, () => {
        throw new Error("Superseded");
      }),
    ).rejects.toThrow(/Superseded/);
    expect(write).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    expect(persisted.pending).toEqual([]);
    expect(persisted.terrain.cells).toEqual({});
    expect(persisted.terrain.grants[0].reserved).toBe(0);
  });

  it("refuses before the packet when the reservation cannot reach disk", async () => {
    const f = fixture();
    f.assign({ temporary_passage: grant });
    const write = vi.fn();
    rmSync(f.dir, { recursive: true });
    writeFileSync(f.dir, "not a directory");
    await expect(f.place(a, write)).rejects.toThrow(/storage/);
    expect(write).not.toHaveBeenCalled();
    expect(f.report().grants[0]).toMatchObject({ used: 0, reserved: 0 });
    expect(f.report().changes).toHaveLength(0);
    rmSync(f.dir);
    mkdirSync(f.dir);
    await f.place(a);
    expect(f.owned(a)).toBe(true);
  });

  it("can reconcile an accepted change from only the durable pre-write file, without recreating authority", async () => {
    const f = fixture();
    f.assign({ temporary_passage: grant });
    const copy = mkdtempSync(path.join(os.tmpdir(), "mc-crash-"));
    dirs.push(copy);
    await f.place(a, () => {
      const file = readdirSync(f.dir)[0]!;
      const pending = readFileSync(path.join(f.dir, file));
      expect(JSON.parse(pending.toString()).terrain.cells["2,64,0"].pending.before.name).toBe("air");
      writeFileSync(path.join(copy, file), pending);
      f.change(a, "dirt");
    });
    const next = new WorldProject(copy, "mine");
    next.open(f.bot, "local", f.store, new BlueprintBuilder());
    const result = next.summary().terrain!;
    expect(result.grants[0]).toMatchObject({ active: false, reserved: 0, used: 1 });
    expect(result.changes[0]).toMatchObject({ status: "temporary", ownership: "unverified" });
    expect(f.owned(a)).toBe(false);
    next.flushSync();
  });

  it.each(["cell", "allowance", "counter"])(
    "quarantines unreadable %s evidence without resetting permission",
    async (fault) => {
      const f = fixture();
      f.assign({ temporary_passage: grant });
      await f.place(a);
      f.work.flushSync();
      const file = path.join(f.dir, readdirSync(f.dir)[0]!);
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (fault === "cell") delete data.terrain.cells["2,64,0"].original;
      if (fault === "allowance") delete data.terrain.grants[0].materials;
      if (fault === "counter") data.terrain.grants[0].used = -10;
      writeFileSync(file, JSON.stringify(data));
      f.reload();
      expect(f.report().unavailable).toBe(true);
      f.assign({ temporary_passage: grant });
      const write = vi.fn();
      await expect(f.place(b, write)).rejects.toThrow(/unavailable/);
      expect(write).not.toHaveBeenCalled();
      expect(readdirSync(f.dir).some((name) => name.includes(".corrupt."))).toBe(true);
    },
  );

  it("preserves legacy evidence and blocks unsafe writes after a corrupted record", async () => {
    const f = fixture();
    f.work.update("project log");
    f.work.flushSync();
    const file = path.join(f.dir, readdirSync(f.dir)[0]!);
    const record = JSON.parse(readFileSync(file, "utf8"));
    delete record.terrain;
    writeFileSync(file, JSON.stringify(record));
    f.reload();
    expect(f.work.summary().note).toBe("project log");
    expect(JSON.parse(readFileSync(file + ".before-terrain", "utf8"))).toEqual(record);
    writeFileSync(file, "{");
    f.reload();
    expect(f.report().unavailable).toBe(true);
    f.assign({ temporary_passage: grant });
    const write = vi.fn();
    await expect(f.place(b, write)).rejects.toThrow(/record is unavailable/);
    expect(write).not.toHaveBeenCalled();
  });
});
