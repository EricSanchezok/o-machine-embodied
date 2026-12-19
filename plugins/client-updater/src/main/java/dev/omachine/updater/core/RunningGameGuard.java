package dev.omachine.updater.core;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;
import java.util.Optional;
import java.util.stream.Stream;

/**
 * Detects whether a Minecraft client process is actively using the target instance directory so
 * the updater never collides with locked Windows JAR handles or live game state.
 */
public final class RunningGameGuard {
    private RunningGameGuard() {}

    public static boolean isInstanceLikelyRunning(Path instanceDir) {
        if (instanceDir == null || !Files.isDirectory(instanceDir)) {
            return false;
        }
        Path norm = instanceDir.toAbsolutePath().normalize();
        String normLower = norm.toString().toLowerCase(Locale.ROOT);
        long selfPid = ProcessHandle.current().pid();

        // 1. Inspect live JVM processes targeting this instance directory.
        try {
            boolean matchedProcess = ProcessHandle.allProcesses()
                    .filter(p -> p.pid() != selfPid && p.isAlive())
                    .map(p -> p.info().commandLine())
                    .flatMap(Optional::stream)
                    .map(cmd -> cmd.toLowerCase(Locale.ROOT))
                    .anyMatch(cmd -> cmd.contains(normLower)
                            && (cmd.contains("fabric") || cmd.contains("minecraft") || cmd.contains("knotclient")));
            if (matchedProcess) {
                return true;
            }
        } catch (Exception ignored) {
            // Fall through to file-lock probe.
        }

        // 2. Check exclusive write-open on up to 3 existing mod JARs (catches Windows open-JAR locks).
        Path modsDir = norm.resolve("mods");
        if (Files.isDirectory(modsDir)) {
            try (Stream<Path> s = Files.list(modsDir)) {
                ListHolder holder = new ListHolder();
                s.filter(p -> Files.isRegularFile(p) && p.getFileName().toString().endsWith(".jar"))
                        .limit(3)
                        .forEach(p -> {
                            if (isLocked(p)) {
                                holder.locked = true;
                            }
                        });
                if (holder.locked) {
                    return true;
                }
            } catch (IOException ignored) {
                // Ignore scan failures.
            }
        }
        return false;
    }

    private static boolean isLocked(Path jar) {
        try (RandomAccessFile raf = new RandomAccessFile(jar.toFile(), "rw");
             FileChannel ch = raf.getChannel()) {
            FileLock lock = ch.tryLock();
            if (lock == null) {
                return true;
            }
            lock.release();
            return false;
        } catch (IOException e) {
            return true;
        }
    }

    private static final class ListHolder {
        boolean locked = false;
    }
}
