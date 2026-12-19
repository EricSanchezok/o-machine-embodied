package dev.omachine.watch;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.bukkit.GameMode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

final class WatchLogicTest {

    @Test
    void startSafetyBlocksCombatFallLavaAndVehicleAbuse() {
        assertEquals(
                WatchPolicy.StartGuardFailure.NONE,
                WatchPolicy.evaluateStartSafety(false, false, false, true, false, false, false, 0.0f, 6_000L)
        );
        assertEquals(
                WatchPolicy.StartGuardFailure.RECENT_DAMAGE,
                WatchPolicy.evaluateStartSafety(false, false, false, true, false, false, false, 0.0f, 2_500L)
        );
        assertEquals(
                WatchPolicy.StartGuardFailure.FALLING,
                WatchPolicy.evaluateStartSafety(false, false, false, false, false, false, false, 4.0f, 10_000L)
        );
        assertEquals(
                WatchPolicy.StartGuardFailure.IN_LAVA,
                WatchPolicy.evaluateStartSafety(false, false, true, true, false, false, false, 0.0f, -1L)
        );
        assertEquals(
                WatchPolicy.StartGuardFailure.IN_VEHICLE,
                WatchPolicy.evaluateStartSafety(false, true, false, true, false, false, false, 0.0f, -1L)
        );
        // Swimming / gliding / flying should not be blocked as falling
        assertEquals(
                WatchPolicy.StartGuardFailure.NONE,
                WatchPolicy.evaluateStartSafety(false, false, false, false, true, false, false, 5.0f, -1L)
        );
    }

    @Test
    void orbitClampEnforcesTwelveBlockSphereAndReturnsNullInside() {
        WatchPolicy.Vec3 target = new WatchPolicy.Vec3(100.0, 64.0, -50.0);
        assertNull(WatchPolicy.clampToOrbitSphere(new WatchPolicy.Vec3(105.0, 66.0, -50.0), target, 12.0));

        WatchPolicy.Vec3 far = new WatchPolicy.Vec3(120.0, 64.0, -50.0);
        WatchPolicy.Vec3 clamped = WatchPolicy.clampToOrbitSphere(far, target, 12.0);
        assertNotNull(clamped);
        double dist = Math.hypot(clamped.x() - target.x(), clamped.z() - target.z());
        assertTrue(dist > 10.5 && dist < 12.0, "Clamped orbit distance should sit softly inside 12m: " + dist);
    }

    @Test
    void behindCameraAndLookAnglesPointTowardTarget() {
        // Yaw 0 faces +Z, so behind is -Z
        WatchPolicy.Vec3 target = new WatchPolicy.Vec3(0.0, 64.0, 0.0);
        WatchPolicy.Vec3 cam = WatchPolicy.computeBehindCamera(target, 0.0f, 3.5, 1.5);
        assertEquals(0.0, cam.x(), 1e-6);
        assertEquals(65.5, cam.y(), 1e-6);
        assertEquals(-3.5, cam.z(), 1e-6);

        float[] angles = WatchPolicy.computeLookAngles(cam, new WatchPolicy.Vec3(0.0, 65.4, 0.0));
        assertEquals(0.0f, angles[0], 0.1f);
        assertTrue(angles[1] > -5.0f && angles[1] < 10.0f);
    }

    @Test
    void blockedCommandsPreventTeleportDesyncWhileAllowingWatchAndChat() {
        assertTrue(WatchPolicy.isBlockedWhileWatching("/tpa Emily"));
        assertTrue(WatchPolicy.isBlockedWhileWatching("/essentials:spawn"));
        assertTrue(WatchPolicy.isBlockedWhileWatching("/race join"));
        assertTrue(WatchPolicy.isBlockedWhileWatching("/tt Club"));
        assertFalse(WatchPolicy.isBlockedWhileWatching("/watch stop"));
        assertFalse(WatchPolicy.isBlockedWhileWatching("/unwatch"));
        assertFalse(WatchPolicy.isBlockedWhileWatching("/msg Emily hello"));
    }

    @Test
    void storageRoundTripsOriginsAndPrivacyOptOuts(@TempDir Path temp) throws IOException {
        WatchStorage storage = new WatchStorage(temp);
        UUID alice = UUID.randomUUID();
        UUID bob = UUID.randomUUID();

        Map<UUID, WatchOrigin> origins = new LinkedHashMap<>();
        origins.put(alice, new WatchOrigin("world_nether", 12.5, 70.0, -44.25, 90.0f, -15.0f, GameMode.SURVIVAL, false, false));
        storage.saveOrigins(origins);

        Map<UUID, WatchOrigin> loaded = storage.loadOrigins();
        assertEquals(1, loaded.size());
        WatchOrigin restored = loaded.get(alice);
        assertNotNull(restored);
        assertEquals("world_nether", restored.worldName());
        assertEquals(12.5, restored.x(), 1e-6);
        assertEquals(GameMode.SURVIVAL, restored.gameMode());

        storage.saveOptOutPlayers(Set.of(bob));
        assertEquals(Set.of(bob), storage.loadOptOutPlayers());
    }
}
