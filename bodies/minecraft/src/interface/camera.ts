import type { BodySenseRequest } from "@omachine/body-sdk";
import { channel } from "../observation/view/horizon_protocol.js";
import type { Bot } from "mineflayer";
import type { ObservationStore } from "../observation/record/store.js";
import type { ViewerCameraMode, ViewerHandle } from "../observation/view/viewer.js";
import { MinecraftVisionCapturer } from "../observation/view/vision.js";
import { captureSenseMedia, startViewerIfEnabled } from "./lifecycle.js";
import { VisualAttention } from "./visual_attention.js";

export interface CameraOptions {
  viewerPort?: number;
  firstPerson?: boolean;
  defaultCamera?: ViewerCameraMode;
  enableVision?: boolean;
  auxiliaryViews?: boolean;
  s1Vision?: boolean;
  chromeBin?: string;
  povCaptureFn?: () => Promise<Buffer | null>;
}

export class BodyCamera {
  readonly attention: VisualAttention;
  readonly capturer: MinecraftVisionCapturer;
  viewer: ViewerHandle | null = null;
  private epoch = 0;

  constructor(
    private readonly options: CameraOptions,
    private readonly log: (message: string) => void,
  ) {
    this.attention = new VisualAttention(options.s1Vision);
    this.capturer = new MinecraftVisionCapturer({
      chromeBin: options.chromeBin,
      logger: (message) => log("vision: " + message),
    });
  }

  get enabled() {
    return this.options.enableVision !== false && this.capturer.isAvailable();
  }
  get auxiliary() {
    return this.options.auxiliaryViews === true;
  }

  async start(bot: Bot, store: ObservationStore, directory?: string) {
    const channels = store.server.get("registered_channels");
    const dimension = store.worldIdentity?.split("/")[0] || bot.game?.dimension || "overworld";
    const epoch = ++this.epoch;
    const viewer = await startViewerIfEnabled({
      bot,
      maps: store.maps,
      horizon: this.enabled
        ? {
            directory: directory && directory + ".terrain",
            dimension: dimension.includes(":") ? dimension : "minecraft:" + dimension,
            offered: Array.isArray(channels) && channels.includes(channel),
          }
        : undefined,
      currentViewer: this.viewer,
      viewerPort: this.options.viewerPort,
      defaultCamera:
        this.options.defaultCamera ?? (this.options.firstPerson === false ? "overview" : "first_person"),
      enableVision: this.enabled,
      visionCapturer: this.capturer,
      log: this.log,
    });
    if (epoch !== this.epoch) {
      viewer?.close();
      return null;
    }
    this.viewer = viewer;
    if (this.enabled && viewer) this.capturer.warmUp(viewer);
    return viewer?.url ?? null;
  }

  close() {
    this.epoch++;
    this.attention.reset();
    this.capturer.close();
    this.viewer?.close();
    this.viewer = null;
  }

  async sense(
    request: BodySenseRequest,
    getLiveBot: () => Bot | null,
    store: ObservationStore,
    sequence: number,
  ) {
    const bot = getLiveBot();
    if (!request.include_media || !bot?.entity) return { attachments: [], mediaInfo: undefined };
    return captureSenseMedia({
      bot,
      getLiveBot,
      store,
      streamIds: request.stream_ids,
      provisionalSeq: sequence,
      enableVision: this.enabled,
      auxiliary: this.auxiliary,
      viewer: this.viewer,
      visionCapturer: this.capturer,
      povCaptureFn: this.options.povCaptureFn,
    });
  }
}
