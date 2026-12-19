package dev.omachine.packupdater.fabric;

import dev.omachine.packupdater.core.IndexFetcher;
import dev.omachine.packupdater.core.UpdaterHandoff;
import dev.omachine.packupdater.core.UpdaterPrefs;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;
import net.minecraft.util.FormattedCharSequence;

/**
 * Dark-obsidian native Minecraft 1.21.4 update modal displaying version delta, formatted
 * scrollable release notes, user-data shield guarantee, and one-click "Quit & Auto-Update"
 * handoff to {@code om-client-updater.jar}.
 */
public final class UpdateModalScreen extends Screen {
    private static final int CARD_BG = 0xEE0D131F;
    private static final int INNER_BG = 0xE0090E18;
    private static final int BORDER_SUBTLE = 0xFF1E293B;
    private static final int ACCENT_TEAL = 0xFF2DD4BF;
    private static final int ACCENT_SKY = 0xFF38BDF8;
    private static final int EMERALD = 0xFF10B981;
    private static final int EMERALD_SOFT = 0x3310B981;
    private static final int ROSE = 0xFFFB7185;
    private static final int TEXT_PRIMARY = 0xFFF8FAFC;
    private static final int TEXT_SECONDARY = 0xFF94A3B8;
    private static final int TEXT_BODY = 0xFFCBD5E1;

    private record StyledLine(FormattedCharSequence text, int color, int extraSpaceBefore) {}

    private final Screen parent;
    private boolean handoffInProgress = false;
    private String inlineStatus = "";
    private int inlineStatusColor = ACCENT_SKY;
    private double scrollOffset = 0.0;
    private List<StyledLine> renderedLines = List.of();
    private int contentHeight = 0;

    private int cardLeft;
    private int cardTop;
    private int cardW;
    private int cardH;
    private int logLeft;
    private int logTop;
    private int logW;
    private int logH;

    public UpdateModalScreen(Screen parent) {
        super(Component.translatable("om_pack_updater.title"));
        this.parent = parent;
    }

    @Override
    protected void init() {
        this.cardW = Math.min(430, this.width - 28);
        this.cardH = Math.min(276, this.height - 24);
        this.cardLeft = (this.width - cardW) / 2;
        this.cardTop = (this.height - cardH) / 2;

        this.logLeft = cardLeft + 14;
        this.logTop = cardTop + 56;
        this.logW = cardW - 28;
        this.logH = cardH - 118;

        rebuildChangelogLines();

        IndexFetcher.UpdateCheckResult res = PackUpdaterClientMod.instance().latestResult();
        boolean updateReady = res != null && res.updateAvailable();

        int btnY = cardTop + cardH - 30;
        int gap = 8;

        if (updateReady) {
            int updateW = 148;
            int laterW = 86;
            int skipW = 92;
            int totalW = updateW + laterW + skipW + gap * 2;
            int startX = cardLeft + (cardW - totalW) / 2;

            Button updateBtn = Button.builder(
                    Component.translatable("om_pack_updater.btn.update"),
                    b -> triggerSeamlessHandoff(res)
            ).bounds(startX, btnY, updateW, 20).build();
            updateBtn.active = !handoffInProgress;
            addRenderableWidget(updateBtn);

            Button laterBtn = Button.builder(
                    Component.translatable("om_pack_updater.btn.later"),
                    b -> onClose()
            ).bounds(startX + updateW + gap, btnY, laterW, 20).build();
            laterBtn.active = !handoffInProgress;
            addRenderableWidget(laterBtn);

            Button skipBtn = Button.builder(
                    Component.translatable("om_pack_updater.btn.skip"),
                    b -> {
                        PackUpdaterClientMod.instance().skipVersion(res.remoteVersion());
                        onClose();
                    }
            ).bounds(startX + updateW + laterW + gap * 2, btnY, skipW, 20).build();
            skipBtn.active = !handoffInProgress;
            addRenderableWidget(skipBtn);
        } else {
            int recheckW = 110;
            int closeW = 100;
            int startX = cardLeft + (cardW - (recheckW + closeW + gap)) / 2;

            Button recheckBtn = Button.builder(
                    Component.translatable("om_pack_updater.btn.recheck"),
                    b -> {
                        PackUpdaterClientMod.instance().triggerAsyncCheck(() ->
                                Minecraft.getInstance().execute(() -> {
                                    if (Minecraft.getInstance().screen == this) {
                                        rebuildWidgets();
                                    }
                                })
                        );
                        rebuildWidgets();
                    }
            ).bounds(startX, btnY, recheckW, 20).build();
            recheckBtn.active = !PackUpdaterClientMod.instance().isChecking();
            addRenderableWidget(recheckBtn);

            addRenderableWidget(
                    Button.builder(Component.translatable("om_pack_updater.btn.close"), b -> onClose())
                            .bounds(startX + recheckW + gap, btnY, closeW, 20)
                            .build()
            );
        }
    }

