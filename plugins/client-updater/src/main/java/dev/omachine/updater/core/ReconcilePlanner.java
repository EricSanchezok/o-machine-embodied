package dev.omachine.updater.core;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;

/**
 * Computes a deterministic, cross-version reconciliation plan from ANY existing client instance
 * state to the target {@link ReleaseIndex}, while guaranteeing strict protection of user data.
 */
public final class ReconcilePlanner {
    public enum ActionType {
        ADD,
        UPDATE,
        REMOVE,
        MERGE_OPTIONS,
        UNCHANGED
    }

    public record PlanItem(
            ActionType action,
            String path,
            String category,
            String url,
            String algorithm,
            String hash,
            long size,
            String detail
    ) {}

    public record Plan(
            Path instanceDir,
            String fromVersion,
            String toVersion,
            List<PlanItem> operations,
            List<String> unchangedPaths,
            List<String> missingOptionsPacks,
            List<String> finalManagedPaths,
            List<ReleaseIndex.AssetMirror> assetMirrors,
            long downloadBytes
    ) {
        public boolean isUpToDate() {
            return operations.isEmpty() && missingOptionsPacks.isEmpty();
        }

        public int countByAction(ActionType type) {
            int n = 0;
            for (PlanItem item : operations) {
                if (item.action() == type) {
                    n++;
                }
            }
            return n;
        }
    }

    private ReconcilePlanner() {}

    /**
     * Hardcoded protection shield: user worlds, servers, maps, distant horizons cache, voice API
     * keys, and raw {@code options.txt} are NEVER deleted or overwritten.
     */
    public static boolean isProtectedUserPath(String rawRelPath) {
        String p = ReleaseIndex.normalizeRelPath(rawRelPath).toLowerCase(Locale.ROOT);
        if (p.isEmpty() || p.contains("..")) {
            return true;
        }
        return p.equals("options.txt")
                || p.equals("options.txt.omachine.bak")
                || p.equals("servers.dat")
                || p.equals("servers.dat_old")
                || p.equals("config/mc-voice-input.json")
                || p.startsWith("xaero/")
                || p.startsWith("distant_horizons_server_data/")
                || p.startsWith("saves/")
                || p.startsWith("screenshots/")
                || p.startsWith("logs/")
                || p.startsWith("crash-reports/");
    }

    public static Path safeResolve(Path instanceDir, String relPath) {
        String clean = ReleaseIndex.normalizeRelPath(relPath);
        if (clean.isEmpty() || clean.contains("..")) {
            throw new IllegalArgumentException("Unsafe relative path: " + relPath);
        }
        Path root = instanceDir.toAbsolutePath().normalize();
        Path resolved = root.resolve(clean).normalize();
        if (!resolved.startsWith(root)) {
            throw new IllegalArgumentException("Path escapes instance root: " + relPath);
        }
        return resolved;
    }

