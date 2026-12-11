/**
 * Protocol-native Minecraft server command discovery (`declare_commands`),
 * general server system-message classification, and 1.21.4 disconnect/kick reason extraction.
 *
 * Pure and server-agnostic: discovers whatever commands the connected server genuinely
 * exposes to the current player without hardcoding any specific plugin or command name.
 */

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

const MC_COLOR_CODE_RE = /§[0-9a-fk-or]/gi;
const PLAYER_CHAT_LINE_RE = /^(?:\[Not Secure\]\s*)?<[^>\n]{1,32}>\s+/i;
const VANILLA_WHISPER_LINE_RE = /^[A-Za-z0-9_]{1,32}\s+whispers to you:/i;

const RESPAWN_SET_RE = /respawn point set|重生点已设置|已设置重生点/i;
const AUTH_OR_BLOCKED_RE =
  /must be authenticated|in order to chat|please,?\s*(?:register|login)|\/register\s*<|\/login\s*<|you do not have permission|don't have permission|no permission|not allowed to|unknown or incomplete command|没有权限|无权(?:使用|执行)|请先(?:登录|注册)/i;
const ACTION_REQUEST_RE =
  /has requested (?:to |that you )|requested to teleport|invited you to|wants to trade|type\s+\/[a-z0-9_]+.*to accept|click.*to accept|请求传送|邀请你|输入\s*\/\S+.*(?:接受|同意)/i;

function getNodeType(node: RawCommandNode | undefined): number {
  if (!node?.flags) return -1;
  if (typeof node.flags === "number") return node.flags & 0x03;
  return typeof node.flags.command_node_type === "number" ? node.flags.command_node_type : -1;
}

function nodeHasCommand(node: RawCommandNode | undefined): boolean {
  if (!node?.flags) return false;
  if (typeof node.flags === "number") return (node.flags & 0x04) !== 0;
  return Boolean(node.flags.has_command);
}

function nodeRedirectIndex(node: RawCommandNode | undefined): number | null {
  if (!node?.flags || typeof node.redirectNode !== "number") return null;
  const hasRedirect =
    typeof node.flags === "number"
      ? (node.flags & 0x08) !== 0
      : Boolean(node.flags.has_redirect_node);
  return hasRedirect ? node.redirectNode : null;
}

function resolveChildNodes(
  nodes: readonly RawCommandNode[],
  node: RawCommandNode,
): RawCommandNode[] {
  let target: RawCommandNode | undefined = node;
  const seen = new Set<number>();
  for (let hops = 0; hops < 3 && target; hops++) {
    const redir = nodeRedirectIndex(target);
    if (redir === null || seen.has(redir) || redir < 0 || redir >= nodes.length) break;
    seen.add(redir);
    target = nodes[redir];
  }
  const children: RawCommandNode[] = [];
  for (const idx of target?.children ?? []) {
    if (typeof idx === "number" && idx >= 0 && idx < nodes.length) {
      const child = nodes[idx];
      if (child) children.push(child);
    }
  }
  return children;
}

function formatCommandSignature(
  name: string,
  node: RawCommandNode,
  nodes: readonly RawCommandNode[],
): string {
  const children = resolveChildNodes(nodes, node);
  if (children.length === 0) return name.slice(0, 48);

  const literals: string[] = [];
  const args: string[] = [];
  for (const child of children) {
    const childType = getNodeType(child);
    const childName = child.extraNodeData?.name?.trim();
    if (!childName) continue;
    if (childType === 1 && !literals.includes(childName)) {
      literals.push(childName);
    } else if (childType === 2 && !args.includes(childName)) {
      args.push(childName);
    }
  }

  let sig = name;
  const optional = nodeHasCommand(node);
  if (literals.length > 0 && literals.length <= 4 && args.length === 0) {
    const joined = literals.join("|");
    sig = optional ? `${name} [${joined}]` : `${name} <${joined}>`;
  } else if (literals.length > 4 && args.length === 0) {
    const joined = `${literals.slice(0, 3).join("|")}|...`;
    sig = optional ? `${name} [${joined}]` : `${name} <${joined}>`;
  } else if (args.length > 0) {
    const firstArg = args[0]!;
    sig = optional ? `${name} [${firstArg}]` : `${name} <${firstArg}>`;
  }
  return sig.length > 48 ? `${sig.slice(0, 45)}...` : sig;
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
  const rootIdx =
    typeof packet?.rootIndex === "number" &&
    packet.rootIndex >= 0 &&
    packet.rootIndex < nodes.length
      ? packet.rootIndex
      : 0;
  const root = nodes[rootIdx];
  if (!root || !Array.isArray(root.children)) {
    return { commands: [], totalCount: 0 };
  }

  const bareMap = new Map<string, RawCommandNode>();
  const namespaced: Array<{ full: string; base: string; node: RawCommandNode }> = [];

  for (const idx of root.children) {
    if (typeof idx !== "number" || idx < 0 || idx >= nodes.length) continue;
    const node = nodes[idx];
    if (!node || getNodeType(node) !== 1) continue;
    const rawName = node.extraNodeData?.name?.trim();
    if (!rawName || rawName.length > 48) continue;

    const colon = rawName.indexOf(":");
    if (colon === -1) {
      if (!bareMap.has(rawName)) {
        bareMap.set(rawName, node);
      }
    } else {
      const base = rawName.slice(colon + 1);
      if (base) {
        namespaced.push({ full: rawName, base, node });
      }
    }
  }

  const finalMap = new Map<string, RawCommandNode>(bareMap);
  for (const entry of namespaced) {
    if (!bareMap.has(entry.base) && !finalMap.has(entry.full)) {
      finalMap.set(entry.full, entry.node);
    }
  }

  const formatted = [...finalMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, node]) => formatCommandSignature(name, node, nodes));

  return {
    commands: formatted.slice(0, Math.max(1, maxCommands)),
    totalCount: formatted.length,
  };
}

