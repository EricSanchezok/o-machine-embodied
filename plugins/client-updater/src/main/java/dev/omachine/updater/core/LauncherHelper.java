package dev.omachine.updater.core;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Optional;

/**
 * Coordinates graceful PID wait handoff from an exiting Minecraft instance and detects installed
 * desktop launchers (Prism Launcher, Modrinth App, HMCL) for one-click post-update relaunch.
 */
public final class LauncherHelper {
    public record DetectedLauncher(String displayName, List<String> launchCommand) {}

    private LauncherHelper() {}

    /**
     * Polls until the given process ID exits (or {@code timeout} elapses), then waits briefly for
     * OS file handles on {@code mods/*.jar} to drain cleanly.
     *
     * @return {@code true} if the process exited cleanly before timeout, {@code false} if still alive.
     */
    public static boolean waitForPidExit(long pid, Duration timeout) throws InterruptedException {
        if (pid <= 0) {
            return true;
        }
        long deadline = System.nanoTime() + Math.max(1000L, timeout.toMillis()) * 1_000_000L;
        while (System.nanoTime() < deadline) {
            Optional<ProcessHandle> handle = ProcessHandle.of(pid);
            if (handle.isEmpty() || !handle.get().isAlive()) {
                // Brief settle pause so Windows releases lingering memory-mapped JAR handles.
                Thread.sleep(350L);
                return true;
            }
            Thread.sleep(150L);
        }
        return ProcessHandle.of(pid).map(h -> !h.isAlive()).orElse(true);
    }

    /**
     * Best-effort detection of the launcher owning {@code instanceDir} so the user can jump right
     * back into Minecraft after an update finishes.
     */
    public static Optional<DetectedLauncher> detectLauncher(Path instanceDir) {
        if (instanceDir == null) {
            return Optional.empty();
        }
        Path norm = instanceDir.toAbsolutePath().normalize();
        String pathLower = norm.toString().toLowerCase(Locale.ROOT);
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        boolean isMac = os.contains("mac");
        boolean isWin = os.contains("win");
        Path home = Path.of(System.getProperty("user.home", "."));

        // 1. Prism Launcher (supports direct `-l <instanceFolderName>` launch!)
        if (pathLower.contains("prismlauncher")) {
            String instanceName = resolvePrismInstanceName(norm);
            if (isMac) {
                Path app = firstExisting(
                        Path.of("/Applications/Prism Launcher.app"),
                        home.resolve("Applications/Prism Launcher.app")
                );
                if (app != null) {
                    List<String> cmd = new ArrayList<>(List.of("open", "-a", app.toString()));
                    if (instanceName != null && !instanceName.isBlank()) {
                        cmd.add("--args");
                        cmd.add("-l");
                        cmd.add(instanceName);
                    }
                    return Optional.of(new DetectedLauncher("Prism Launcher", cmd));
                }
            } else if (isWin) {
                String localApp = System.getenv("LOCALAPPDATA");
                String progFiles = System.getenv("ProgramFiles");
                Path exe = firstExisting(
                        localApp != null ? Path.of(localApp, "Programs", "PrismLauncher", "prismlauncher.exe") : null,
                        progFiles != null ? Path.of(progFiles, "PrismLauncher", "prismlauncher.exe") : null
                );
                if (exe != null) {
                    List<String> cmd = new ArrayList<>(List.of(exe.toString()));
                    if (instanceName != null && !instanceName.isBlank()) {
                        cmd.add("-l");
                        cmd.add(instanceName);
                    }
                    return Optional.of(new DetectedLauncher("Prism Launcher", cmd));
                }
            }
        }

        // 2. Modrinth App
        if (pathLower.contains("modrinth")) {
            if (isMac) {
                Path app = firstExisting(
                        Path.of("/Applications/Modrinth App.app"),
                        home.resolve("Applications/Modrinth App.app")
                );
                if (app != null) {
                    return Optional.of(new DetectedLauncher("Modrinth App", List.of("open", "-a", app.toString())));
                }
            } else if (isWin) {
                String localApp = System.getenv("LOCALAPPDATA");
                Path exe = firstExisting(
                        localApp != null ? Path.of(localApp, "Modrinth App", "Modrinth App.exe") : null
                );
                if (exe != null) {
                    return Optional.of(new DetectedLauncher("Modrinth App", List.of(exe.toString())));
                }
            }
        }

        return Optional.empty();
    }

    public static boolean launch(DetectedLauncher launcher) {
        if (launcher == null || launcher.launchCommand().isEmpty()) {
            return false;
        }
        try {
            new ProcessBuilder(launcher.launchCommand())
                    .redirectInput(ProcessBuilder.Redirect.PIPE)
                    .redirectOutput(ProcessBuilder.Redirect.DISCARD)
                    .redirectError(ProcessBuilder.Redirect.DISCARD)
                    .start();
            return true;
        } catch (IOException ignored) {
            return false;
        }
    }

    private static String resolvePrismInstanceName(Path gameDir) {
        Path parent = gameDir.getParent();
        if (parent != null && ("minecraft".equalsIgnoreCase(gameDir.getFileName().toString())
                || ".minecraft".equalsIgnoreCase(gameDir.getFileName().toString()))) {
            return parent.getFileName() != null ? parent.getFileName().toString() : null;
        }
        return gameDir.getFileName() != null ? gameDir.getFileName().toString() : null;
    }

    private static Path firstExisting(Path... paths) {
        for (Path p : paths) {
            if (p != null && Files.exists(p)) {
                return p;
            }
        }
        return null;
    }
}
