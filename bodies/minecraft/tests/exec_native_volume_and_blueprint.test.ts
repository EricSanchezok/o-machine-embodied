/**
 * Regression & feature tests for `exec`-native Minecraft upgrades:
 * - `query(kind="volume")` inline 3D snapshot & OMBF JSON Blob spillover (`export_blob=true`)
 * - `query(kind="terrain", format="grid")` lossless OMBF JSON Blob spillover
 * - `design_blueprint(dry_run=true)` zero state mutation + exterior & interior cutaway PNG OMBF attachments
 * - `inspect_blueprint(include_interior=true)` zero-Base64 PNG attachments
 * - `BodyArbiter.isBrainActionActive()` lock handoff coverage
 * - Multi-file `minecraft-ops` & `minecraft-reference` handshake conformance
 */

import { MediaKindByte, validateHandshake } from "@omachine/body-sdk";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";

import { BodyArbiter } from "../src/action/arbiter.js";
import { getMinecraftRegistry } from "../src/knowledge/registry.js";
import { MinecraftBodyAdapter } from "../src/interface/adapter.js";
import { buildHandshake } from "../src/interface/handshake.js";
import { executeWorldQuery } from "../src/observation/read/query.js";
import { ObservationStore } from "../src/observation/record/store.js";
import { dispatchMinecraftTool } from "../src/policy/brain/tools.js";