    private void triggerSeamlessHandoff(IndexFetcher.UpdateCheckResult res) {
        if (handoffInProgress) {
            return;
        }
        handoffInProgress = true;
        inlineStatus = Component.translatable("om_pack_updater.modal.handoff").getString();
        inlineStatusColor = ACCENT_TEAL;
        rebuildWidgets();

        Path gameDir = FabricLoader.getInstance().getGameDir();
        UpdaterPrefs.Prefs prefs = PackUpdaterClientMod.instance().prefs();
        String mcLang = Minecraft.getInstance().getLanguageManager().getSelected();
        String updaterLang = mcLang != null && mcLang.toLowerCase(Locale.ROOT).startsWith("zh") ? "zh" : "en";
        String mirrorHint = !prefs.customMirror().isBlank() ? prefs.customMirror() : res.winningMirrorPrefix();

        Thread handoffThread = new Thread(() -> {
            try {
                Path updaterJar = UpdaterHandoff.ensureLatestUpdaterJar(gameDir, res.updaterBinary(), mirrorHint);
                Path javaBin = UpdaterHandoff.resolveCurrentJavaExecutable();
                long pid = ProcessHandle.current().pid();
                List<String> cmd = UpdaterHandoff.buildHandoffCommand(
                        javaBin,
                        updaterJar,
                        gameDir,
                        pid,
                        updaterLang,
                        mirrorHint,
                        prefs.customAssetMirror()
                );
                UpdaterHandoff.spawnDetached(cmd, gameDir);
                Minecraft.getInstance().execute(() -> Minecraft.getInstance().stop());
            } catch (Exception ex) {
                PackUpdaterClientMod.LOGGER.error("Seamless updater handoff failed", ex);
                Minecraft.getInstance().execute(() -> {
                    handoffInProgress = false;
                    inlineStatus = Component.translatable(
                            "om_pack_updater.modal.handoff_error",
                            ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName()
                    ).getString();
                    inlineStatusColor = ROSE;
                    if (Minecraft.getInstance().screen == this) {
                        rebuildWidgets();
                    }
                });
            }
        }, "om-pack-updater-handoff");
        handoffThread.setDaemon(true);
        handoffThread.start();
    }