    public static Plan plan(Path instanceDir, ReleaseIndex index, PackStateStore.PackState prevState) {
        Path root = instanceDir.toAbsolutePath().normalize();
        String fromVer = PackStateStore.detectInstalledVersion(root);
        List<PlanItem> ops = new ArrayList<>();
        List<String> unchanged = new ArrayList<>();
        List<String> managedPaths = new ArrayList<>();
        Set<String> targetPathSet = new HashSet<>();
        Set<String> targetModIds = new HashSet<>();
        Map<String, String> modIdToTargetPath = new HashMap<>();
        long downloadBytes = 0;

        // 1. Evaluate all managed mods, resource packs, and shader packs.
        for (ReleaseIndex.ManagedFile file : index.files()) {
            String rel = ReleaseIndex.normalizeRelPath(file.path());
            if (isProtectedUserPath(rel)) {
                continue;
            }
            targetPathSet.add(rel);
            managedPaths.add(rel);
            if (file.modId() != null && !file.modId().isBlank()) {
                targetModIds.add(file.modId());
                modIdToTargetPath.put(file.modId(), rel);
            }

            Path dst = safeResolve(root, rel);
            if (HashUtil.matchesHash(dst, file.algorithm(), file.hash())) {
                unchanged.add(rel);
            } else {
                ActionType type = Files.exists(dst) ? ActionType.UPDATE : ActionType.ADD;
                ops.add(new PlanItem(
                        type,
                        rel,
                        file.category(),
                        file.url(),
                        file.algorithm(),
                        file.hash(),
                        file.size(),
                        type == ActionType.UPDATE ? "hash_changed" : "new_file"
                ));
                downloadBytes += Math.max(0, file.size());
            }
        }

        // 2. Evaluate managed config overrides according to explicit sync policy.
        for (ReleaseIndex.ManagedConfig cfg : index.managedConfigs()) {
            String rel = ReleaseIndex.normalizeRelPath(cfg.path());
            if (isProtectedUserPath(rel)) {
                continue;
            }
            targetPathSet.add(rel);
            managedPaths.add(rel);
            Path dst = safeResolve(root, rel);

            if (cfg.policy() == ReleaseIndex.ConfigPolicy.CREATE_IF_MISSING) {
                if (Files.exists(dst)) {
                    unchanged.add(rel);
                } else {
                    ops.add(new PlanItem(
                            ActionType.ADD,
                            rel,
                            "CFG",
                            cfg.url(),
                            "sha256",
                            cfg.sha256(),
                            cfg.size(),
                            "default_config"
                    ));
                    downloadBytes += Math.max(0, cfg.size());
                }
            } else {
                // ALWAYS_SYNC (e.g. modpack-update-checker version config)
                if (HashUtil.matchesHash(dst, "sha256", cfg.sha256())) {
                    unchanged.add(rel);
                } else {
                    ActionType type = Files.exists(dst) ? ActionType.UPDATE : ActionType.ADD;
                    ops.add(new PlanItem(
                            type,
                            rel,
                            "CFG",
                            cfg.url(),
                            "sha256",
                            cfg.sha256(),
                            cfg.size(),
                            "version_sync"
                    ));
                    downloadBytes += Math.max(0, cfg.size());
                }
            }
        }

        // 3. Identify obsolete files to remove safely (never removing user mods or protected paths).
        Map<String, PlanItem> removals = new LinkedHashMap<>();

        // 3a. Previously managed paths recorded in .omachine-pack-state.json that are no longer in index.
        if (prevState != null && prevState.managedFiles() != null) {
            for (String prevRel : prevState.managedFiles()) {
                String clean = ReleaseIndex.normalizeRelPath(prevRel);
                if (targetPathSet.contains(clean) || isProtectedUserPath(clean)) {
                    continue;
                }
                Path candidate = safeResolve(root, clean);
                if (Files.isRegularFile(candidate)) {
                    removals.put(clean, new PlanItem(
                            ActionType.REMOVE,
                            clean,
                            ReleaseIndex.inferCategory(clean),
                            "",
                            "",
                            "",
                            0,
                            "retired_managed_file"
                    ));
                }
            }
        }

        // 3b. Legacy Fabric mod-ID deduplication & retired_mod_ids cleanup inside mods/.
        Set<String> retiredSet = new HashSet<>(index.retiredModIds());
        Path modsDir = root.resolve("mods");
        if (Files.isDirectory(modsDir)) {
            try (Stream<Path> s = Files.list(modsDir)) {
                s.filter(p -> Files.isRegularFile(p) && p.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".jar"))
                        .forEach(jar -> {
                            String rel = "mods/" + jar.getFileName().toString();
                            if (targetPathSet.contains(rel) || removals.containsKey(rel) || isProtectedUserPath(rel)) {
                                return;
                            }
                            String modId = HashUtil.extractFabricModId(jar);
                            if (modId == null) {
                                return;
                            }
                            if (targetModIds.contains(modId)) {
                                String replacement = modIdToTargetPath.get(modId);
                                removals.put(rel, new PlanItem(
                                        ActionType.REMOVE,
                                        rel,
                                        "MOD",
                                        "",
                                        "",
                                        "",
                                        0,
                                        "superseded_by:" + replacement
                                ));
                            } else if (retiredSet.contains(modId)) {
                                removals.put(rel, new PlanItem(
                                        ActionType.REMOVE,
                                        rel,
                                        "MOD",
                                        "",
                                        "",
                                        "",
                                        0,
                                        "retired_mod:" + modId
                                ));
                            }
                        });
            } catch (IOException ignored) {
                // Skip unreadable mods dir cleanly.
            }
        }

        ops.addAll(removals.values());

        // 4. Surgical additive check on options.txt resourcePacks:[...].
        List<String> missingPacks = OptionsMerger.missingResourcePacks(root, index.additiveOptionsResourcePacks());
        if (!missingPacks.isEmpty()) {
            ops.add(new PlanItem(
                    ActionType.MERGE_OPTIONS,
                    "options.txt",
                    "CFG",
                    "",
                    "",
                    "",
                    0,
                    "enable_resource_packs:" + String.join(",", missingPacks)
            ));
        }

        return new Plan(
                root,
                fromVer,
                index.packVersion(),
                List.copyOf(ops),
                List.copyOf(unchanged),
                List.copyOf(missingPacks),
                List.copyOf(managedPaths),
                index.assetMirrors() != null ? List.copyOf(index.assetMirrors()) : List.of(),
                downloadBytes
        );
    }
}
