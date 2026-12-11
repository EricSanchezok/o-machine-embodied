/**
 * Layer 0 (`protocol/commands.ts`) — Protocol-native Minecraft Brigadier command discovery
 * (`declare_commands`) and server system-message classification.
 *
 * Pure and server-agnostic: discovers whatever commands the connected server genuinely
 * exposes to the current player without hardcoding any plugin or command name.
 * Imports only `./text.js`.
 */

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

const PLAYER_CHAT_LINE_PATTERN = /^(?:\[Not Secure\]\s*)?<[^>\n]{1,32}>\s+/i;
const VANILLA_WHISPER_LINE_PATTERN = /^[A-Za-z0-9_]{1,32}\s+whispers to you:/i;

const RESPAWN_SET_PATTERN = /respawn point set|重生点已设置|已设置重生点/i;
const AUTH_OR_BLOCKED_PATTERN =
  /must be authenticated|in order to chat|please,?\s*(?:register|login)|\/register\s*<|\/login\s*<|you do not have permission|don't have permission|no permission|not allowed to|unknown or incomplete command|没有权限|无权(?:使用|执行)|请先(?:登录|注册)/i;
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

function resolveCommandChildNodes(
  nodes: readonly RawCommandNode[],
  node: RawCommandNode,
): RawCommandNode[] {
  let targetNode: RawCommandNode | undefined = node;
  const visitedIndices = new Set<number>();
  for (let hops = 0; hops < 3 && targetNode; hops++) {
    const redirectIndex = getCommandRedirectIndex(targetNode);
    if (
      redirectIndex === null ||
      visitedIndices.has(redirectIndex) ||
      redirectIndex < 0 ||
      redirectIndex >= nodes.length
    ) {
      break;
    }
    visitedIndices.add(redirectIndex);
    targetNode = nodes[redirectIndex];
  }

  const children: RawCommandNode[] = [];
  for (const childIndex of targetNode?.children ?? []) {
    if (typeof childIndex === "number" && childIndex >= 0 && childIndex < nodes.length) {
      const childNode = nodes[childIndex];
      if (childNode) children.push(childNode);
    }
  }
  return children;
}

function formatCommandSignature(
  commandName: string,
  node: RawCommandNode,
  nodes: readonly RawCommandNode[],
): string {
  const children = resolveCommandChildNodes(nodes, node);
  if (children.length === 0) return commandName.slice(0, 48);

  const literals: string[] = [];
  const argumentNames: string[] = [];
  for (const child of children) {
    const childType = getCommandNodeType(child);
    const childName = child.extraNodeData?.name?.trim();
    if (!childName) continue;
    if (childType === 1 && !literals.includes(childName)) {
      literals.push(childName);
    } else if (childType === 2 && !argumentNames.includes(childName)) {
      argumentNames.push(childName);
    }
  }

  let signature = commandName;
  const argumentsOptional = commandNodeIsExecutable(node);
  if (literals.length > 0 && literals.length <= 4 && argumentNames.length === 0) {
    const joined = literals.join("|");
    signature = argumentsOptional ? `${commandName} [${joined}]` : `${commandName} <${joined}>`;
  } else if (literals.length > 4 && argumentNames.length === 0) {
    const joined = `${literals.slice(0, 3).join("|")}|...`;
    signature = argumentsOptional ? `${commandName} [${joined}]` : `${commandName} <${joined}>`;
  } else if (argumentNames.length > 0) {
    const firstArgument = argumentNames[0]!;
    signature = argumentsOptional
      ? `${commandName} [${firstArgument}]`
      : `${commandName} <${firstArgument}>`;
  }
  return signature.length > 48 ? `${signature.slice(0, 45)}...` : signature;
}

/**
 * Extracts deduplicated, currently permitted commands from Minecraft's native
 * Brigadier `declare_commands` packet.
 *
 * Strips redundant `namespace:command` aliases whenever the bare `command` is
 * present so token budgets stay lean while preserving full server discoverability.
 */
export function extractAvailableCommands(
  packet: DeclareCommandsPacket | null | undefined,
  maxCommands = 250,
): ExtractedCommands {
  const nodes = packet?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return { commands: [], totalCount: 0 };
  }
  const rootIndex =
    typeof packet?.rootIndex === "number" &&
    packet.rootIndex >= 0 &&
    packet.rootIndex < nodes.length
      ? packet.rootIndex
      : 0;
  const rootNode = nodes[rootIndex];
  if (!rootNode || !Array.isArray(rootNode.children)) {
    return { commands: [], totalCount: 0 };
  }

  const bareCommands = new Map<string, RawCommandNode>();
  const namespacedCommands: Array<{ fullName: string; baseName: string; node: RawCommandNode }> =
    [];

  for (const childIndex of rootNode.children) {
    if (typeof childIndex !== "number" || childIndex < 0 || childIndex >= nodes.length) continue;
    const node = nodes[childIndex];
    if (!node || getCommandNodeType(node) !== 1) continue;
    const rawName = node.extraNodeData?.name?.trim();
    if (!rawName || rawName.length > 48) continue;

    const colonIndex = rawName.indexOf(":");
    if (colonIndex === -1) {
      if (!bareCommands.has(rawName)) {
        bareCommands.set(rawName, node);
      }
    } else {
      const baseName = rawName.slice(colonIndex + 1);
      if (baseName) {
        namespacedCommands.push({ fullName: rawName, baseName, node });
      }
    }
  }

  const mergedCommands = new Map<string, RawCommandNode>(bareCommands);
  for (const entry of namespacedCommands) {
    if (!bareCommands.has(entry.baseName) && !mergedCommands.has(entry.fullName)) {
      mergedCommands.set(entry.fullName, entry.node);
    }
  }

  const formattedSignatures = [...mergedCommands.entries()]
    .sort(([nameA], [nameB]) => nameA.localeCompare(nameB))
    .map(([commandName, node]) => formatCommandSignature(commandName, node, nodes));

  return {
    commands: formattedSignatures.slice(0, Math.max(1, maxCommands)),
    totalCount: formattedSignatures.length,
  };
}

/**
 * Classifies a server `messagestr` line while ignoring regular player chat/whispers
 * (which are handled separately by `bot.on("chat")` and `bot.on("whisper")`).
 */
export function classifySystemMessage(
  rawMessage: string,
  botUsername?: string,
): ClassifiedSystemMessage | null {
  const cleanedText = stripMinecraftFormatting(rawMessage);
  if (!cleanedText) return null;

  if (PLAYER_CHAT_LINE_PATTERN.test(cleanedText) || VANILLA_WHISPER_LINE_PATTERN.test(cleanedText)) {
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
