package dev.omachine.updater.core;

import java.io.IOException;
import java.net.URISyntaxException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermission;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Executes a {@link ReconcilePlanner.Plan} with 4-thread parallel verified downloads, atomic
 * removals, surgical {@code options.txt} resource-pack merging, and {@code .omachine-pack-state.json}
 * persistence.
 */
public final class UpdateExecutor {
    public interface Listener {
        default void onItemState(String relPath, String status, double itemFraction) {}
        default void onProgress(long bytesDone, long bytesTotal, double bytesPerSec, String activeFile) {}
    }

    public record ExecutionResult(
            int downloadedCount,
            int removedCount,
            List<String> mergedResourcePacks,
            String installedVersion
    ) {}

    private static final int WORKER_THREADS = 4;

    private UpdateExecutor() {}

    public static ExecutionResult execute(
            ReconcilePlanner.Plan plan,
            ParallelDownloader downloader,
            Listener listener
    ) throws IOException, InterruptedException {
        Listener cb = listener != null ? listener : new Listener() {};
        long totalBytes = Math.max(0, plan.downloadBytes());
        AtomicLong doneBytes = new AtomicLong(0);
        long startNanos = System.nanoTime();

        List<ReconcilePlanner.PlanItem> downloads = new ArrayList<>();
        List<ReconcilePlanner.PlanItem> removals = new ArrayList<>();
        for (ReconcilePlanner.PlanItem item : plan.operations()) {
            if (item.action() == ReconcilePlanner.ActionType.ADD || item.action() == ReconcilePlanner.ActionType.UPDATE) {
                downloads.add(item);
            } else if (item.action() == ReconcilePlanner.ActionType.REMOVE) {
                removals.add(item);
            }
        }

        // 1. Download all added/updated files in parallel (verified into place atomically).
        if (!downloads.isEmpty()) {
            ExecutorService pool = Executors.newFixedThreadPool(Math.min(WORKER_THREADS, downloads.size()));
            try {
                List<Future<Void>> futures = new ArrayList<>();
                for (ReconcilePlanner.PlanItem item : downloads) {
                    Callable<Void> task = () -> {
                        cb.onItemState(item.path(), "DOWNLOADING", 0.0);
                        Path dst = ReconcilePlanner.safeResolve(plan.instanceDir(), item.path());
                        AtomicLong itemDone = new AtomicLong(0);
                        long itemTotal = Math.max(1, item.size());
                        List<String> candidates = downloader.buildAssetCandidates(
                                item.url(),
                                item.algorithm(),
                                item.hash(),
                                plan.assetMirrors()
                        );
                        downloader.downloadVerifiedWithFallback(
                                candidates,
                                dst,
                                item.algorithm(),
                                item.hash(),
                                item.size(),
                                delta -> {
                                    long nowDone = doneBytes.addAndGet(delta);
                                    long thisDone = itemDone.addAndGet(delta);
                                    double elapsedSec = Math.max(0.05, (System.nanoTime() - startNanos) / 1_000_000_000.0);
                                    cb.onItemState(item.path(), "DOWNLOADING", Math.min(1.0, (double) thisDone / itemTotal));
                                    cb.onProgress(nowDone, totalBytes, nowDone / elapsedSec, item.path());
                                }
                        );
                        cb.onItemState(item.path(), "VERIFIED", 1.0);
                        return null;
                    };
                    futures.add(pool.submit(task));
                }
                for (Future<Void> f : futures) {
                    try {
                        f.get();
                    } catch (ExecutionException e) {
                        Throwable cause = e.getCause();
                        if (cause instanceof IOException ioe) {
                            throw ioe;
                        }
                        if (cause instanceof InterruptedException ie) {
                            Thread.currentThread().interrupt();
                            throw ie;
                        }
                        throw new IOException("Update failed: " + cause.getMessage(), cause);
                    }
                }
            } finally {
                pool.shutdownNow();
            }
        }

        // 2. Remove superseded / retired managed files ONLY AFTER all new files are safely verified.
        int removed = 0;
        for (ReconcilePlanner.PlanItem rem : removals) {
            if (ReconcilePlanner.isProtectedUserPath(rem.path())) {
                continue;
            }
            Path dst = ReconcilePlanner.safeResolve(plan.instanceDir(), rem.path());
            if (Files.deleteIfExists(dst)) {
                removed++;
                cb.onItemState(rem.path(), "REMOVED", 1.0);
            }
        }

        // 3. Apply surgical additive resource-pack merge to options.txt if needed.
        List<String> mergedPacks = List.of();
        if (!plan.missingOptionsPacks().isEmpty()) {
            mergedPacks = OptionsMerger.mergeRequiredResourcePacks(plan.instanceDir(), plan.missingOptionsPacks());
            cb.onItemState("options.txt", "MERGED", 1.0);
        }

        // 4. Persist authoritative pack state so future upgrades track every managed file cleanly.
        PackStateStore.save(plan.instanceDir(), plan.toVersion(), plan.finalManagedPaths());

        // 5. Best-effort: seed updater jar + 1-click launchers into legacy instances upgraded from Downloads/.
        installBundledLaunchersIfAbsent(plan.instanceDir());

        cb.onProgress(totalBytes, totalBytes, 0.0, "");

        return new ExecutionResult(downloads.size(), removed, mergedPacks, plan.toVersion());
    }

    private static void installBundledLaunchersIfAbsent(Path instanceDir) {
        try {
            var source = UpdateExecutor.class.getProtectionDomain().getCodeSource();
            if (source == null || source.getLocation() == null) {
                return;
            }
            Path runningJar = Path.of(source.getLocation().toURI()).toAbsolutePath().normalize();
            if (!Files.isRegularFile(runningJar) || !runningJar.getFileName().toString().endsWith(".jar")) {
                return;
            }
            Path sourceDir = runningJar.getParent();
            Path targetDir = instanceDir.toAbsolutePath().normalize();
            if (sourceDir == null || sourceDir.equals(targetDir)) {
                return;
            }
            for (String name : new String[]{"om-client-updater.jar", "Update-Companion-SMP.bat", "Update-Companion-SMP.command"}) {
                Path src = sourceDir.resolve(name);
                if (!Files.isRegularFile(src)) {
                    continue;
                }
                Path dst = targetDir.resolve(name);
                if (!Files.exists(dst) || Files.size(dst) != Files.size(src)) {
                    Files.copy(src, dst, StandardCopyOption.REPLACE_EXISTING);
                    if (name.endsWith(".command")) {
                        try {
                            Set<PosixFilePermission> perms = EnumSet.of(
                                    PosixFilePermission.OWNER_READ,
                                    PosixFilePermission.OWNER_WRITE,
                                    PosixFilePermission.OWNER_EXECUTE,
                                    PosixFilePermission.GROUP_READ,
                                    PosixFilePermission.GROUP_EXECUTE,
                                    PosixFilePermission.OTHERS_READ,
                                    PosixFilePermission.OTHERS_EXECUTE
                            );
                            Files.setPosixFilePermissions(dst, perms);
                        } catch (UnsupportedOperationException | IOException ignored) {
                            // Windows / non-POSIX filesystem
                        }
                    }
                }
            }
        } catch (URISyntaxException | IOException | SecurityException ignored) {
            // Never fail a completed pack update if launcher self-seeding is unavailable.
        }
    }
}
