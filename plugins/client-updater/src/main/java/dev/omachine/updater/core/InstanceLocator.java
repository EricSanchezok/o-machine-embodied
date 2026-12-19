package dev.omachine.updater.core;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.stream.Stream;

/**
 * Discovers Minecraft 1.21.4 Companion SMP instances across Prism Launcher, Modrinth App, HMCL,
 * PCL2, and the current directory.
 */
public final class InstanceLocator {
    public record Candidate(
            Path path,
            String launcherLabel,
            String displayName,
            String detectedVersion,
            int score
    ) {}

    private InstanceLocator() {}

    public static boolean looksLikeInstanceDir(Path dir) {
        if (dir == null || !Files.isDirectory(dir)) {
            return false;
        }
        return Files.isRegularFile(dir.resolve(PackStateStore.STATE_FILENAME))
                || Files.isDirectory(dir.resolve("mods"))
                || Files.isRegularFile(dir.resolve("options.txt"));
    }

    public static Path resolveSelfDir() {
        try {
            Path loc = Path.of(InstanceLocator.class.getProtectionDomain().getCodeSource().getLocation().toURI());
            return Files.isRegularFile(loc) ? loc.getParent() : loc;
        } catch (Exception ignored) {
            return Path.of("").toAbsolutePath().normalize();
        }
    }

    public static List<Candidate> discoverDefaults() {
        Path selfDir = resolveSelfDir();
        Path cwd = Path.of("").toAbsolutePath().normalize();
        List<Path> roots = defaultLauncherRoots();
        return discover(selfDir, cwd, roots);
    }

    public static List<Candidate> discover(Path selfDir, Path cwd, List<Path> launcherRoots) {
        Map<Path, Candidate> found = new LinkedHashMap<>();

        if (looksLikeInstanceDir(selfDir)) {
            addCandidate(found, selfDir, "Current Folder", 100);
        }
        if (cwd != null && !cwd.equals(selfDir) && looksLikeInstanceDir(cwd)) {
            addCandidate(found, cwd, "Current Folder", 95);
        }

        for (Path root : launcherRoots) {
            if (root == null || !Files.isDirectory(root)) {
                continue;
            }
            String lowerRoot = root.toString().toLowerCase(Locale.ROOT);
            String launcher = detectLauncherName(lowerRoot);
            scanLauncherRoot(found, root, launcher);
        }

        List<Candidate> list = new ArrayList<>(found.values());
        list.sort(Comparator.comparingInt(Candidate::score).reversed()
                .thenComparing(c -> c.displayName().toLowerCase(Locale.ROOT)));
        return list;
    }

    private static void scanLauncherRoot(Map<Path, Candidate> found, Path root, String launcher) {
        try (Stream<Path> children = Files.list(root)) {
            children.filter(Files::isDirectory).forEach(child -> {
                Path mcChild = child.resolve("minecraft");
                Path dotMcChild = child.resolve(".minecraft");
                if (looksLikeInstanceDir(mcChild)) {
                    addCandidate(found, mcChild, launcher, 40);
                } else if (looksLikeInstanceDir(dotMcChild)) {
                    addCandidate(found, dotMcChild, launcher, 40);
                } else if (looksLikeInstanceDir(child)) {
                    addCandidate(found, child, launcher, 35);
                }
            });
        } catch (IOException ignored) {
            // Skip unreadable launcher roots cleanly.
        }
    }

    private static void addCandidate(Map<Path, Candidate> found, Path rawDir, String launcher, int baseScore) {
        Path norm = rawDir.toAbsolutePath().normalize();
        if (found.containsKey(norm)) {
            return;
        }
        String ver = PackStateStore.detectInstalledVersion(norm);
        int score = baseScore;
        String labelPath = norm.toString().toLowerCase(Locale.ROOT);
        if (Files.isRegularFile(norm.resolve(PackStateStore.STATE_FILENAME))) {
            score += 50;
        }
        if (labelPath.contains("omachine") || labelPath.contains("o-machine") || labelPath.contains("companion")) {
            score += 35;
        }
        if (ver != null) {
            score += 25;
        }
        if (Files.isDirectory(norm.resolve("mods"))) {
            score += 10;
        }
        String displayName = deriveDisplayName(norm);
        found.put(norm, new Candidate(norm, launcher, displayName, ver, score));
    }

    private static String deriveDisplayName(Path dir) {
        String name = dir.getFileName() != null ? dir.getFileName().toString() : dir.toString();
        if (("minecraft".equalsIgnoreCase(name) || ".minecraft".equalsIgnoreCase(name)) && dir.getParent() != null) {
            Path parent = dir.getParent().getFileName();
            if (parent != null) {
                return parent.toString();
            }
        }
        return name;
    }

    private static String detectLauncherName(String lowerPath) {
        if (lowerPath.contains("prismlauncher") || lowerPath.contains("multimc")) {
            return "Prism Launcher";
        }
        if (lowerPath.contains("modrinth")) {
            return "Modrinth App";
        }
        if (lowerPath.contains("hmcl")) {
            return "HMCL";
        }
        if (lowerPath.contains("pcl")) {
            return "PCL2";
        }
        return "Minecraft";
    }

    private static List<Path> defaultLauncherRoots() {
        List<Path> roots = new ArrayList<>();
        String home = System.getProperty("user.home", "");
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);

        if (os.contains("mac")) {
            Path appSupport = Path.of(home, "Library", "Application Support");
            roots.add(appSupport.resolve("PrismLauncher").resolve("instances"));
            roots.add(appSupport.resolve("ModrinthApp").resolve("profiles"));
            roots.add(appSupport.resolve("minecraft").resolve("versions"));
            roots.add(Path.of(home, ".hmcl", "versions"));
        } else if (os.contains("win")) {
            String appData = System.getenv("APPDATA");
            if (appData != null && !appData.isBlank()) {
                Path ad = Path.of(appData);
                roots.add(ad.resolve("PrismLauncher").resolve("instances"));
                roots.add(ad.resolve("ModrinthApp").resolve("profiles"));
                roots.add(ad.resolve(".minecraft").resolve("versions"));
            }
            roots.add(Path.of(home, ".minecraft", "versions"));
        } else {
            roots.add(Path.of(home, ".local", "share", "PrismLauncher", "instances"));
            roots.add(Path.of(home, ".config", "ModrinthApp", "profiles"));
            roots.add(Path.of(home, ".minecraft", "versions"));
        }
        return roots;
    }
}