function makeTestBot(): { bot: Bot; store: ObservationStore } {
  const registry = getMinecraftRegistry(null);
  const store = new ObservationStore();
  const blocks = new Map<
    string,
    {
      name: string;
      position: Vec3;
      light: number;
      skyLight: number;
      boundingBox: string;
      getProperties: () => Record<string, unknown>;
    }
  >();

  const setBlock = (
    x: number,
    y: number,
    z: number,
    name: string,
    props: Record<string, unknown> = {},
    light = 8,
    skyLight = 15,
  ) => {
    const pos = new Vec3(x, y, z);
    blocks.set(`${x},${y},${z}`, {
      name,
      position: pos,
      light,
      skyLight,
      boundingBox: name === "air" ? "empty" : "block",
      getProperties: () => props,
    });
  };

  for (let x = -4; x <= 12; x++) {
    for (let z = -4; z <= 12; z++) {
      setBlock(x, 63, z, "grass_block", {}, 0, 15);
      for (let y = 64; y <= 72; y++) {
        setBlock(x, y, z, "air", {}, y === 64 ? 10 : 6, 15);
      }
    }
  }
  setBlock(2, 64, 2, "oak_stairs", { facing: "east", half: "bottom" }, 11, 14);
  setBlock(3, 64, 2, "chest", { facing: "north" }, 9, 14);

  store.worldRecord.recordContainerContents(new Vec3(3, 64, 2), { oak_planks: 64 });
  store.columns.set("0,0", {
    sections: 0xffffffffn,
    blockLight: 0xffffffffn,
    skyLight: 0xffffffffn,
    biomes: true,
  });

  const bot = {
    username: "Emily",
    version: "1.21.4",
    registry,
    game: { dimension: "overworld", minY: -64, height: 384 },
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    entities: {},
    players: {},
    health: 20,
    food: 20,
    inventory: {
      items: () => [],
      slots: [],
    },
    blockAt: (pos: Vec3) =>
      blocks.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`) ?? null,
    findBlock: () => null,
    findBlocks: () => [],
    stopDigging: () => {},
    deactivateItem: () => {},
    clearControlStates: () => {},
  } as unknown as Bot;

  return { bot, store };
}

describe("exec-native volume snapshot, terrain grid spillover, dry_run & interior previews", () => {
  it("reads inline 3D volume snapshots and exports lossless OMBF JSON attachments when export_blob=true", () => {
    const { bot, store } = makeTestBot();
    const inline = executeWorldQuery(
      {
        kind: "volume",
        center: { x: 0, y: 63, z: 0 },
        end: { x: 5, y: 66, z: 5 },
      },
      { bot, store },
    );
    expect(inline.rawJsonOnly).toBe(true);
    expect(inline.attachments).toBeUndefined();
    expect(inline.data.exported_as_blob).toBe(false);
    expect(inline.data.size).toEqual([5, 3, 5]);
    expect(inline.data.order).toBe("y_z_x");
    expect(inline.data.palette).toContain("oak_stairs");
    expect((inline.data.block_entities as Array<Record<string, unknown>>).length).toBeGreaterThanOrEqual(1);

    const spilled = executeWorldQuery(
      {
        kind: "volume",
        center: { x: 0, y: 63, z: 0 },
        end: { x: 5, y: 66, z: 5 },
        export_blob: true,
      },
      { bot, store },
    );
    expect(spilled.data.exported_as_blob).toBe(true);
    expect(spilled.attachments).toHaveLength(1);
    const att = spilled.attachments![0]!;
    expect(att.mediaKind).toBe(MediaKindByte.Custom);
    expect(att.mime).toBe("application/json");
    expect(att.streamId).toBe("world_volume");
    const decoded = JSON.parse(Buffer.from(att.payload).toString("utf8")) as Record<string, unknown>;
    expect(decoded.size).toEqual([5, 3, 5]);
    expect(decoded.palette).toContain("oak_stairs");
  });

  it("exports lossless terrain --format grid JSON attachment when export_blob=true", () => {
    const { bot, store } = makeTestBot();
    const res = executeWorldQuery(
      {
        kind: "terrain",
        format: "grid",
        center: { x: 2, y: 64, z: 2 },
        radius: 3,
        height: 4,
        export_blob: true,
      },
      { bot, store },
    );
    expect(res.data.exported_as_blob).toBe(true);
    expect(res.data.heights).toBeUndefined();
    expect(res.attachments).toHaveLength(1);
    const att = res.attachments![0]!;
    expect(att.mediaKind).toBe(MediaKindByte.Custom);
    expect(att.mime).toBe("application/json");
    expect(att.streamId).toBe("terrain_grid");
    const decoded = JSON.parse(Buffer.from(att.payload).toString("utf8")) as Record<string, unknown>;
    expect(Array.isArray(decoded.heights)).toBe(true);
    expect(Array.isArray(decoded.surface_blocks)).toBe(true);
  });

  it("supports zero-mutation design_blueprint(dry_run=true) and attaches zero-Base64 exterior + interior PNGs", async () => {
    const adapter = new MinecraftBodyAdapter({ bodyId: "minecraft", enableVision: false });
    const { bot } = makeTestBot();
    (adapter.getSession() as unknown as { bot: Bot }).bot = bot;
    const fakeSession = { emitToolProgress: async () => {} } as unknown as Parameters<
      typeof dispatchMinecraftTool
    >[2];
    const noCancel = { isCancelled: false } as Parameters<typeof dispatchMinecraftTool>[3];

    const shapes = [
      { shape: "box", from: [0, 0, 0], to: [6, 0, 6], block: "oak_planks" },
      { shape: "walls", from: [0, 1, 0], to: [6, 4, 6], block: "cobblestone", corner_block: "oak_log" },
      { shape: "box", from: [0, 5, 0], to: [6, 5, 6], block: "spruce_planks" },
      { shape: "opening", from: [3, 1, 6], to: [3, 2, 6], door_block: "oak_door", door_facing: "south" },
    ];
    const voxels = [
      { dx: 1, dy: 1, dz: 1, block: "chest" },
      { dx: 5, dy: 1, dz: 1, block: "red_bed" },
      { dx: 3, dy: 2, dz: 1, block: "torch" },
    ];

    // 1. dry_run=true MUST NOT save or bump revision, yet MUST attach BOTH PNGs via OMBF (zero base64)!
    const dryResp = await dispatchMinecraftTool(
      {
        control_revision: 0,
        call_id: "bp-dry",
        tool_name: "design_blueprint",
        args: { name: "cottage_draft", origin: { x: 2, y: 64, z: 2 }, dry_run: true, shapes, voxels },
        blobs: {},
        timeout_ms: 60_000,
      },
      adapter,
      fakeSession,
      noCancel,
    );
    expect(dryResp.result.is_error).toBe(false);
    expect(adapter.getBlueprints().getActive()).toBeNull();
    const dryJson = (dryResp.result.parts ?? []).find((p) => p.kind === "json");
    expect(dryJson && dryJson.kind === "json" ? (dryJson.value as Record<string, unknown>).dry_run : null).toBe(true);
    expect(dryJson && dryJson.kind === "json" ? (dryJson.value as Record<string, unknown>).saved : null).toBe(false);

    const mediaParts = (dryResp.result.parts ?? []).filter((p) => p.kind === "media");
    expect(mediaParts).toHaveLength(2);
    for (const mp of mediaParts) {
      if (mp.kind === "media") {
        expect(mp.frame.data_base64).toBeUndefined();
      }
    }
    expect(dryResp.attachments).toHaveLength(2);
    const streams = dryResp.attachments!.map((a) => a.streamId).sort();
    expect(streams).toEqual(["blueprint_interior", "blueprint_preview"]);
    for (const att of dryResp.attachments!) {
      expect(att.mediaKind).toBe(MediaKindByte.Image);
      expect(att.mime).toBe("image/png");
      // Verify PNG magic signature.
      expect(Buffer.from(att.payload).subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
    }

    // 2. Saving without dry_run saves as revision 1 (dry_run didn't burn rev 1!), and inspect_blueprint(include_interior=true) works!
    const saveResp = await dispatchMinecraftTool(
      {
        control_revision: 0,
        call_id: "bp-save",
        tool_name: "design_blueprint",
        args: { name: "cottage_live", origin: { x: 2, y: 64, z: 2 }, shapes, voxels },
        blobs: {},
        timeout_ms: 60_000,
      },
      adapter,
      fakeSession,
      noCancel,
    );
    expect(saveResp.result.is_error).toBe(false);
    expect(adapter.getBlueprints().getActive()?.revision).toBe(1);

    const inspResp = await dispatchMinecraftTool(
      {
        control_revision: 0,
        call_id: "bp-inspect",
        tool_name: "inspect_blueprint",
        args: { include_preview: true, include_interior: true, cutaway_y: 3, floor_ys: [1] },
        blobs: {},
        timeout_ms: 60_000,
      },
      adapter,
      fakeSession,
      noCancel,
    );
    expect(inspResp.result.is_error).toBe(false);
    expect(inspResp.attachments).toHaveLength(2);
    expect(inspResp.attachments!.map((a) => a.streamId).sort()).toEqual([
      "blueprint_interior",
      "blueprint_preview",
    ]);
  });

  it("keeps BodyArbiter.isBrainActionActive() true across FIFO Brain lock handoff", async () => {
    const { bot } = makeTestBot();
    const arbiter = new BodyArbiter();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const observedBetween: boolean[] = [];

    const p1 = arbiter.runBrainAction(bot, "step1", async () => {
      await firstGate;
      return "one";
    });
    const p2 = arbiter.runBrainAction(bot, "step2", async () => {
      observedBetween.push(arbiter.isBrainActionActive());
      return "two";
    });

    // While p1 holds the lock and p2 waits, S1 must be deferred.
    expect(arbiter.isBrainActionActive()).toBe(true);
    expect(
      arbiter.startCerebellumTask(bot, "follow:Eric", async () => {}, { onFinished: () => {} }),
    ).toBe("deferred");

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1, r2]).toEqual(["one", "two"]);
    expect(observedBetween).toEqual([true]);
    expect(arbiter.isBrainActionActive()).toBe(false);
  });

  it("publishes valid multi-file minecraft-ops + minecraft-reference skills with zero legacy minecraft-design", () => {
    const hs = buildHandshake("minecraft");
    expect(validateHandshake(hs)).toEqual([]);
    const names = (hs.skills ?? []).map((s) => s.name);
    expect(names).toEqual(["minecraft-ops", "minecraft-reference"]);
    const ops = hs.skills!.find((s) => s.name === "minecraft-ops")!;
    const paths = (ops.files ?? []).map((f) => f.path);
    expect(paths).toContain("SKILL.md");
    expect(paths).toContain("references/building-and-architecture.md");
    expect(paths).toContain("references/cerebellum-and-directives.md");
    expect(paths).toContain("references/cli-and-watchers.md");
    expect(paths).toContain("references/combat-survival-escort.md");
    expect(paths).toContain("references/farming-villagers-progression.md");
    expect(paths).toContain("references/mining-gathering-logistics.md");
    expect(paths).toContain("scripts/mc_toolkit.py");
    const toolkit = ops.files!.find((f) => f.path === "scripts/mc_toolkit.py")!;
    expect(toolkit.executable).toBe(true);
  });
});

it("binds a full compiled attachment to the surveyed site and distinguishes archived from live evidence", async () => {
  const adapter = new MinecraftBodyAdapter({bodyId:"minecraft",enableVision:false});
  const {bot}=makeTestBot();
  (adapter.getSession() as unknown as {bot: Bot}).bot=bot;
  const invoke=(tool_name:string,args:Record<string,unknown>)=>dispatchMinecraftTool({
    control_revision:0,call_id:"review",tool_name,args,blobs:{},timeout_ms:60_000
  },adapter,{emitToolProgress:async()=>{}} as never, {isCancelled:false} as never);
  const base={name:"sample",origin:{x:0,y:64,z:0},shapes:[{shape:"box",from:[0,0,0],to:[4,0,4],block:"oak_planks"}],
    layers:[{y:1,grid:["S."],palette:{S:{block:"oak_stairs",properties:{facing:"east",half:"bottom"},phase:2},".":"air"}}],
    voxels:[{dx:0,dy:2,dz:1,block:"oak_sign",sign_text:["Welcome"]}]};
  const json=(resp:Awaited<ReturnType<typeof invoke>>)=>{
    const part=resp.result.parts?.find(p=>p.kind==="json");
    if (!part || part.kind!=="json") throw Error(JSON.stringify(resp.result));
    return part.value as Record<string,unknown>;
  };
  const draft=await invoke("design_blueprint",{...base,dry_run:true,export_compiled:true,site_radius:3});
  const evidence=json(draft);
  const attachment=draft.attachments?.find(a=>a.streamId==="compiled_blueprint")!;
  const file=JSON.parse(Buffer.from(attachment.payload).toString());
  expect(file.total).toBe(28);
  expect(file.voxels).toHaveLength(28);
  expect(file.voxels).toContainEqual(expect.objectContaining({block:"air"}));
  expect(file.voxels).toContainEqual(expect.objectContaining({sign_text:["Welcome"]}));
  expect(file.collision_palette[file.voxels.find((v:{phase:number})=>v.phase===2).collision]).toHaveLength(2);
  const save={...base,preview:false,expected_review_hash:evidence.review_hash};
  const blockAt=bot.blockAt;
  bot.blockAt=(p)=>p.equals(new Vec3(0,64,0)) ? null : blockAt(p);
  expect((await invoke("design_blueprint",save)).result.is_error).toBe(true);
  expect(adapter.getBlueprints().getActive()).toBeNull();
  bot.blockAt=blockAt;
  expect(json(await invoke("design_blueprint",save)).revision).toBe(1);
  expect((await invoke("design_blueprint",save)).result.is_error).toBe(true);
  adapter.getBlueprints().markCompleted();
  expect(json(await invoke("inspect_blueprint",{}))).toMatchObject({evidence:"archive"});
  const fresh=json(await invoke("inspect_blueprint",{recheck:true,export_compiled:true}));
  expect(fresh).toMatchObject({evidence:"live",archived:true,complete:false,plan_hash:evidence.plan_hash});
  expect(adapter.getBlueprints().getActive()).toBeNull();
});

it("keeps unknown block light separate from observed zero sky light",()=>{
  const {bot,store}=makeTestBot();
  store.columns.get("0,0")!.blockLight=0n;
  const v=executeWorldQuery({kind:"volume",center:{x:1,y:64,z:1},end:{x:2,y:65,z:2}},{bot,store});
  expect(v.data.light_rle).toEqual([0x200 | (15 << 4),1]);
});
