/**
 * Optional live 3D WebGL `prismarine-viewer` server for third-person / first-person
 * Minecraft observation and external Chrome/ffmpeg video recording.
 */

import type { Bot } from "mineflayer";

export interface ViewerHandle {
  readonly port: number;
  readonly url: string;
  close(): void;
}

export async function startPrismarineViewer(
  bot: Bot,
  port: number,
  firstPerson = false,
  viewDistance = 6,
): Promise<ViewerHandle> {
  const pvModule = (await import("prismarine-viewer")) as unknown as {
    mineflayer?: (
      bot: Bot,
      opts: { port: number; firstPerson?: boolean; viewDistance?: number },
    ) => void;
    default?: {
      mineflayer?: (
        bot: Bot,
        opts: { port: number; firstPerson?: boolean; viewDistance?: number },
      ) => void;
    };
  };
  const mineflayerViewer = pvModule.mineflayer ?? pvModule.default?.mineflayer;
  if (!mineflayerViewer) {
    throw new Error("prismarine-viewer did not export mineflayer()");
  }

  mineflayerViewer(bot, { port, firstPerson, viewDistance });
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close() {
      try {
        (bot as unknown as { viewer?: { close?: () => void } }).viewer?.close?.();
      } catch {
        // ignore
      }
    },
  };
}
