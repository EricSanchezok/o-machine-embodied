package dev.omachine.bubble;

import org.bukkit.command.PluginCommand;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.PlayerDeathEvent;
import org.bukkit.event.player.PlayerChangedWorldEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Lightweight, zero-dependency Paper 1.21.4 plugin rendering modern 3D overhead thought bubbles
 * and ambient status capsules using native {@link org.bukkit.entity.TextDisplay} entities.
 */
public final class ThoughtBubblePlugin extends JavaPlugin implements Listener {
    private BubbleManager manager;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        this.manager = new BubbleManager(this);
        this.manager.start();

        PluginCommand cmd = getCommand("om-bubble");
        if (cmd != null) {
            BubbleCommand executor = new BubbleCommand(this, manager);
            cmd.setExecutor(executor);
            cmd.setTabCompleter(executor);
        }
        getServer().getPluginManager().registerEvents(this, this);
    }

    @Override
    public void onDisable() {
        if (this.manager != null) {
            this.manager.shutdown();
            this.manager = null;
        }
    }

    @EventHandler
    public void onPlayerQuit(PlayerQuitEvent event) {
        manager.removeImmediate(event.getPlayer().getUniqueId());
    }

    @EventHandler
    public void onPlayerDeath(PlayerDeathEvent event) {
        manager.removeImmediate(event.getEntity().getUniqueId());
    }

    @EventHandler
    public void onPlayerChangedWorld(PlayerChangedWorldEvent event) {
        manager.handleWorldChange(event.getPlayer());
    }

    @EventHandler
    public void onPlayerRespawn(PlayerRespawnEvent event) {
        manager.reapplyOwnerVisibility(event.getPlayer());
    }

    @EventHandler
    public void onPlayerJoin(PlayerJoinEvent event) {
        manager.syncViewerVisibility(event.getPlayer());
    }
}
