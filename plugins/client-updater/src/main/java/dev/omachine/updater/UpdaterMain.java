package dev.omachine.updater;

import dev.omachine.updater.core.InstanceLocator;
import dev.omachine.updater.core.PackStateStore;
import dev.omachine.updater.core.ParallelDownloader;
import dev.omachine.updater.core.ReconcilePlanner;
import dev.omachine.updater.core.ReleaseIndex;
import dev.omachine.updater.core.RunningGameGuard;
import dev.omachine.updater.core.UpdateExecutor;
import dev.omachine.updater.ui.I18n;
import dev.omachine.updater.ui.Theme;
import dev.omachine.updater.ui.UpdaterFrame;
import java.awt.GraphicsEnvironment;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import javax.swing.SwingUtilities;

/**
 * Entry point for {@code om-client-updater.jar}.
 *
 * <p>Launches the dark-obsidian HiDPI desktop GUI by default, or executes deterministically in
 * headless CLI mode via {@code --cli}.
 */
public final class UpdaterMain {
    public static final String DEFAULT_INDEX_URL =
            "https://raw.githubusercontent.com/EricSanchezok/o-machine-embodied/main/bodies/minecraft/client-pack/update-feed/latest-index.json";

    private UpdaterMain() {}

    public static void main(String[] args) throws Exception {
        boolean cli = false;
        boolean dryRun = false;
        boolean checkOnly = false;
        String indexUrl = DEFAULT_INDEX_URL;
        String mirror = "";
        Path instanceDir = null;
        Path renderPreviewDir = null;
        I18n.Lang forceLang = null;

        for (int i = 0; i < args.length; i++) {
            String arg = args[i];
            switch (arg) {
                case "--cli" -> cli = true;
                case "--dry-run" -> {
                    cli = true;
                    dryRun = true;
                }
                case "--check-only" -> {
                    cli = true;
                    checkOnly = true;
                }
                case "--index-url" -> {
                    if (i + 1 < args.length) {
                        indexUrl = args[++i];
                    }
                }
                case "--mirror" -> {
                    if (i + 1 < args.length) {
                        mirror = args[++i];
                    }
                }
                case "--instance" -> {
                    if (i + 1 < args.length) {
                        instanceDir = Path.of(args[++i]);
                    }
                }
                case "--lang" -> {
                    if (i + 1 < args.length) {
                        String l = args[++i];
                        forceLang = "en".equalsIgnoreCase(l) ? I18n.Lang.EN : I18n.Lang.ZH;
                    }
                }
                case "--render-preview" -> {
                    if (i + 1 < args.length) {
                        renderPreviewDir = Path.of(args[++i]);
                    }
                }
                case "--help", "-h" -> {
                    printHelp();
                    return;
                }
                default -> {
                    if (!arg.startsWith("-") && instanceDir == null) {
                        instanceDir = Path.of(arg);
                    }
                }
            }
        }

        if (renderPreviewDir != null) {
            Path outDir = renderPreviewDir;
            SwingUtilities.invokeAndWait(() -> {
                try {
                    UpdaterFrame.renderPreviewScreenshots(outDir);
                    System.out.println("[om-client-updater] rendered HiDPI preview PNGs to " + outDir.toAbsolutePath());
                } catch (Exception e) {
                    throw new RuntimeException(e);
                }
            });
            return;
        }

        if (cli || GraphicsEnvironment.isHeadless()) {
            int code = runCli(indexUrl, mirror, instanceDir, checkOnly, dryRun);
            System.exit(code);
            return;
        }

        String finalIndexUrl = indexUrl;
        String finalMirror = mirror;
        Path finalInstance = instanceDir;
        I18n.Lang finalLang = forceLang;
        SwingUtilities.invokeLater(() -> {
            UpdaterFrame frame = new UpdaterFrame(finalIndexUrl, finalMirror, finalInstance, finalLang);
            frame.setVisible(true);
            frame.startInitialCheck();
        });
    }

