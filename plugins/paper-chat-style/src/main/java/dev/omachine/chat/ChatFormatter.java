package dev.omachine.chat;

import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import net.kyori.adventure.audience.Audience;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.TextComponent;
import net.kyori.adventure.text.event.ClickEvent;
import net.kyori.adventure.text.event.HoverEvent;
import net.kyori.adventure.text.format.TextDecoration;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.entity.Player;
import org.jetbrains.annotations.Nullable;

/**
 * Pure Adventure component renderer for calm, natural RGB public chat, inline CJK-safe mention
 * tinting, hover cards, and understated join/quit notices.
 */
public final class ChatFormatter {
    private static final DateTimeFormatter TIME_FMT = DateTimeFormatter.ofPattern("HH:mm");

    public record OnlineMember(String name, UUID uuid) {}

    private final ChatPalette palette;

    public ChatFormatter(ChatPalette palette) {
        this.palette = palette;
    }

    public Component formatPublicChat(
        Player source,
        Component rawMessage,
        Audience viewer,
        List<OnlineMember> onlineMembers
    ) {
        String plain = PlainTextComponentSerializer.plainText().serialize(rawMessage);
        boolean includeTimestamp =
            viewer instanceof Player viewerPlayer && palette.wantsTimestamp(viewerPlayer.getUniqueId());
        return formatChatLine(source.getName(), source.getUniqueId(), plain, includeTimestamp, onlineMembers);
    }

    public Component formatChatLine(
        String speakerName,
        @Nullable UUID speakerUuid,
        String plainMessage,
        boolean includeTimestamp,
        List<OnlineMember> onlineMembers
    ) {
        ChatPalette.Snapshot snap = palette.snapshot();
        ChatPalette.SpeakerStyle style = palette.resolve(speakerName, speakerUuid);
        String timeStr = ZonedDateTime.now(snap.timezone()).format(TIME_FMT);

        TextComponent.Builder out = Component.text();
        if (includeTimestamp) {
            out.append(Component.text("[" + timeStr + "] ", snap.timestampColor()));
        }

        // Hover card: clean 2-line metadata (name + optional role + timestamp, click-to-whisper hint).
        TextComponent.Builder hover = Component.text()
            .append(Component.text(speakerName, style.nameColor()));
        if (style.roleLabel() != null) {
            hover.append(Component.text(" · " + style.roleLabel(), snap.mutedColor()));
        }
        hover
            .append(Component.text(" · " + timeStr, snap.timestampColor()))
            .append(Component.newline())
            .append(Component.text(snap.hoverHint(), snap.hoverHintColor()));

        Component nameComp = Component.text(speakerName, style.nameColor())
            .decoration(TextDecoration.BOLD, snap.boldNames())
            .hoverEvent(HoverEvent.showText(hover.build()))
            .clickEvent(ClickEvent.suggestCommand("/msg " + speakerName + " "));

        Component sepComp = Component.text(" " + snap.separator() + " ", snap.separatorColor())
            .decoration(TextDecoration.BOLD, false);

        Component bodyComp = formatMessageBody(plainMessage, style, snap, onlineMembers);

        return out.append(nameComp).append(sepComp).append(bodyComp).build();
    }

    public Component formatJoin(Player player) {
        ChatPalette.Snapshot snap = palette.snapshot();
        ChatPalette.SpeakerStyle style = palette.resolve(player.getName(), player.getUniqueId());
        return Component.text()
            .append(Component.text("+ ", snap.joinPlusColor()))
            .append(Component.text(player.getName(), style.nameColor()))
            .append(Component.text(" " + snap.joinText(), snap.mutedColor()))
            .build();
    }

    public Component formatQuit(Player player) {
        ChatPalette.Snapshot snap = palette.snapshot();
        return Component.text()
            .append(Component.text("- ", snap.separatorColor()))
            .append(Component.text(player.getName(), snap.hoverHintColor()))
            .append(Component.text(" " + snap.quitText(), snap.mutedColor()))
            .build();
    }

