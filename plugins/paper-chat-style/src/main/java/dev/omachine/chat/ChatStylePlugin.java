package dev.omachine.chat;

import io.papermc.paper.event.player.AsyncChatEvent;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.Sound;
import org.bukkit.command.PluginCommand;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Zero-dependency Paper 1.21.4 chat typography plugin rendering calm, natural RGB chat while
 * staying 100% compatible with ChatHeads and Mineflayer clients.
 */
public final class ChatStylePlugin extends JavaPlugin implements Listener {
    private final ConcurrentHashMap<UUID, ChatFormatter.OnlineMember> onlineMembers =
        new ConcurrentHashMap<>();
    private ChatPalette palette;
    private ChatFormatter formatter;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        this.palette = new ChatPalette(this);
        this.formatter = new ChatFormatter(this.palette);

        for (Player p : getServer().getOnlinePlayers()) {
            onlineMembers.put(p.getUniqueId(), new ChatFormatter.OnlineMember(p.getName(), p.getUniqueId()));
        }

        PluginCommand cmd = getCommand("om-chat");
        if (cmd != null) {
            ChatStyleCommand executor = new ChatStyleCommand(this.palette, this.formatter);
            cmd.setExecutor(executor);
            cmd.setTabCompleter(executor);
        }
        getServer().getPluginManager().registerEvents(this, this);
    }

    @Override
    public void onDisable() {
        onlineMembers.clear();
    }

    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void onAsyncChat(AsyncChatEvent event) {
        List<ChatFormatter.OnlineMember> members = List.copyOf(onlineMembers.values());
        event.renderer((source, sourceDisplayName, message, viewer) ->
            formatter.formatPublicChat(source, message, viewer, members)
        );

        ChatPalette.Snapshot snap = palette.snapshot();
        if (snap.mentionSound()) {
            String plain = PlainTextComponentSerializer.plainText().serialize(event.message());
            List<UUID> mentioned = formatter.findMentionedTargets(event.getPlayer().getName(), plain, members);
            if (!mentioned.isEmpty()) {
                Bukkit.getScheduler().runTask(this, () -> {
                    for (UUID targetId : mentioned) {
                        Player target = getServer().getPlayer(targetId);
                        if (target != null && target.isOnline()) {
                            target.playSound(target.getLocation(), Sound.BLOCK_NOTE_BLOCK_CHIME, 0.25f, 1.35f);
                        }
                    }
                });
            }
        }
    }

    @EventHandler(priority = EventPriority.HIGH)
    public void onPlayerJoin(PlayerJoinEvent event) {
        Player player = event.getPlayer();
        onlineMembers.put(player.getUniqueId(), new ChatFormatter.OnlineMember(player.getName(), player.getUniqueId()));
        if (palette.snapshot().styleJoinQuit() && event.joinMessage() != null) {
            event.joinMessage(formatter.formatJoin(player));
        }
    }

    @EventHandler(priority = EventPriority.HIGH)
    public void onPlayerQuit(PlayerQuitEvent event) {
        Player player = event.getPlayer();
        onlineMembers.remove(player.getUniqueId());
        palette.clearViewerPreference(player.getUniqueId());
        if (palette.snapshot().styleJoinQuit() && event.quitMessage() != null) {
            event.quitMessage(formatter.formatQuit(player));
        }
    }
}
