package dev.omachine.watch;

import java.util.Locale;
import java.util.Set;

/**
 * Pure domain math and anti-abuse rules for safe survival spectating (unit-tested without a live
 * Bukkit server).
 */
public final class WatchPolicy {
    public static final double MAX_ORBIT_RADIUS = 12.0;
    public static final double HARD_SNAP_RADIUS = 24.0;
    public static final long COMBAT_COOLDOWN_MS = 5_000L;
    public static final float MAX_SAFE_FALL_DISTANCE = 2.5f;

    private static final Set<String> BLOCKED_TELEPORT_COMMANDS = Set.of(
            "tp", "tpa", "tpahere", "tpaccept", "tpo", "tppos",
            "spawn", "home", "homes", "sethome", "back", "warp", "warps",
            "race", "tt", "ttc", "re", "reset", "circuit", "event", "heat", "round",
            "waystone", "waystones", "mvtp", "rtp", "wild"
    );

    public record Vec3(double x, double y, double z) {}

    public enum StartGuardFailure {
        NONE,
        RECENT_DAMAGE,
        FALLING,
        IN_LAVA,
        IN_VEHICLE,
        DEAD
    }

    private WatchPolicy() {}

    public static StartGuardFailure evaluateStartSafety(
            boolean dead,
            boolean inVehicle,
            boolean inLava,
            boolean onGround,
            boolean swimming,
            boolean gliding,
            boolean flying,
            float fallDistance,
            long millisSinceLastDamage
    ) {
        if (dead) {
            return StartGuardFailure.DEAD;
        }
        if (inVehicle) {
            return StartGuardFailure.IN_VEHICLE;
        }
        if (inLava) {
            return StartGuardFailure.IN_LAVA;
        }
        if (millisSinceLastDamage >= 0 && millisSinceLastDamage < COMBAT_COOLDOWN_MS) {
            return StartGuardFailure.RECENT_DAMAGE;
        }
        if (!onGround && !swimming && !gliding && !flying && fallDistance > MAX_SAFE_FALL_DISTANCE) {
            return StartGuardFailure.FALLING;
        }
        return StartGuardFailure.NONE;
    }

    /**
     * Clamps a 3rd-person spectator position onto the sphere of {@code maxRadius} blocks around
     * {@code target}. Returns {@code null} when already safely within range.
     */
    public static Vec3 clampToOrbitSphere(Vec3 watcher, Vec3 target, double maxRadius) {
        double dx = watcher.x() - target.x();
        double dy = watcher.y() - target.y();
        double dz = watcher.z() - target.z();
        double distSq = dx * dx + dy * dy + dz * dz;
        if (distSq <= maxRadius * maxRadius) {
            return null;
        }
        double dist = Math.sqrt(distSq);
        double targetDist = Math.max(1.5, maxRadius - 0.75);
        double scale = targetDist / dist;
        return new Vec3(
                target.x() + dx * scale,
                target.y() + dy * scale,
                target.z() + dz * scale
        );
    }

    /**
     * Computes a comfortable 3rd-person camera position slightly behind and above the target's
     * facing direction (Minecraft yaw convention: 0 = +Z, 90 = -X, 180 = -Z, -90 = +X).
     */
    public static Vec3 computeBehindCamera(Vec3 targetFeet, float targetYawDeg, double distanceBack, double heightUp) {
        double rad = Math.toRadians(targetYawDeg);
        double forwardX = -Math.sin(rad);
        double forwardZ = Math.cos(rad);
        return new Vec3(
                targetFeet.x() - forwardX * distanceBack,
                targetFeet.y() + heightUp,
                targetFeet.z() - forwardZ * distanceBack
        );
    }

    /**
     * Computes Minecraft yaw/pitch angles so the camera faces {@code lookAt} from {@code cameraEye}.
     */
    public static float[] computeLookAngles(Vec3 cameraEye, Vec3 lookAt) {
        double dx = lookAt.x() - cameraEye.x();
        double dy = lookAt.y() - cameraEye.y();
        double dz = lookAt.z() - cameraEye.z();
        double horiz = Math.sqrt(dx * dx + dz * dz);
        float yaw = (float) Math.toDegrees(Math.atan2(-dx, dz));
        float pitch = (float) -Math.toDegrees(Math.atan2(dy, Math.max(1e-6, horiz)));
        return new float[]{yaw, Math.max(-90.0f, Math.min(90.0f, pitch))};
    }

    public static boolean isBlockedWhileWatching(String rawCommandLine) {
        if (rawCommandLine == null) {
            return false;
        }
        String trimmed = rawCommandLine.trim();
        if (trimmed.startsWith("/")) {
            trimmed = trimmed.substring(1);
        }
        if (trimmed.isEmpty()) {
            return false;
        }
        String label = trimmed.split("\\s+", 2)[0].toLowerCase(Locale.ROOT);
        int colon = label.indexOf(':');
        if (colon >= 0) {
            label = label.substring(colon + 1);
        }
        return BLOCKED_TELEPORT_COMMANDS.contains(label);
    }
}
