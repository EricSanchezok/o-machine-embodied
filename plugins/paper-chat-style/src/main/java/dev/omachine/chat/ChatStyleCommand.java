package dev.omachine.chat;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import net.kyori.adventure.text.Component;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.command.TabCompleter;
import org.bukkit.entity.Player;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

/**
 * Clean `/om-chat` command handler:
 *
 * <ul>
 *   <li>{@code /om-chat color <preset|#RRGGBB>} — update your own calm chat color live</li>
 *   <li>{@code /om-chat timestamp <on|off>} — toggle local {@code [HH:mm]} prefixes for your own view</li>
 *   <li>{@code /om-chat preview} — print a local preview of the palette in your chat</li>
 *   <li>{@code /om-chat reload} — hot-reload {@code config.yml} (OP / {@code om.chat.admin})</li>
 * </ul>
 */
public final class ChatStyleCommand implements CommandExecutor, TabCompleter {
    private final ChatPalette palette;
    private final ChatFormatter formatter;

    public ChatStyleCommand(ChatPalette palette, ChatFormatter formatter) {
        this.palette = palette;
        this.formatter = formatter;
    }

    @Override
    public boolean onCommand(
        @NotNull CommandSender sender,
        @NotNull Command command,
        @NotNull String label,
        @NotNull String[] args
    ) {
        ChatPalette.Snapshot snap = palette.snapshot();
        if (args.length == 0) {
            sendUsage(sender, snap);
            return true;
        }
        String sub = args[0].toLowerCase(Locale.ROOT);
        switch (sub) {
            case "reload" -> {
                if (!sender.hasPermission("om.chat.admin")) {
                    sender.sendMessage(Component.text("需要管理员权限才能重载聊天配置。", snap.mutedColor()));
                    return true;
                }
                palette.reload();
                sender.sendMessage(Component.text("✓ 已热重载 om-chat-style 配置。", palette.snapshot().joinPlusColor()));
                return true;
            }
            case "preview" -> {
                if (!(sender instanceof Player player)) {
                    sender.sendMessage(Component.text("请在游戏客户端内运行 /om-chat preview。", snap.mutedColor()));
                    return true;
                }
                for (Component line : formatter.buildPreview(player)) {
                    player.sendMessage(line);
                }
                return true;
            }
            case "timestamp" -> {
                if (!(sender instanceof Player player)) {
                    return true;
                }
                boolean next;
                if (args.length >= 2) {
                    String val = args[1].toLowerCase(Locale.ROOT);
                    if (val.equals("on") || val.equals("true")) {
                        next = true;
                    } else if (val.equals("off") || val.equals("false")) {
                        next = false;
                    } else {
                        player.sendMessage(Component.text("用法：/om-chat timestamp <on|off>", snap.mutedColor()));
                        return true;
                    }
                } else {
                    next = !palette.wantsTimestamp(player.getUniqueId());
                }
                palette.setViewerTimestamp(player.getUniqueId(), next);
                String note = next ? "已为你开启公屏简短时间戳 [HH:mm]" : "已为你关闭公屏时间戳（悬停名字仍可查看）";
                player.sendMessage(Component.text("· " + note, snap.hoverHintColor()));
                return true;
            }
            case "color" -> {
                if (!(sender instanceof Player player)) {
                    return true;
                }
                if (args.length < 2) {
                    String presets = String.join(" / ", palette.presetNames());
                    player.sendMessage(Component.text("用法：/om-chat color <" + presets + " | #RRGGBB>", snap.mutedColor()));
                    return true;
                }
                ChatPalette.SpeakerStyle updated = palette.setPlayerColor(player.getName(), args[1]);
                if (updated == null) {
                    String presets = String.join(" / ", palette.presetNames());
                    player.sendMessage(Component.text("无效颜色。可选预设：" + presets + "，或十六进制如 #E8C57B", snap.mutedColor()));
                    return true;
                }
                player.sendMessage(
                    Component.text()
                        .append(Component.text("· 已更新你的聊天配色：", snap.mutedColor()))
                        .append(Component.text(player.getName(), updated.nameColor()))
                        .append(Component.text(" " + snap.separator() + " ", snap.separatorColor()))
                        .append(Component.text("示例消息效果", updated.bodyColor()))
                        .build()
                );
                return true;
            }
            default -> {
                sendUsage(sender, snap);
                return true;
            }
        }
    }

    private void sendUsage(CommandSender sender, ChatPalette.Snapshot snap) {
        sender.sendMessage(Component.text(
            "用法：/om-chat <color <preset|#RRGGBB> | timestamp <on|off> | preview"
                + (sender.hasPermission("om.chat.admin") ? " | reload" : "") + ">",
            snap.mutedColor()
        ));
    }

    @Override
    public @Nullable List<String> onTabComplete(
        @NotNull CommandSender sender,
        @NotNull Command command,
        @NotNull String label,
        @NotNull String[] args
    ) {
        if (args.length == 1) {
            List<String> subs = new ArrayList<>(List.of("color", "timestamp", "preview"));
            if (sender.hasPermission("om.chat.admin")) {
                subs.add("reload");
            }
            return filterPrefix(subs, args[0]);
        }
        if (args.length == 2) {
            String sub = args[0].toLowerCase(Locale.ROOT);
            if (sub.equals("color")) {
                return filterPrefix(palette.presetNames(), args[1]);
            }
            if (sub.equals("timestamp")) {
                return filterPrefix(List.of("on", "off"), args[1]);
            }
        }
        return Collections.emptyList();
    }

    private static List<String> filterPrefix(List<String> candidates, String rawPrefix) {
        String prefix = rawPrefix.toLowerCase(Locale.ROOT);
        List<String> out = new ArrayList<>();
        for (String c : candidates) {
            if (c.toLowerCase(Locale.ROOT).startsWith(prefix)) {
                out.add(c);
            }
        }
        return out;
    }
}