    private static int runCli(
            String indexUrl,
            String mirror,
            Path explicitInstance,
            boolean checkOnly,
            boolean dryRun
    ) {
        try {
            Path target = explicitInstance;
            if (target == null) {
                List<InstanceLocator.Candidate> found = InstanceLocator.discoverDefaults();
                if (found.isEmpty()) {
                    System.err.println("[om-client-updater] No Minecraft instance found. Pass --instance <dir>.");
                    return 2;
                }
                target = found.get(0).path();
            }
            target = target.toAbsolutePath().normalize();
            if (!Files.isDirectory(target)) {
                System.err.println("[om-client-updater] Instance directory does not exist: " + target);
                return 2;
            }

            ParallelDownloader downloader = new ParallelDownloader(mirror);
            System.out.println("[om-client-updater] Fetching index: " + downloader.rewriteUrl(indexUrl));
            String raw = indexUrl.startsWith("file://")
                    ? Files.readString(Path.of(java.net.URI.create(indexUrl)))
                    : downloader.fetchText(indexUrl);
            ReleaseIndex index = ReleaseIndex.parse(raw);
            PackStateStore.PackState prev = PackStateStore.load(target);
            ReconcilePlanner.Plan plan = ReconcilePlanner.plan(target, index, prev);

            System.out.printf(
                    "[om-client-updater] Instance=%s (%s -> v%s) | add=%d update=%d remove=%d unchanged=%d (%s)%n",
                    target,
                    plan.fromVersion() != null ? "v" + plan.fromVersion() : "unknown",
                    plan.toVersion(),
                    plan.countByAction(ReconcilePlanner.ActionType.ADD),
                    plan.countByAction(ReconcilePlanner.ActionType.UPDATE),
                    plan.countByAction(ReconcilePlanner.ActionType.REMOVE),
                    plan.unchangedPaths().size(),
                    Theme.formatBytes(plan.downloadBytes())
            );
            for (ReconcilePlanner.PlanItem op : plan.operations()) {
                System.out.printf("  %-13s %-4s %s%s%n",
                        op.action(),
                        op.category(),
                        op.path(),
                        op.size() > 0 ? " (" + Theme.formatBytes(op.size()) + ")" : "");
            }

            if (plan.isUpToDate()) {
                System.out.println("[om-client-updater] Already up to date.");
                return 0;
            }
            if (checkOnly) {
                return 10;
            }
            if (dryRun) {
                System.out.println("[om-client-updater] Dry-run complete (no files modified).");
                return 0;
            }
            if (RunningGameGuard.isInstanceLikelyRunning(target)) {
                System.err.println("[om-client-updater] Minecraft is currently running on " + target + "; close the game first.");
                return 3;
            }

            UpdateExecutor.ExecutionResult result = UpdateExecutor.execute(plan, downloader, new UpdateExecutor.Listener() {
                @Override
                public void onItemState(String relPath, String status, double itemFraction) {
                    if ("VERIFIED".equals(status) || "REMOVED".equals(status) || "MERGED".equals(status)) {
                        System.out.println("  [" + status + "] " + relPath);
                    }
                }
            });
            System.out.printf(
                    "[om-client-updater] Done! Installed v%s (downloaded=%d, removed=%d, mergedPacks=%d).%n",
                    result.installedVersion(),
                    result.downloadedCount(),
                    result.removedCount(),
                    result.mergedResourcePacks().size()
            );
            return 0;
        } catch (Exception ex) {
            System.err.println("[om-client-updater] ERROR: " + ex.getMessage());
            return 1;
        }
    }

    private static void printHelp() {
        System.out.println("""
                O-Machine Companion SMP Client Updater
                Usage: java -jar om-client-updater.jar [options]

                Options:
                  --instance <dir>     Target Minecraft instance directory (auto-detected if omitted)
                  --index-url <url>    Override latest-index.json URL
                  --mirror <prefix>    Optional GitHub mirror prefix (e.g. https://ghfast.top/)
                  --cli                Run in headless terminal mode
                  --check-only         Print diff and exit 10 if update available, 0 if up to date
                  --dry-run            Print planned operations without writing files
                  --lang <zh|en>       Override GUI display language
                """);
    }
}
