/**
 * Connection (`connection/profiles.ts`) — Local Minecraft server profile store (`0600`) and
 * connection configuration schemas.
 *
 * Responsibility: Validate and atomically persist named server profiles (`host`, `port`,
 * `username`, `auth`, `version`, optional `server_password`) with strict `0600` permissions
 * without silently clobbering corrupt profile files.
 * Non-responsibility: Does NOT initiate Mineflayer connections, touch `ObservationStore`, or
 * perform AuthMe handshakes.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export const AuthModeSchema = z.enum(["offline", "microsoft"]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

export const ServerProfileSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(25565),
  username: z.string().min(1).default("OMachineBot"),
  auth: AuthModeSchema.default("offline"),
  version: z.string().optional(),
  server_password: z.string().optional(),
});
export type ServerProfile = z.infer<typeof ServerProfileSchema>;

const ProfilesFileSchema = z.record(z.string(), ServerProfileSchema);

export class ProfileStore {
  readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath =
      filePath ?? path.join(os.homedir(), ".omachine-minecraft", "profiles.json");
  }

  loadAll(): Record<string, ServerProfile> {
    if (!existsSync(this.filePath)) {
      return {};
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      return ProfilesFileSchema.parse(parsed);
    } catch (error) {
      throw new Error(
        `Corrupt Minecraft profiles file at ${this.filePath}: ${error instanceof Error ? error.message : String(error)}. Refusing to silently overwrite.`,
      );
    }
  }

  get(profileName: string): ServerProfile | undefined {
    return this.loadAll()[profileName];
  }

  save(profileName: string, profile: ServerProfile): void {
    const parentDir = path.dirname(this.filePath);
    if (!existsSync(parentDir)) {
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    }
    const existingProfiles = this.loadAll();
    existingProfiles[profileName] = ServerProfileSchema.parse(profile);
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      writeFileSync(tmpPath, JSON.stringify(existingProfiles, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // Best effort on non-POSIX filesystems.
      }
      renameSync(tmpPath, this.filePath);
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Best effort on non-POSIX filesystems.
      }
    } catch (error) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
      throw error;
    }
  }
}