    public List<Component> buildPreview(Player viewer) {
        boolean ts = palette.wantsTimestamp(viewer.getUniqueId());
        List<OnlineMember> sampleMembers = List.of(
            new OnlineMember("Eric", UUID.nameUUIDFromBytes("Eric".getBytes())),
            new OnlineMember("Emily", UUID.nameUUIDFromBytes("Emily".getBytes())),
            new OnlineMember("CodexBuild", UUID.nameUUIDFromBytes("CodexBuild".getBytes()))
        );
        ChatPalette.Snapshot snap = palette.snapshot();
        List<Component> lines = new ArrayList<>();
        lines.add(Component.text("─ 聊天排版预览（悬停名字可看时间与私聊） ─", snap.mutedColor()));
        lines.add(formatChatLine("Eric", sampleMembers.get(0).uuid(), "为啥又做了这么多铁剑呢？", ts, sampleMembers));
        lines.add(formatChatLine(
            "Emily",
            sampleMembers.get(1).uuid(),
            "抱歉有点乱～给Eric新做了 1 把满耐久铁剑和 1 面盾，旧的要不要帮你收进储藏室？",
            ts,
            sampleMembers
        ));
        lines.add(formatChatLine(
            "CodexBuild",
            sampleMembers.get(2).uuid(),
            "储藏室屋檐已经补齐，Emily 可以随时放工具进去。",
            ts,
            sampleMembers
        ));
        lines.add(
            Component.text()
                .append(Component.text("+ ", snap.joinPlusColor()))
                .append(Component.text("Emily", palette.resolve("Emily", null).nameColor()))
                .append(Component.text(" " + snap.joinText(), snap.mutedColor()))
                .build()
        );
        return lines;
    }

    private Component formatMessageBody(
        String plainMessage,
        ChatPalette.SpeakerStyle speakerStyle,
        ChatPalette.Snapshot snap,
        List<OnlineMember> onlineMembers
    ) {
        if (!snap.highlightMentions() || onlineMembers.isEmpty() || plainMessage.isEmpty()) {
            return Component.text(plainMessage, speakerStyle.bodyColor());
        }

        List<OnlineMember> candidates = new ArrayList<>();
        Map<String, OnlineMember> byLower = new HashMap<>();
        for (OnlineMember m : onlineMembers) {
            if (m.name().length() >= 3) {
                candidates.add(m);
                byLower.put(m.name().toLowerCase(Locale.ROOT), m);
            }
        }
        if (candidates.isEmpty()) {
            return Component.text(plainMessage, speakerStyle.bodyColor());
        }
        // Sort longest username first so e.g. `EmilyBot` matches before `Emily`.
        candidates.sort(Comparator.comparingInt((OnlineMember m) -> m.name().length()).reversed());

        StringBuilder alternation = new StringBuilder();
        for (int i = 0; i < candidates.size(); i++) {
            if (i > 0) {
                alternation.append('|');
            }
            alternation.append(Pattern.quote(candidates.get(i).name()));
        }
        // ASCII identifier boundaries match seamlessly next to Chinese characters (e.g. `给Eric做的`)
        // without ever false-matching substrings inside English words (`American`, `chipped_anvil`).
        Pattern mentionPattern = Pattern.compile(
            "(?<![A-Za-z0-9_])@?(?i:" + alternation + ")(?![A-Za-z0-9_])"
        );
        Matcher matcher = mentionPattern.matcher(plainMessage);
        if (!matcher.find()) {
            return Component.text(plainMessage, speakerStyle.bodyColor());
        }

        TextComponent.Builder body = Component.text();
        int cursor = 0;
        do {
            if (matcher.start() > cursor) {
                body.append(Component.text(plainMessage.substring(cursor, matcher.start()), speakerStyle.bodyColor()));
            }
            String token = matcher.group();
            String bareName = token.startsWith("@") ? token.substring(1) : token;
            OnlineMember mentioned = byLower.get(bareName.toLowerCase(Locale.ROOT));
            if (mentioned != null) {
                ChatPalette.SpeakerStyle targetStyle = palette.resolve(mentioned.name(), mentioned.uuid());
                body.append(Component.text(token, targetStyle.nameColor()));
            } else {
                body.append(Component.text(token, speakerStyle.bodyColor()));
            }
            cursor = matcher.end();
        } while (matcher.find());

        if (cursor < plainMessage.length()) {
            body.append(Component.text(plainMessage.substring(cursor), speakerStyle.bodyColor()));
        }
        return body.build();
    }

    /** Returns online players explicitly mentioned in {@code plainMessage} (excluding the sender). */
    public List<UUID> findMentionedTargets(String senderName, String plainMessage, List<OnlineMember> onlineMembers) {
        if (plainMessage.isEmpty() || onlineMembers.isEmpty()) {
            return List.of();
        }
        List<UUID> targets = new ArrayList<>();
        for (OnlineMember m : onlineMembers) {
            if (m.name().equalsIgnoreCase(senderName) || m.name().length() < 3) {
                continue;
            }
            Pattern p = Pattern.compile(
                "(?<![A-Za-z0-9_])@?(?i:" + Pattern.quote(m.name()) + ")(?![A-Za-z0-9_])"
            );
            if (p.matcher(plainMessage).find()) {
                targets.add(m.uuid());
            }
        }
        return targets;
    }
}
