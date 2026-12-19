package dev.omachine.watch;

import org.bukkit.Bukkit;
import org.bukkit.GameMode;
import org.bukkit.Location;
import org.bukkit.World;

/**
 * Immutable snapshot of a player's pre-watch state persisted to disk so crashes, disconnects, or
 * server restarts can never leave a player trapped in Spectator mode.
 */
public record WatchOrigin(
        String worldName,
        double x,
        double y,
        double z,
        float yaw,
        float pitch,
        GameMode gameMode,
        boolean allowFlight,
        boolean flying
) {
    public static WatchOrigin fromLocation(
            Location loc,
            GameMode gameMode,
            boolean allowFlight,
            boolean flying
    ) {
        String world = loc.getWorld() != null ? loc.getWorld().getName() : "world";
        GameMode safeMode = gameMode == GameMode.SPECTATOR ? GameMode.SURVIVAL : gameMode;
        return new WatchOrigin(
                world,
                loc.getX(),
                loc.getY(),
                loc.getZ(),
                loc.getYaw(),
                loc.getPitch(),
                safeMode,
                allowFlight,
                flying
        );
    }

    public Location toLocation() {
        World w = Bukkit.getWorld(worldName);
        if (w == null && !Bukkit.getWorlds().isEmpty()) {
            w = Bukkit.getWorlds().get(0);
        }
        if (w == null) {
            return null;
        }
        return new Location(w, x, y, z, yaw, pitch);
    }
}