    private void rebuildChangelogLines() {
        List<StyledLine> out = new ArrayList<>();
        IndexFetcher.UpdateCheckResult res = PackUpdaterClientMod.instance().latestResult();
        String err = PackUpdaterClientMod.instance().lastError();

        int maxLineW = Math.max(120, logW - 18);
        if (PackUpdaterClientMod.instance().isChecking()) {
            addWrapped(out, Component.translatable("om_pack_updater.modal.checking").getString(), ACCENT_SKY, 4, maxLineW);
        } else if (err != null && res == null) {
            addWrapped(out, Component.translatable("om_pack_updater.modal.error", err).getString(), ROSE, 4, maxLineW);
        } else if (res != null) {
            boolean zh = isChineseUi();
            String raw = zh
                    ? (!res.changelogZh().isBlank() ? res.changelogZh() : res.changelogEn())
                    : (!res.changelogEn().isBlank() ? res.changelogEn() : res.changelogZh());
            for (String rawLine : raw.split("\r?\n")) {
                String line = rawLine.trim();
                if (line.isEmpty()) {
                    continue;
                }
                if (line.startsWith("# ")) {
                    addWrapped(out, line.substring(2).trim(), TEXT_PRIMARY, 4, maxLineW);
                } else if (line.startsWith("## ") || line.startsWith("### ")) {
                    String title = line.replaceFirst("^#{2,3}\\s+", "").trim();
                    addWrapped(out, "▌ " + title, ACCENT_SKY, 6, maxLineW);
                } else if (line.startsWith("> ")) {
                    addWrapped(out, line.substring(2).trim(), ACCENT_TEAL, 3, maxLineW);
                } else if (line.startsWith("- ") || line.startsWith("* ")) {
                    String clean = "• " + line.substring(2).trim().replace("**", "").replace("`", "");
                    addWrapped(out, clean, TEXT_BODY, 2, maxLineW);
                } else {
                    String clean = line.replace("**", "").replace("`", "");
                    addWrapped(out, clean, TEXT_SECONDARY, 2, maxLineW);
                }
            }
        }

        this.renderedLines = out;
        int totalH = 6;
        for (StyledLine sl : out) {
            totalH += sl.extraSpaceBefore() + 11;
        }
        this.contentHeight = totalH;
        clampScroll();
    }

    private void addWrapped(List<StyledLine> target, String text, int color, int spaceBefore, int maxWidth) {
        List<FormattedCharSequence> wrapped = this.font.split(Component.literal(text), maxWidth);
        for (int i = 0; i < wrapped.size(); i++) {
            target.add(new StyledLine(wrapped.get(i), color, i == 0 ? spaceBefore : 0));
        }
    }

    private boolean isChineseUi() {
        String code = Minecraft.getInstance().getLanguageManager().getSelected();
        return code == null || code.toLowerCase(Locale.ROOT).startsWith("zh");
    }

    private void clampScroll() {
        double maxScroll = Math.max(0.0, contentHeight - logH + 6);
        scrollOffset = Math.max(0.0, Math.min(maxScroll, scrollOffset));
    }

    @Override
    public boolean mouseScrolled(double mouseX, double mouseY, double scrollX, double scrollY) {
        if (mouseX >= logLeft && mouseX <= logLeft + logW && mouseY >= logTop && mouseY <= logTop + logH) {
            scrollOffset -= scrollY * 14.0;
            clampScroll();
            return true;
        }
        return super.mouseScrolled(mouseX, mouseY, scrollX, scrollY);
    }

    @Override
    public void renderBackground(GuiGraphics graphics, int mouseX, int mouseY, float partialTick) {
        super.renderBackground(graphics, mouseX, mouseY, partialTick);

        // Dark-obsidian outer modal card + top teal-to-sky gradient accent bar
        graphics.fill(cardLeft, cardTop, cardLeft + cardW, cardTop + cardH, CARD_BG);
        graphics.fill(cardLeft, cardTop, cardLeft + cardW, cardTop + 2, ACCENT_TEAL);
        graphics.fill(cardLeft + cardW / 2, cardTop, cardLeft + cardW, cardTop + 2, ACCENT_SKY);
        graphics.fill(cardLeft, cardTop + cardH - 1, cardLeft + cardW, cardTop + cardH, BORDER_SUBTLE);
        graphics.fill(cardLeft, cardTop, cardLeft + 1, cardTop + cardH, BORDER_SUBTLE);
        graphics.fill(cardLeft + cardW - 1, cardTop, cardLeft + cardW, cardTop + cardH, BORDER_SUBTLE);

        // Inner changelog container
        graphics.fill(logLeft, logTop, logLeft + logW, logTop + logH, INNER_BG);
        graphics.fill(logLeft, logTop, logLeft + logW, logTop + 1, BORDER_SUBTLE);
        graphics.fill(logLeft, logTop + logH - 1, logLeft + logW, logTop + logH, BORDER_SUBTLE);
        graphics.fill(logLeft, logTop, logLeft + 1, logTop + logH, BORDER_SUBTLE);
        graphics.fill(logLeft + logW - 1, logTop, logLeft + logW, logTop + logH, BORDER_SUBTLE);

        // User-data protection shield strip above bottom buttons
        int shieldY = logTop + logH + 6;
        graphics.fill(logLeft, shieldY, logLeft + logW, shieldY + 18, EMERALD_SOFT);
        graphics.fill(logLeft, shieldY, logLeft + logW, shieldY + 1, EMERALD);
        graphics.fill(logLeft, shieldY + 17, logLeft + logW, shieldY + 18, EMERALD);
    }