/**
 * Strips legacy Minecraft section-sign formatting codes and normalizes whitespace.
 */
export function cleanMinecraftText(raw: string): string {
  return raw.replace(MC_COLOR_CODE_RE, "").replace(/\s+/g, " ").trim();
}

/**
 * Classifies a server `messagestr` line while ignoring regular player chat/whispers
 * (which are handled separately by `bot.on("chat")` and `bot.on("whisper")`).
 */
export function classifySystemMessage(
  rawMsg: string,
  botUsername?: string,
): ClassifiedSystemMessage | null {
  const text = cleanMinecraftText(rawMsg);
  if (!text) return null;

  if (PLAYER_CHAT_LINE_RE.test(text) || VANILLA_WHISPER_LINE_RE.test(text)) {
    return null;
  }
  if (botUsername && text.startsWith(`<${botUsername}>`)) {
    return null;
  }

  if (RESPAWN_SET_RE.test(text)) {
    return { kind: "respawn_set", text };
  }
  if (AUTH_OR_BLOCKED_RE.test(text)) {
    return { kind: "auth_or_blocked", text };
  }
  if (ACTION_REQUEST_RE.test(text)) {
    return { kind: "action_request", text };
  }
  return { kind: "generic_system", text };
}

function collectComponentText(node: unknown, out: string[], depth: number): void {
  if (depth > 28 || node === null || node === undefined) return;
  if (typeof node === "string") {
    const trimmed = cleanMinecraftText(node);
    if (trimmed) out.push(trimmed);
    return;
  }
  if (typeof node === "number" || typeof node === "boolean") {
    out.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectComponentText(item, out, depth + 1);
    }
    return;
  }
  if (typeof node === "object") {
    const rec = node as Record<string, unknown>;
    // 1.21.4 prismarine-nbt wrapper: `{ type: "string"|"compound"|"list", value: ... }`
    if ("type" in rec && "value" in rec) {
      const tagType = rec["type"];
      if (tagType === "byte" || tagType === "short" || tagType === "int" || tagType === "long" || tagType === "float" || tagType === "double") {
        return;
      }
      const inner = rec["value"];
      if (tagType === "list" && inner && typeof inner === "object" && "value" in (inner as Record<string, unknown>)) {
        collectComponentText((inner as Record<string, unknown>)["value"], out, depth + 1);
        return;
      }
      collectComponentText(inner, out, depth + 1);
      return;
    }

    if ("text" in rec) {
      collectComponentText(rec["text"], out, depth + 1);
    }
    if ("translate" in rec) {
      const trParts: string[] = [];
      collectComponentText(rec["translate"], trParts, depth + 1);
      const hasText = "text" in rec;
      if (!hasText && trParts.length > 0) {
        out.push(trParts.join(" "));
      }
      if ("with" in rec) {
        collectComponentText(rec["with"], out, depth + 1);
      }
    }
    if ("extra" in rec) {
      collectComponentText(rec["extra"], out, depth + 1);
    }
  }
}

/**
 * Extracts clean plain text from strings, JSON chat components, or deeply nested
 * Minecraft 1.21.4 NBT compound chat components. Returns `""` for whitespace-only/empty
 * decorative components instead of leaking raw NBT JSON.
 */
export function extractComponentPlainText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const parts: string[] = [];
        collectComponentText(parsed, parts, 0);
        return parts.join(" ").replace(/\s+/g, " ").trim();
      } catch {
        return cleanMinecraftText(trimmed);
      }
    }
    return cleanMinecraftText(trimmed);
  }
  const parts: string[] = [];
  collectComponentText(raw, parts, 0);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Extracts a human-readable disconnect/kick message from strings, JSON chat components,
 * or Minecraft 1.21.4 NBT compound packets (preventing `[object Object]`).
 */
export function extractDisconnectReason(reason: unknown): string {
  if (reason === null || reason === undefined) {
    return "disconnected by server";
  }
  const plain = extractComponentPlainText(reason);
  if (plain) return plain;
  if (typeof reason === "string") {
    return cleanMinecraftText(reason) || "disconnected by server";
  }
  try {
    return cleanMinecraftText(JSON.stringify(reason)).slice(0, 240);
  } catch {
    return "disconnected by server";
  }
}
