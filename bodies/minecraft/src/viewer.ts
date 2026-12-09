/**
 * Zero-native-canvas live 3D WebGL `prismarine-viewer` HTTP + Socket.IO server
 * for third-person / first-person Minecraft observation and Chrome/ffmpeg recording.
 *
 * Imports `WorldView` and `setupRoutes` directly from `prismarine-viewer` without
 * pulling in the optional native `canvas` headless dependency.
 */

import http from "node:http";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";

const require = createRequire(import.meta.url);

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
  const express = require("express") as () => {
    (req: http.IncomingMessage, res: http.ServerResponse): void;
  };
  const socketio = require("socket.io") as (
    server: http.Server,
    opts?: Record<string, unknown>,
  ) => {
    on(event: string, cb: (socket: SocketLike) => void): void;
    close(): void;
  };
  const { WorldView } = require("prismarine-viewer/viewer/lib/worldView") as {
    WorldView: new (
      world: unknown,
      viewDistance: number,
      position: unknown,
      emitter: unknown,
    ) => {
      init(pos: unknown): Promise<void>;
      updatePosition(pos: unknown): void;
      listenToBot(b: Bot): void;
      removeListenersFromBot(b: Bot): void;
    };
  };
  const { setupRoutes } = require("prismarine-viewer/lib/common") as {
    setupRoutes: (app: unknown, prefix: string) => void;
  };

  interface SocketLike {
    emit(event: string, data: unknown): void;
    on(event: string, cb: () => void): void;
    disconnect(close?: boolean): void;
  }

  const app = express();
  const server = http.createServer(app);
  const io = socketio(server, { path: "/socket.io" });
  setupRoutes(app, "");

  const sockets: SocketLike[] = [];

  io.on("connection", (socket) => {
    if (!bot.entity) {
      socket.disconnect(true);
      return;
    }
    socket.emit("version", bot.version);
    sockets.push(socket);

    const worldView = new WorldView(bot.world, viewDistance, bot.entity.position, socket);
    void worldView.init(bot.entity.position);

    const emitPosition = () => {
      if (!bot.entity) return;
      const packet: Record<string, unknown> = {
        pos: bot.entity.position,
        yaw: bot.entity.yaw,
        addMesh: true,
      };
      if (firstPerson) {
        packet["pitch"] = bot.entity.pitch;
      }
      socket.emit("position", packet);
      worldView.updatePosition(bot.entity.position);
    };

    emitPosition();
    const pollTimer = setInterval(emitPosition, 250);
    bot.on("move", emitPosition);
    worldView.listenToBot(bot);

    socket.on("disconnect", () => {
      clearInterval(pollTimer);
      bot.removeListener("move", emitPosition);
      worldView.removeListenersFromBot(bot);
      const idx = sockets.indexOf(socket);
      if (idx >= 0) sockets.splice(idx, 1);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close() {
      for (const s of sockets.splice(0)) {
        try {
          s.disconnect(true);
        } catch {
          // ignore
        }
      }
      try {
        io.close();
      } catch {
        // ignore
      }
      try {
        server.close();
      } catch {
        // ignore
      }
    },
  };
}