    @Override
    public void render(GuiGraphics graphics, int mouseX, int mouseY, float partialTick) {
        super.render(graphics, mouseX, mouseY, partialTick);

        IndexFetcher.UpdateCheckResult res = PackUpdaterClientMod.instance().latestResult();

        // Header title & version summary
        graphics.drawString(this.font, this.title, cardLeft + 14, cardTop + 12, TEXT_PRIMARY, true);
        if (res != null) {
            Component sub = res.updateAvailable()
                    ? Component.translatable("om_pack_updater.modal.subtitle", res.installedVersion(), res.remoteVersion())
                    : Component.translatable("om_pack_updater.modal.uptodate", res.remoteVersion());
            graphics.drawString(this.font, sub, cardLeft + 14, cardTop + 26, res.updateAvailable() ? ACCENT_SKY : EMERALD, false);

            if (res.updateAvailable()) {
                Component diff = Component.translatable(
                        "om_pack_updater.modal.diff",
                        String.valueOf(Math.max(1, res.estimatedFileCount())),
                        IndexFetcher.formatBytes(res.estimatedDownloadBytes())
                );
                graphics.drawString(this.font, diff, cardLeft + 14, cardTop + 40, TEXT_SECONDARY, false);
            }
        }

        // Scrollable changelog text clipped cleanly to the inner dark panel
        graphics.enableScissor(logLeft + 2, logTop + 2, logLeft + logW - 2, logTop + logH - 2);
        int y = logTop + 6 - (int) Math.round(scrollOffset);
        for (StyledLine sl : renderedLines) {
            y += sl.extraSpaceBefore();
            if (y + 11 >= logTop && y <= logTop + logH) {
                graphics.drawString(this.font, sl.text(), logLeft + 8, y, sl.color(), false);
            }
            y += 11;
        }
        graphics.disableScissor();

        // Subtle scrollbar thumb if content overflows
        if (contentHeight > logH) {
            int trackH = logH - 8;
            int thumbH = Math.max(18, (int) Math.round((double) logH / contentHeight * trackH));
            double maxScroll = Math.max(1.0, contentHeight - logH + 6);
            int thumbY = logTop + 4 + (int) Math.round((scrollOffset / maxScroll) * (trackH - thumbH));
            graphics.fill(logLeft + logW - 5, thumbY, logLeft + logW - 2, thumbY + thumbH, 0xAA334155);
        }

        // Shield text (or live handoff status)
        int shieldY = logTop + logH + 6;
        String stripMsg = !inlineStatus.isEmpty()
                ? inlineStatus
                : "✓ " + Component.translatable("om_pack_updater.shield").getString();
        int stripColor = !inlineStatus.isEmpty() ? inlineStatusColor : 0xFFA7F3D0;
        String clipped = this.font.width(stripMsg) > logW - 12
                ? this.font.plainSubstrByWidth(stripMsg, logW - 18) + "..."
                : stripMsg;
        graphics.drawString(this.font, clipped, logLeft + 6, shieldY + 5, stripColor, false);
    }

    @Override
    public void onClose() {
        if (!handoffInProgress) {
            Minecraft.getInstance().setScreen(parent);
        }
    }
}
