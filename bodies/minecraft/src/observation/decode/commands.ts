/**
 * `observation/decode/commands.ts` — Pure Brigadier `declare_commands` tree decoder and
 * server system-message classifier.
 *
 * Boundary: `observation/decode` only. Imports ONLY `./chat.js` and `./text.js`.
 */

import { isAnyWhisperLine } from "./chat.js";
import { stripMinecraftFormatting } from "./text.js";

export interface RawCommandNode {
  flags?:
    | number
    | {
        command_node_type?: number;
        has_command?: number | boolean;
        has_redirect_node?: number | boolean;
      };
  children?: number[];
  redirectNode?: number;
  extraNodeData?: {
    name?: string;
    parser?: string | number;
  };
}

export interface DeclareCommandsPacket {
  nodes?: RawCommandNode[];
  rootIndex?: number;
}

export interface ExtractedCommands {
  commands: string[];
  totalCount: number;
  truncated?: boolean;
}

export type SystemMessageKind =
  | "respawn_set"
  | "auth_or_blocked"
  | "action_request"
  | "generic_system";

export interface ClassifiedSystemMessage {
  kind: SystemMessageKind;
  text: string;
}

const MAX_COMMAND_DFS_VISITS = 8_000;
const MAX_COMMAND_ENTRIES = 2_000;
const MAX_COMMAND_DEPTH = 14;

const PLAYER_CHAT_LINE_PATTERN = /^(?:\[Not Secure\]\s*)?<[^>\n]{1,32}>\s+/i;

const RESPAWN_SET_PATTERN = /respawn point set|重生点已设置|已设置重生点/i;
const AUTH_OR_BLOCKED_PATTERN =
  /must be authenticated|in order to chat|please,?\s*(?:register|login)|\/register\s*<|\/login\s*<|you do not have permission|don't have permission|no permission|not allowed to|can'?t use that command|cannot use that command|unknown or incomplete command|没有权限|无权(?:使用|执行)|请先(?:登录|注册)/i;
const ACTION_REQUEST_PATTERN =
  /has requested (?:to |that you )|requested to teleport|invited you to|wants to trade|type\s+\/[a-z0-9_]+.*to accept|click.*to accept|请求传送|邀请你|输入\s*\/\S+.*(?:接受|同意)/i;

function getCommandNodeType(node: RawCommandNode | undefined): number {
  if (!node?.flags) return -1;
  if (typeof node.flags === "number") return node.flags & 0x03;
  return typeof node.flags.command_node_type === "number" ? node.flags.command_node_type : -1;
}

function commandNodeIsExecutable(node: RawCommandNode | undefined): boolean {
  if (!node?.flags) return false;
  if (typeof node.flags === "number") return (node.flags & 0x04) !== 0;
  return Boolean(node.flags.has_command);
}

function getCommandRedirectIndex(node: RawCommandNode | undefined): number | null {
  if (!node?.flags || typeof node.redirectNode !== "number") return null;
  const hasRedirect =
    typeof node.flags === "number"
      ? (node.flags & 0x08) !== 0
      : Boolean(node.flags.has_redirect_node);
  return hasRedirect ? node.redirectNode : null;
}

/** Preserve namespaces and reachable syntax with deterministic expansion budgets against DAG blowup. */
export function extractAvailableCommands(
  packet: DeclareCommandsPacket | null | undefined,
): ExtractedCommands {
  const nodes = packet?.nodes ?? [];
  const root = nodes[packet?.rootIndex ?? 0];
  const commands: string[] = [];
  let totalCount = 0;
  let visits = 0;
  let truncated = false;

  function visit(index: number, prefix: string, ancestors: Set<number>, depth: number) {
    if (
      depth > MAX_COMMAND_DEPTH ||
      visits >= MAX_COMMAND_DFS_VISITS ||
      commands.length >= MAX_COMMAND_ENTRIES
    ) {
      truncated = true;
      return;
    }
    visits++;
    const node = nodes[index];
    if (!node || ancestors.has(index)) return;
    const value = node.extraNodeData?.name;
    if (!value) return;
    const token = getCommandNodeType(node) === 2 ? "<" + value + ">" : value;
    const path = prefix ? prefix + " " + token : token;
    const redirect = getCommandRedirectIndex(node);
    if (redirect !== null) {
      const target =
        nodes[redirect]?.extraNodeData?.name ??
        (redirect === packet?.rootIndex ? "/" : "#" + redirect);
      commands.push(path + " → " + target);
    }
    if (commandNodeIsExecutable(node) || (!node.children?.length && redirect === null)) {
      commands.push(path);
    }
    ancestors.add(index);
    for (const child of node.children ?? []) {
      visit(child, path, ancestors, depth + 1);
      if (truncated) break;
    }
    ancestors.delete(index);
  }

  for (const index of root?.children ?? []) {
    if (getCommandNodeType(nodes[index]) !== 1) continue;
    totalCount++;
    visit(index, "", new Set(), 0);
  }
  return { commands: commands.sort(), totalCount, ...(truncated ? { truncated: true } : {}) };
}

/**
 * Classifies a server `messagestr` line while ignoring regular player chat/whispers.
 */
export function classifySystemMessage(
  rawMessage: string,
  botUsername?: string,
): ClassifiedSystemMessage | null {
  const cleanedText = stripMinecraftFormatting(rawMessage);
  if (!cleanedText) return null;

  if (PLAYER_CHAT_LINE_PATTERN.test(cleanedText) || isAnyWhisperLine(cleanedText, botUsername)) {
    return null;
  }
  if (botUsername && cleanedText.startsWith(`<${botUsername}>`)) {
    return null;
  }

  if (RESPAWN_SET_PATTERN.test(cleanedText)) {
    return { kind: "respawn_set", text: cleanedText };
  }
  if (AUTH_OR_BLOCKED_PATTERN.test(cleanedText)) {
    return { kind: "auth_or_blocked", text: cleanedText };
  }
  if (ACTION_REQUEST_PATTERN.test(cleanedText)) {
    return { kind: "action_request", text: cleanedText };
  }
  return { kind: "generic_system", text: cleanedText };
}
