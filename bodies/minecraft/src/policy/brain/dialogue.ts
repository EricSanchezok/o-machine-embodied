import { type BodyInvokeToolCommand, type BodyToolResult, textPart } from "@omachine/body-sdk";
import { errorToolResult, type MinecraftToolHost } from "./tool_helpers.js";

function formatUtcIso(ms: number): string {
  try {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch {
    return String(ms);
  }
}

function formatNewDialogueNotice(
  host: MinecraftToolHost,
  sinceWatermark: number,
): { detail: string; privacyReminder: string; latestRelevantSeq: number } {
  const dialogue = host.getObservationStore().dialogue;
  const redactor = host.getRedactor();
  const newer = dialogue.relevantSince(sinceWatermark);
  const hasWhisper = newer.some((u) => u.channel === "whisper");
  const lines = newer.map((u) => {
    const utc = formatUtcIso(u.received_at_ms);
    const text = redactor.scrub(u.text);
    if (u.channel === "whisper") {
      const peer = u.peer ?? u.speaker;
      return `- [${utc} #${u.sequence} PRIVATE WHISPER from ${peer}] ${text}`;
    }
    return `- [${utc} #${u.sequence}] ${u.speaker}: ${text}`;
  });
  const detail =
    lines.length > 0
      ? `\n${lines.join("\n")}\n`
      : "\n(New relevant player dialogue arrived; check recent conversation.)\n";
  const privacyReminder = hasWhisper
    ? " Keep private whisper content out of public chat and reply privately with whisper_to."
    : "";
  return { detail, privacyReminder, latestRelevantSeq: dialogue.latestRelevantSeq };
}

// Capture once before any await. Queueing and packet pacing must not advance a call's authority.
export function watchDialogue(host: MinecraftToolHost, command: BodyInvokeToolCommand, gated = true) {
  const dialogue = host.getObservationStore().dialogue;
  const since = (gated ? command.dialogue_watermark : undefined) ?? dialogue.latestRelevantSeq;
  const changed = () => dialogue.latestRelevantSeq > since;

  async function withUpdate(result: BodyToolResult): Promise<BodyToolResult> {
    await host.flushPendingDialogue().catch(() => {});
    const { detail, privacyReminder, latestRelevantSeq } = formatNewDialogueNotice(host, since);
    return {
      ...result,
      dialogue_watermark: latestRelevantSeq,
      parts: [
        ...(result.parts ?? []),
        textPart(`New dialogue arrived.${detail}Reconsider the next step.${privacyReminder}`),
      ],
    };
  }

  function blocked(label: string) {
    return withUpdate(
      errorToolResult(command.call_id, `[dialogue_interrupted] ${label} stopped before submission.`, {
        effect: "not_submitted",
      }),
    );
  }

  return { changed, withUpdate, blocked };
}
