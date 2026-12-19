package dev.omachine.packupdater.fabric;

import dev.omachine.packupdater.core.IndexFetcher;
import dev.omachine.packupdater.core.UpdaterPrefs;
import java.io.IOException;
import java.nio.file.Path;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.command.v2.ClientCommandManager;
import net.fabricmc.fabric.api.client.command.v2.ClientCommandRegistrationCallback;
import net.fabricmc.fabric.api.client.screen.v1.ScreenEvents;
import net.fabricmc.fabric.api.client.screen.v1.Screens;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.network.chat.Component;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * First-party zero-mixin, zero-keybind Fabric 1.21.4 client mod for O-Machine Companion SMP.
 *
 * <p>Checks {@code latest-index.json} asynchronously on startup via automatic multi-source
 * failover, renders a glowing obsidian update pill on {@link TitleScreen}, auto-opens the update
 * modal once per new version (unless skipped), and hands off seamlessly to
 * {@code om-client-updater.jar} with {@code --wait-pid <pid> --auto-update}.
 */
public final class PackUpdaterClientMod implements ClientModInitializer {
    public static final String MOD_ID = "om_pack_updater";
    public static final Logger LOGGER = LoggerFactory.getLogger(MOD_ID);

    private static PackUpdaterClientMod instance;

    private final IndexFetcher fetcher = new IndexFetcher();
    private volatile UpdaterPrefs.Prefs prefs = UpdaterPrefs.Prefs.empty();
    private volatile IndexFetcher.UpdateCheckResult latestResult;
    private volatile String lastError;
    private volatile boolean checking = false;
    private volatile boolean autoPopupShownThisSession = false;

    public static PackUpdaterClientMod instance() {
        return instance;
    }

    public UpdaterPrefs.Prefs prefs() {
        return prefs;
    }

    public IndexFetcher.UpdateCheckResult latestResult() {
        return latestResult;
    }

    public String lastError() {
        return lastError;
    }

    public boolean isChecking() {
        return checking;
    }

    @Override
    public void onInitializeClient() {
        instance = this;
        this.prefs = UpdaterPrefs.loadPrefs(FabricLoader.getInstance().getConfigDir());

        triggerAsyncCheck(this::refreshTitleScreenIfOpen);

        // Attach luminous top-right update pill to TitleScreen cleanly with zero mixins.
        ScreenEvents.AFTER_INIT.register((client, screen, scaledWidth, scaledHeight) -> {
            if (screen instanceof TitleScreen titleScreen) {
                attachTitleScreenWidget(client, titleScreen, scaledWidth);
            }
        });

        // Register `/omupdate` client command so players can open the updater modal anytime without keybinds.
        ClientCommandRegistrationCallback.EVENT.register((dispatcher, registryAccess) ->
                dispatcher.register(ClientCommandManager.literal("omupdate").executes(ctx -> {
                    Minecraft mc = Minecraft.getInstance();
                    mc.execute(() -> mc.setScreen(new UpdateModalScreen(mc.screen)));
                    if (mc.player != null) {
                        mc.player.displayClientMessage(Component.translatable("om_pack_updater.cmd.opened"), false);
                    }
                    return 1;
                }))
        );
    }

    public void triggerAsyncCheck(Runnable onComplete) {
        if (checking) {
            return;
        }
        checking = true;
        lastError = null;
        Path gameDir = FabricLoader.getInstance().getGameDir();
        UpdaterPrefs.Prefs currentPrefs = this.prefs;

        Thread t = new Thread(() -> {
            try {
                IndexFetcher.UpdateCheckResult res = fetcher.checkForUpdates(gameDir, currentPrefs);
                this.latestResult = res;
                this.lastError = null;
                LOGGER.info(
                        "[om-pack-updater] Check complete: installed={} remote={} updateAvailable={}",
                        res.installedVersion(),
                        res.remoteVersion(),
                        res.updateAvailable()
                );
            } catch (Exception ex) {
                this.lastError = ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName();
                LOGGER.warn("[om-pack-updater] Update check failed: {}", this.lastError);
            } finally {
                this.checking = false;
                if (onComplete != null) {
                    onComplete.run();
                }
            }
        }, "om-pack-updater-check");
        t.setDaemon(true);
        t.start();
    }

    public void skipVersion(String version) {
        UpdaterPrefs.Prefs updated = new UpdaterPrefs.Prefs(version, prefs.customMirror(), prefs.customAssetMirror());
        this.prefs = updated;
        try {
            UpdaterPrefs.savePrefs(FabricLoader.getInstance().getConfigDir(), updated);
        } catch (IOException ex) {
            LOGGER.warn("[om-pack-updater] Failed to persist skipped version", ex);
        }
    }

    private void refreshTitleScreenIfOpen() {
        Minecraft mc = Minecraft.getInstance();
        if (mc == null) {
            return;
        }
        mc.execute(() -> {
            if (mc.screen instanceof TitleScreen titleScreen) {
                IndexFetcher.UpdateCheckResult res = this.latestResult;
                if (res != null && res.updateAvailable()) {
                    boolean alreadyHasPill = Screens.getButtons(titleScreen).stream()
                            .anyMatch(b -> b instanceof UpdatePillButton);
                    if (!alreadyHasPill) {
                        attachTitleScreenWidget(mc, titleScreen, titleScreen.width);
                    }
                }
            }
        });
    }

    private void attachTitleScreenWidget(Minecraft client, TitleScreen titleScreen, int scaledWidth) {
        IndexFetcher.UpdateCheckResult res = this.latestResult;
        if (res == null || !res.updateAvailable()) {
            return;
        }

        Component label = Component.translatable("om_pack_updater.pill.available", res.remoteVersion());
        int btnW = Math.min(220, Math.max(128, client.font.width(label) + 26));
        int btnH = 20;
        int x = Math.max(8, scaledWidth - btnW - 8);
        int y = 8;

        Screens.getButtons(titleScreen).add(new UpdatePillButton(
                x, y, btnW, btnH, label,
                () -> client.setScreen(new UpdateModalScreen(titleScreen))
        ));

        // Option A: auto-pop once per new version (unless explicitly skipped by user).
        if (!autoPopupShownThisSession && !res.remoteVersion().equalsIgnoreCase(prefs.skippedVersion())) {
            autoPopupShownThisSession = true;
            client.execute(() -> {
                if (client.screen == titleScreen) {
                    client.setScreen(new UpdateModalScreen(titleScreen));
                }
            });
        }
    }
}
