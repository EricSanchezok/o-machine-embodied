package dev.omachine.bubble;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import net.kyori.adventure.text.minimessage.MiniMessage;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.command.TabCompleter;
import org.bukkit.entity.Player;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

/**
 * Strictly silent `/om-bubble` handler bound 1:1 to the sending player's UUID.
 *
 * <ul>
 *   <li>{@code /om-bubble set <stage> <title> [| <detail>]} — creates or morphs the sender's bubble</li>
 *   <li>{@code /om-bubble clear} — smoothly fades out the sender's bubble</li>
 *   <li>{@code /om-bubble toggle} — toggles local visibility of all bubbles for the invoking player</li>
 * </ul>
 */
public final class BubbleCommand implements CommandExecutor, TabCompleter {
    private static final List<String> SUBCOMMANDS = List.of("set", "clear", "toggle");
    private static final List<String> STAGES = List.of(
        "thinking", "observe", "script", "design", "act", "respond", "ambient"
    );

    private final ThoughtBubblePlugin plugin;
    private final BubbleManager manager;

    public BubbleCommand(ThoughtBubblePlugin plugin, BubbleManager manager) {
        this.plugin = plugin;
        this.manager = manager;
    }

    @Override
    public boolean onCommand(
        @NotNull CommandSender sender,
        @NotNull Command command,
        @NotNull String label,
        @NotNull String[] args
    ) {
        if (!(sender instanceof Player player) || args.length == 0) {
            return true;
        }
        String sub = args[0].toLowerCase(Locale.ROOT);
        switch (sub) {
            case "set" -> {
                if (!isAllowedSender(player) || args.length < 3) {
                    return true;
                }
                BubbleManager.Stage stage = BubbleManager.Stage.parse(args[1]);
                String rawText = String.join(" ", Arrays.copyOfRange(args, 2, args.length)).trim();
                if (rawText.isEmpty()) {
                    manager.fadeOut(player.getUniqueId());
                    return true;
                }
                String title;
                String detail = null;
                int pipe = rawText.indexOf('|');
                if (pipe >= 0) {
                    title = rawText.substring(0, pipe).trim();
                    detail = rawText.substring(pipe + 1).trim();
                    if (detail.isEmpty()) {
                        detail = null;
                    }
                } else {
                    title = rawText;
                }
                if (title.isEmpty()) {
                    manager.fadeOut(player.getUniqueId());
                    return true;
                }
                manager.setBubble(player, stage, title, detail);
                return true;
            }
            case "clear" -> {
                if (isAllowedSender(player)) {
                    manager.fadeOut(player.getUniqueId());
                }
                return true;
            }
            case "toggle" -> {
                if (!player.hasPermission("om.bubble.toggle")) {
                    return true;
                }
                boolean visible = manager.toggleViewerVisibility(player);
                String msg = visible
                    ? "<#7DD3FC>✦ <#CBD5E1>已开启同伴头顶思考气泡"
                    : "<#64748B>✦ 已隐藏同伴头顶思考气泡（再次输入 /om-bubble toggle 恢复）";
                player.sendMessage(MiniMessage.miniMessage().deserialize(msg));
                return true;
            }
            default -> {
                return true;
            }
        }
    }

    private boolean isAllowedSender(Player player) {
        if (!player.hasPermission("om.bubble")) {
            return false;
        }
        List<String> allowlist = plugin.getConfig().getStringList("allowed-players");
        if (allowlist.isEmpty()) {
            return true;
        }
        String name = player.getName();
        for (String allowed : allowlist) {
            if (allowed != null && allowed.equalsIgnoreCase(name)) {
                return true;
            }
        }
        return false;
    }

    @Override
    public @Nullable List<String> onTabComplete(
        @NotNull CommandSender sender,
        @NotNull Command command,
        @NotNull String alias,
        @NotNull String[] args
    ) {
        if (args.length == 1) {
            return SUBCOMMANDS;
        }
        if (args.length == 2 && "set".equalsIgnoreCase(args[0])) {
            return STAGES;
        }
        return Collections.emptyList();
    }
}
