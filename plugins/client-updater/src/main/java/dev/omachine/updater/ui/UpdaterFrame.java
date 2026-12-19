package dev.omachine.updater.ui;

import dev.omachine.updater.core.InstanceLocator;
import dev.omachine.updater.core.LauncherHelper;
import dev.omachine.updater.core.PackStateStore;
import dev.omachine.updater.core.ParallelDownloader;
import dev.omachine.updater.core.ReconcilePlanner;
import dev.omachine.updater.core.ReleaseIndex;
import dev.omachine.updater.core.RunningGameGuard;
import dev.omachine.updater.core.UpdateExecutor;
import java.time.Duration;
import java.util.Optional;
import java.awt.BorderLayout;
import java.awt.CardLayout;
import java.awt.Color;
import java.awt.Desktop;
import java.awt.Dimension;
import java.awt.FlowLayout;
import java.awt.Graphics2D;
import java.awt.GridBagConstraints;
import java.awt.GridBagLayout;
import java.awt.Insets;
import java.awt.image.BufferedImage;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import javax.imageio.ImageIO;
import javax.swing.BorderFactory;
import javax.swing.Box;
import javax.swing.BoxLayout;
import javax.swing.DefaultComboBoxModel;
import javax.swing.JComboBox;
import javax.swing.JDialog;
import javax.swing.JFileChooser;
import javax.swing.JFrame;
import javax.swing.JLabel;
import javax.swing.JPanel;
import javax.swing.JScrollPane;
import javax.swing.JTextArea;
import javax.swing.JTextField;
import javax.swing.ScrollPaneConstants;
import javax.swing.SwingUtilities;
import javax.swing.Timer;

/**
 * Custom-painted HiDPI dark-obsidian desktop interface for O-Machine Companion SMP Client Updater.
 */
public final class UpdaterFrame extends JFrame {
    private static final int WINDOW_W = 780;
    private static final int WINDOW_H = 620;

    private final I18n i18n;
    private final String indexUrl;
    private String githubMirror;
    private String assetMirror;
    private final int maxChunks;
    private final long waitPid;
    private boolean pendingAutoUpdate;
    private Optional<LauncherHelper.DetectedLauncher> detectedLauncher = Optional.empty();

    private final CustomComponents.ObsidianCanvas rootPanel = new CustomComponents.ObsidianCanvas();
    private final JLabel titleLabel = new JLabel("O-Machine Companion SMP");
    private final JLabel subtitleLabel = new JLabel("Minecraft 1.21.4 · Fabric 0.20.1");
    private final CustomComponents.PillBadge versionPill = new CustomComponents.PillBadge(
            "Checking...", Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER
    );
    private final CustomComponents.GhostButton mirrorBtn;
    private final CustomComponents.SegmentedToggle langToggle;

    private final JLabel instanceTitleLabel = new JLabel();
    private final CustomComponents.PillBadge launcherBadge = new CustomComponents.PillBadge(
            "Minecraft", Theme.ACCENT_TEAL, Theme.EMERALD_SOFT, Theme.EMERALD_BORDER
    );
    private final DefaultComboBoxModel<InstanceChoice> instanceModel = new DefaultComboBoxModel<>();
    private final JComboBox<InstanceChoice> instanceCombo = new JComboBox<>(instanceModel);
    private final CustomComponents.GhostButton browseBtn;
    private final CustomComponents.GhostButton recheckBtn;

    private final CustomComponents.RoundedCard runningBanner = new CustomComponents.RoundedCard(
            12, Theme.AMBER_SOFT, Theme.AMBER_BORDER
    );
    private final JLabel runningLabel = new JLabel();

    private final CustomComponents.SegmentedToggle contentTabs;
    private final JPanel summaryPillsPanel = new JPanel(new FlowLayout(FlowLayout.RIGHT, 6, 0));
    private final CardLayout contentCards = new CardLayout();
    private final JPanel contentCardHolder = new JPanel(contentCards);
    private final JPanel changesListPanel = new JPanel();
    private final JPanel changelogPanel = new JPanel();

    private final JLabel shieldLabel = new JLabel();
    private final CustomComponents.GradientProgressBar progressBar = new CustomComponents.GradientProgressBar();
    private final JLabel progressLeftLabel = new JLabel();
    private final JLabel progressRightLabel = new JLabel();
    private final CustomComponents.GhostButton openFolderBtn;
    private final CustomComponents.GhostButton openLauncherBtn;
    private final CustomComponents.GradientButton primaryBtn;

    private final Map<String, DiffRow> diffRowsByPath = new LinkedHashMap<>();
    private final Timer shimmerTimer;

    private List<InstanceLocator.Candidate> candidates = new ArrayList<>();
    private ReleaseIndex currentIndex;
    private ReconcilePlanner.Plan currentPlan;
    private boolean gameRunning;
    private boolean busy;
    private boolean finishedUpdate;
    private String lastError;

    private record InstanceChoice(InstanceLocator.Candidate candidate) {
        @Override
        public String toString() {
            String pathStr = candidate.path().toString();
            if (pathStr.length() > 54) {
                pathStr = "..." + pathStr.substring(pathStr.length() - 51);
            }
            return candidate.displayName() + "  ·  " + pathStr;
        }
    }

    public UpdaterFrame(String indexUrl, String initialMirror, Path explicitInstance, I18n.Lang forceLang) {
        this(indexUrl, initialMirror, "", 6, explicitInstance, -1L, false, forceLang);
    }

    public UpdaterFrame(
            String indexUrl,
            String initialMirror,
            String initialAssetMirror,
            int maxChunks,
            Path explicitInstance,
            long waitPid,
            boolean autoUpdate,
            I18n.Lang forceLang
    ) {
        this.i18n = forceLang != null ? new I18n(forceLang) : new I18n();
        this.indexUrl = indexUrl;
        String rawMirror = initialMirror == null ? "" : initialMirror.trim();
        this.githubMirror = ParallelDownloader.AUTO_MIRROR_TOKEN.equalsIgnoreCase(rawMirror)
                ? ParallelDownloader.AUTO_MIRROR_TOKEN
                : ParallelDownloader.normalizeMirror(rawMirror);
        this.assetMirror = ParallelDownloader.normalizeAssetMirrorBase(initialAssetMirror);
        this.maxChunks = Math.max(1, Math.min(8, maxChunks));
        this.waitPid = waitPid;
        this.pendingAutoUpdate = autoUpdate;

        this.mirrorBtn = new CustomComponents.GhostButton(i18n.mirrorButton(), 30);
        this.langToggle = new CustomComponents.SegmentedToggle(
                "中文", "EN", i18n.isZh() ? 0 : 1, 30,
                idx -> {
                    i18n.setLang(idx == 0 ? I18n.Lang.ZH : I18n.Lang.EN);
                    refreshTexts();
                }
        );
        this.browseBtn = new CustomComponents.GhostButton(i18n.browse(), 34);
        this.recheckBtn = new CustomComponents.GhostButton(i18n.recheck(), 28);
        this.contentTabs = new CustomComponents.SegmentedToggle(
                i18n.tabChanges(), i18n.tabChangelog(), 0, 30,
                idx -> contentCards.show(contentCardHolder, idx == 0 ? "changes" : "changelog")
        );
        this.openFolderBtn = new CustomComponents.GhostButton(i18n.openFolder(), 40);
        this.openLauncherBtn = new CustomComponents.GhostButton(i18n.openLauncher("Launcher"), 40);
        this.openLauncherBtn.setVisible(false);
        this.primaryBtn = new CustomComponents.GradientButton(i18n.updateNow());

        setTitle(i18n.windowTitle());
        setDefaultCloseOperation(JFrame.EXIT_ON_CLOSE);
        setSize(WINDOW_W, WINDOW_H);
        setMinimumSize(new Dimension(700, 560));
        setLocationRelativeTo(null);
        setResizable(true);

        buildLayout();
        wireEvents();

        this.shimmerTimer = new Timer(35, e -> progressBar.advanceShimmer());
        populateInitialInstances(explicitInstance);
        refreshTexts();
    }

    public void startInitialCheck() {
        if (waitPid > 0) {
            waitForPidThenCheckAsync();
        } else {
            checkAsync();
        }
    }

    private void waitForPidThenCheckAsync() {
        setBusyState(true);
        versionPill.setStyle(i18n.t("交接中...", "Handoff..."), Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER);
        progressLeftLabel.setText(i18n.waitingForMinecraft());
        progressRightLabel.setText("PID " + waitPid);
        progressBar.setIndeterminate(true);
        progressBar.setSuccess(false);
        shimmerTimer.start();
        renderWaitingState();

        Thread waiter = new Thread(() -> {
            try {
                LauncherHelper.waitForPidExit(waitPid, Duration.ofSeconds(30));
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            SwingUtilities.invokeLater(this::checkAsync);
        }, "om-updater-wait-pid");
        waiter.setDaemon(true);
        waiter.start();
    }

    private void renderWaitingState() {
        changesListPanel.removeAll();
        diffRowsByPath.clear();
        JPanel box = new JPanel();
        box.setOpaque(false);
        box.setLayout(new BoxLayout(box, BoxLayout.Y_AXIS));
        box.setBorder(BorderFactory.createEmptyBorder(58, 20, 40, 20));
        JLabel icon = new JLabel("↻", JLabel.CENTER);
        icon.setFont(new java.awt.Font(Theme.FONT_TITLE.getFamily(), java.awt.Font.BOLD, 34));
        icon.setForeground(Theme.ACCENT_SKY);
        icon.setAlignmentX(CENTER_ALIGNMENT);
        JLabel msg = new JLabel(i18n.waitingForMinecraft());
        msg.setFont(Theme.FONT_SECTION);
        msg.setForeground(Theme.TEXT_PRIMARY);
        msg.setBorder(BorderFactory.createEmptyBorder(0, 8, 0, 8));
        msg.setAlignmentX(CENTER_ALIGNMENT);
        JLabel sub = new JLabel(i18n.waitingSubtitle());
        sub.setFont(Theme.FONT_BODY);
        sub.setForeground(Theme.TEXT_SECONDARY);
        sub.setAlignmentX(CENTER_ALIGNMENT);
        box.add(icon);
        box.add(Box.createVerticalStrut(10));
        box.add(msg);
        box.add(Box.createVerticalStrut(6));
        box.add(sub);
        changesListPanel.add(box);
        changesListPanel.revalidate();
        changesListPanel.repaint();
    }

    private void buildLayout() {
        rootPanel.setLayout(new BorderLayout(0, 12));
        rootPanel.setBorder(BorderFactory.createEmptyBorder(18, 22, 18, 22));
        setContentPane(rootPanel);

        // 1. Top Header
        JPanel header = new JPanel(new BorderLayout(12, 0));
        header.setOpaque(false);

        JPanel brandLeft = new JPanel(new BorderLayout(12, 0));
        brandLeft.setOpaque(false);
        brandLeft.add(new CustomComponents.OracleRingLogo(), BorderLayout.WEST);

        JPanel brandText = new JPanel();
        brandText.setOpaque(false);
        brandText.setLayout(new BoxLayout(brandText, BoxLayout.Y_AXIS));
        titleLabel.setFont(Theme.FONT_TITLE);
        titleLabel.setForeground(Theme.TEXT_PRIMARY);
        titleLabel.setBorder(BorderFactory.createEmptyBorder(0, 0, 0, 10));
        subtitleLabel.setFont(Theme.FONT_SUBTITLE);
        subtitleLabel.setForeground(Theme.TEXT_SECONDARY);
        brandText.add(titleLabel);
        brandText.add(Box.createVerticalStrut(2));
        brandText.add(subtitleLabel);
        brandLeft.add(brandText, BorderLayout.CENTER);

        JPanel headerRight = new JPanel(new FlowLayout(FlowLayout.RIGHT, 8, 4));
        headerRight.setOpaque(false);
        headerRight.add(versionPill);
        headerRight.add(mirrorBtn);
        headerRight.add(langToggle);

        header.add(brandLeft, BorderLayout.WEST);
        header.add(headerRight, BorderLayout.EAST);
        rootPanel.add(header, BorderLayout.NORTH);

        // 2. Center Stack (Instance Card + Optional Warning + Tabbed Diff Card + Safety Strip)
        JPanel center = new JPanel(new GridBagLayout());
        center.setOpaque(false);
        GridBagConstraints gc = new GridBagConstraints();
        gc.gridx = 0;
        gc.weightx = 1.0;
        gc.fill = GridBagConstraints.HORIZONTAL;

        // 2a. Instance Card
        CustomComponents.RoundedCard instanceCard = new CustomComponents.RoundedCard(14);
        instanceCard.setLayout(new BorderLayout(10, 8));
        instanceCard.setBorder(BorderFactory.createEmptyBorder(12, 14, 12, 14));

        JPanel instTop = new JPanel(new BorderLayout(8, 0));
        instTop.setOpaque(false);
        instanceTitleLabel.setFont(Theme.FONT_SECTION);
        instanceTitleLabel.setForeground(Theme.TEXT_PRIMARY);
        instTop.add(instanceTitleLabel, BorderLayout.WEST);
        instTop.add(launcherBadge, BorderLayout.EAST);

        JPanel instRow = new JPanel(new BorderLayout(10, 0));
        instRow.setOpaque(false);
        CustomComponents.styleDarkCombo(instanceCombo);
        instRow.add(instanceCombo, BorderLayout.CENTER);
        instRow.add(browseBtn, BorderLayout.EAST);

        instanceCard.add(instTop, BorderLayout.NORTH);
        instanceCard.add(instRow, BorderLayout.CENTER);

        gc.gridy = 0;
        gc.weighty = 0;
        gc.insets = new Insets(0, 0, 10, 0);
        center.add(instanceCard, gc);

        // 2b. Running-Game Warning Banner (hidden unless detected)
        runningBanner.setLayout(new BorderLayout(10, 0));
        runningBanner.setBorder(BorderFactory.createEmptyBorder(8, 12, 8, 12));
        runningBanner.add(new CustomComponents.WarningIcon(), BorderLayout.WEST);
        runningLabel.setFont(Theme.FONT_BODY_BOLD);
        runningLabel.setForeground(Theme.AMBER);
        runningBanner.add(runningLabel, BorderLayout.CENTER);
        runningBanner.add(recheckBtn, BorderLayout.EAST);
        runningBanner.setVisible(false);

        gc.gridy = 1;
        gc.insets = new Insets(0, 0, 10, 0);
        center.add(runningBanner, gc);

        // 2c. Main Tabbed Card (Changes + Changelog)
        CustomComponents.RoundedCard mainCard = new CustomComponents.RoundedCard(16);
        mainCard.setLayout(new BorderLayout(0, 10));
        mainCard.setBorder(BorderFactory.createEmptyBorder(12, 14, 12, 14));

        JPanel tabBar = new JPanel(new BorderLayout(8, 0));
        tabBar.setOpaque(false);
        summaryPillsPanel.setOpaque(false);
        tabBar.add(contentTabs, BorderLayout.WEST);
        tabBar.add(summaryPillsPanel, BorderLayout.EAST);
        mainCard.add(tabBar, BorderLayout.NORTH);

        // Changes list inside dark inner container
        changesListPanel.setOpaque(true);
        changesListPanel.setBackground(Theme.BG_CARD_INNER);
        changesListPanel.setLayout(new BoxLayout(changesListPanel, BoxLayout.Y_AXIS));
        JScrollPane changesScroll = createDarkScrollPane(changesListPanel);

        // Styled changelog panel (renders headings, callouts, and bullets cleanly without raw '#' marks)
        changelogPanel.setOpaque(true);
        changelogPanel.setBackground(Theme.BG_CARD_INNER);
        changelogPanel.setLayout(new BoxLayout(changelogPanel, BoxLayout.Y_AXIS));
        changelogPanel.setBorder(BorderFactory.createEmptyBorder(14, 16, 14, 16));
        JScrollPane changelogScroll = createDarkScrollPane(changelogPanel);

        contentCardHolder.setOpaque(false);
        contentCardHolder.add(changesScroll, "changes");
        contentCardHolder.add(changelogScroll, "changelog");
        mainCard.add(contentCardHolder, BorderLayout.CENTER);

        gc.gridy = 2;
        gc.weighty = 1.0;
        gc.fill = GridBagConstraints.BOTH;
        gc.insets = new Insets(0, 0, 10, 0);
        center.add(mainCard, gc);

        // 2d. User-Data Protection Shield Strip
        CustomComponents.RoundedCard shieldBar = new CustomComponents.RoundedCard(
                10, Theme.EMERALD_SOFT, Theme.EMERALD_BORDER
        );
        shieldBar.setLayout(new BorderLayout(8, 0));
        shieldBar.setBorder(BorderFactory.createEmptyBorder(7, 12, 7, 12));
        shieldBar.add(new CustomComponents.ShieldIcon(Theme.EMERALD), BorderLayout.WEST);
        shieldLabel.setFont(Theme.FONT_SMALL);
        shieldLabel.setForeground(new Color(0xA7, 0xF3, 0xD0));
        shieldBar.add(shieldLabel, BorderLayout.CENTER);

        gc.gridy = 3;
        gc.weighty = 0;
        gc.fill = GridBagConstraints.HORIZONTAL;
        gc.insets = new Insets(0, 0, 0, 0);
        center.add(shieldBar, gc);

        rootPanel.add(center, BorderLayout.CENTER);

        // 3. Bottom Progress & Action Footer
        JPanel footer = new JPanel(new BorderLayout(0, 10));
        footer.setOpaque(false);

        JPanel progressBlock = new JPanel(new BorderLayout(0, 5));
        progressBlock.setOpaque(false);
        JPanel progressLabels = new JPanel(new BorderLayout(10, 0));
        progressLabels.setOpaque(false);
        progressLeftLabel.setFont(Theme.FONT_SMALL);
        progressLeftLabel.setForeground(Theme.TEXT_SECONDARY);
        progressRightLabel.setFont(Theme.FONT_MONO);
        progressRightLabel.setForeground(Theme.TEXT_SECONDARY);
        progressLabels.add(progressLeftLabel, BorderLayout.WEST);
        progressLabels.add(progressRightLabel, BorderLayout.EAST);
        progressBlock.add(progressLabels, BorderLayout.NORTH);
        progressBlock.add(progressBar, BorderLayout.CENTER);

        JPanel buttonRow = new JPanel(new BorderLayout(12, 0));
        buttonRow.setOpaque(false);
        JPanel leftBtns = new JPanel(new FlowLayout(FlowLayout.LEFT, 8, 0));
        leftBtns.setOpaque(false);
        leftBtns.add(openFolderBtn);
        leftBtns.add(openLauncherBtn);
        buttonRow.add(leftBtns, BorderLayout.WEST);
        buttonRow.add(primaryBtn, BorderLayout.EAST);

        footer.add(progressBlock, BorderLayout.NORTH);
        footer.add(buttonRow, BorderLayout.SOUTH);
        rootPanel.add(footer, BorderLayout.SOUTH);
    }

    private JScrollPane createDarkScrollPane(java.awt.Component view) {
        JScrollPane sp = new JScrollPane(view);
        sp.setBorder(BorderFactory.createLineBorder(Theme.BORDER_SUBTLE, 1));
        sp.setBackground(Theme.BG_CARD_INNER);
        sp.getViewport().setBackground(Theme.BG_CARD_INNER);
        sp.setHorizontalScrollBarPolicy(ScrollPaneConstants.HORIZONTAL_SCROLLBAR_NEVER);
        sp.getVerticalScrollBar().setUI(new CustomComponents.DarkScrollBarUI());
        sp.getVerticalScrollBar().setBackground(Theme.BG_CARD_INNER);
        sp.getVerticalScrollBar().setPreferredSize(new Dimension(9, 0));
        sp.getVerticalScrollBar().setUnitIncrement(16);
        return sp;
    }

    private void wireEvents() {
        instanceCombo.addActionListener(e -> {
            if (!busy) {
                finishedUpdate = false;
                updateLauncherBadge();
                recomputePlanOnly();
            }
        });
        browseBtn.addActionListener(e -> chooseInstanceFolder());
        recheckBtn.addActionListener(e -> recomputePlanOnly());
        mirrorBtn.addActionListener(e -> openMirrorDialog());
        openFolderBtn.addActionListener(e -> openSelectedFolder());
        openLauncherBtn.addActionListener(e -> detectedLauncher.ifPresent(LauncherHelper::launch));
        primaryBtn.addActionListener(e -> startUpdateAsync());
    }

    private void populateInitialInstances(Path explicitInstance) {
        List<InstanceLocator.Candidate> found = new ArrayList<>();
        if (explicitInstance != null) {
            Path norm = explicitInstance.toAbsolutePath().normalize();
            found.add(new InstanceLocator.Candidate(
                    norm,
                    "Selected",
                    norm.getFileName() != null ? norm.getFileName().toString() : norm.toString(),
                    PackStateStore.detectInstalledVersion(norm),
                    200
            ));
        }
        found.addAll(InstanceLocator.discoverDefaults());
        this.candidates = found;

        instanceModel.removeAllElements();
        for (InstanceLocator.Candidate c : candidates) {
            instanceModel.addElement(new InstanceChoice(c));
        }
        updateLauncherBadge();
    }

    private Path selectedInstanceDir() {
        Object sel = instanceCombo.getSelectedItem();
        if (sel instanceof InstanceChoice ic) {
            return ic.candidate().path();
        }
        return null;
    }

    private void updateLauncherBadge() {
        Object sel = instanceCombo.getSelectedItem();
        if (sel instanceof InstanceChoice ic) {
            launcherBadge.setStyle(
                    i18n.launcherDisplay(ic.candidate().launcherLabel()),
                    Theme.ACCENT_TEAL,
                    Theme.EMERALD_SOFT,
                    Theme.EMERALD_BORDER
            );
            openFolderBtn.setEnabled(Files.isDirectory(ic.candidate().path()));
            detectedLauncher = LauncherHelper.detectLauncher(ic.candidate().path());
            if (detectedLauncher.isPresent()) {
                openLauncherBtn.setText(i18n.openLauncher(detectedLauncher.get().displayName()));
                openLauncherBtn.setVisible(true);
            } else {
                openLauncherBtn.setVisible(false);
            }
        } else {
            launcherBadge.setStyle(i18n.t("未选择", "None"), Theme.TEXT_MUTED, Theme.SLATE_SOFT, Theme.SLATE_BORDER);
            openFolderBtn.setEnabled(false);
            detectedLauncher = Optional.empty();
            openLauncherBtn.setVisible(false);
        }
    }

    private void chooseInstanceFolder() {
        JFileChooser fc = new JFileChooser();
        fc.setFileSelectionMode(JFileChooser.DIRECTORIES_ONLY);
        fc.setDialogTitle(i18n.t("选择 Minecraft 实例文件夹（包含 mods/ 的目录）", "Select Minecraft Instance Folder (contains mods/)"));
        Path cur = selectedInstanceDir();
        if (cur != null && Files.isDirectory(cur)) {
            fc.setCurrentDirectory(cur.toFile());
        }
        if (fc.showOpenDialog(this) == JFileChooser.APPROVE_OPTION) {
            File picked = fc.getSelectedFile();
            if (picked != null && picked.isDirectory()) {
                Path dir = picked.toPath().toAbsolutePath().normalize();
                if (Files.isDirectory(dir.resolve("minecraft")) && !Files.isDirectory(dir.resolve("mods"))) {
                    dir = dir.resolve("minecraft");
                }
                InstanceLocator.Candidate manual = new InstanceLocator.Candidate(
                        dir,
                        "Custom",
                        dir.getFileName() != null ? dir.getFileName().toString() : dir.toString(),
                        PackStateStore.detectInstalledVersion(dir),
                        150
                );
                InstanceChoice choice = new InstanceChoice(manual);
                instanceModel.insertElementAt(choice, 0);
                instanceCombo.setSelectedIndex(0);
                finishedUpdate = false;
                updateLauncherBadge();
                recomputePlanOnly();
            }
        }
    }

    private void openMirrorDialog() {
        JDialog dlg = new JDialog(this, i18n.mirrorDialogTitle(), true);
        dlg.setSize(520, 320);
        dlg.setLocationRelativeTo(this);

        CustomComponents.ObsidianCanvas panel = new CustomComponents.ObsidianCanvas();
        panel.setLayout(new BorderLayout(0, 12));
        panel.setBorder(BorderFactory.createEmptyBorder(16, 18, 16, 18));

        JLabel help = new JLabel("<html><body style='width:450px'>" + i18n.mirrorDialogHelp() + "</body></html>");
        help.setFont(Theme.FONT_BODY);
        help.setForeground(Theme.TEXT_SECONDARY);
        panel.add(help, BorderLayout.NORTH);

        JPanel center = new JPanel();
        center.setOpaque(false);
        center.setLayout(new BoxLayout(center, BoxLayout.Y_AXIS));

        JLabel ghLbl = new JLabel(i18n.t("GitHub 索引与配置源（auto = 自动最优，留空 = 直连）：", "GitHub Manifest & Config Source ('auto' = automatic failover, blank = direct):"));
        ghLbl.setFont(Theme.FONT_SMALL);
        ghLbl.setForeground(Theme.TEXT_SECONDARY);
        ghLbl.setAlignmentX(LEFT_ALIGNMENT);
        center.add(ghLbl);
        center.add(Box.createVerticalStrut(4));

        JTextField input = styleDarkInput(new JTextField(githubMirror));
        center.add(input);
        center.add(Box.createVerticalStrut(8));

        JPanel presets = new JPanel(new FlowLayout(FlowLayout.LEFT, 8, 0));
        presets.setOpaque(false);
        presets.setAlignmentX(LEFT_ALIGNMENT);
        CustomComponents.GhostButton autoBtn = new CustomComponents.GhostButton(i18n.t("自动最优 (推荐)", "Auto (Recommended)"), 28);
        CustomComponents.GhostButton directBtn = new CustomComponents.GhostButton(i18n.t("直连", "Direct"), 28);
        CustomComponents.GhostButton ghproxyBtn = new CustomComponents.GhostButton("gh-proxy.com", 28);
        autoBtn.addActionListener(e -> input.setText(ParallelDownloader.AUTO_MIRROR_TOKEN));
        directBtn.addActionListener(e -> input.setText(""));
        ghproxyBtn.addActionListener(e -> input.setText(ParallelDownloader.DEFAULT_GH_PROXY));
        presets.add(autoBtn);
        presets.add(directBtn);
        presets.add(ghproxyBtn);
        center.add(presets);
        center.add(Box.createVerticalStrut(12));

        JLabel ossLbl = new JLabel(i18n.t("可选国内 Mod 加速源（阿里云 OSS / COS / R2 基址，留空直连 Modrinth）：", "Optional Asset Mirror Base URL (OSS / COS / R2, blank = Modrinth CDN):"));
        ossLbl.setFont(Theme.FONT_SMALL);
        ossLbl.setForeground(Theme.TEXT_SECONDARY);
        ossLbl.setAlignmentX(LEFT_ALIGNMENT);
        center.add(ossLbl);
        center.add(Box.createVerticalStrut(4));

        JTextField assetInput = styleDarkInput(new JTextField(assetMirror));
        center.add(assetInput);

        panel.add(center, BorderLayout.CENTER);

        JPanel actions = new JPanel(new FlowLayout(FlowLayout.RIGHT, 8, 0));
        actions.setOpaque(false);
        CustomComponents.GhostButton cancel = new CustomComponents.GhostButton(i18n.t("取消", "Cancel"), 34);
        CustomComponents.GradientButton save = new CustomComponents.GradientButton(i18n.t("保存并重新检测", "Save & Recheck"));
        cancel.addActionListener(e -> dlg.dispose());
        save.addActionListener(e -> {
            String rawGh = input.getText().trim();
            this.githubMirror = ParallelDownloader.AUTO_MIRROR_TOKEN.equalsIgnoreCase(rawGh)
                    ? ParallelDownloader.AUTO_MIRROR_TOKEN
                    : ParallelDownloader.normalizeMirror(rawGh);
            this.assetMirror = ParallelDownloader.normalizeAssetMirrorBase(assetInput.getText());
            dlg.dispose();
            refreshTexts();
            checkAsync();
        });
        actions.add(cancel);
        actions.add(save);
        panel.add(actions, BorderLayout.SOUTH);

        dlg.setContentPane(panel);
        dlg.setVisible(true);
    }

    private static JTextField styleDarkInput(JTextField field) {
        field.setBackground(Theme.BG_INPUT);
        field.setForeground(Theme.TEXT_PRIMARY);
        field.setCaretColor(Theme.ACCENT_SKY);
        field.setFont(Theme.FONT_MONO);
        field.setBorder(BorderFactory.createCompoundBorder(
                BorderFactory.createLineBorder(Theme.BORDER_STRONG, 1),
                BorderFactory.createEmptyBorder(7, 10, 7, 10)
        ));
        field.setMaximumSize(new Dimension(Integer.MAX_VALUE, 34));
        field.setAlignmentX(LEFT_ALIGNMENT);
        return field;
    }

    private void openSelectedFolder() {
        Path dir = selectedInstanceDir();
        if (dir == null || !Files.isDirectory(dir)) {
            return;
        }
        try {
            if (Desktop.isDesktopSupported()) {
                Desktop.getDesktop().open(dir.toFile());
            }
        } catch (IOException ignored) {
            // Best effort
        }
    }

    private void checkAsync() {
        setBusyState(true);
        lastError = null;
        progressLeftLabel.setText(i18n.checkingRemote());
        progressRightLabel.setText("");
        progressBar.setIndeterminate(true);
        progressBar.setSuccess(false);
        shimmerTimer.start();

        Thread worker = new Thread(() -> {
            try {
                ParallelDownloader dl = new ParallelDownloader(githubMirror, assetMirror, maxChunks);
                String raw = indexUrl.startsWith("file://")
                        ? Files.readString(Path.of(java.net.URI.create(indexUrl)))
                        : dl.fetchText(indexUrl);
                ReleaseIndex index = ReleaseIndex.parse(raw);
                SwingUtilities.invokeLater(() -> {
                    currentIndex = index;
                    subtitleLabel.setText("Minecraft " + index.minecraftVersion() + " · Fabric " + index.fabricLoader());
                    setBusyState(false);
                    recomputePlanOnly();
                    if (pendingAutoUpdate && currentPlan != null && !currentPlan.isUpToDate() && !gameRunning) {
                        pendingAutoUpdate = false;
                        startUpdateAsync();
                    }
                });
            } catch (Exception ex) {
                SwingUtilities.invokeLater(() -> {
                    lastError = ex.getMessage();
                    setBusyState(false);
                    renderErrorState(ex.getMessage());
                });
            }
        }, "om-updater-check");
        worker.setDaemon(true);
        worker.start();
    }

    private void recomputePlanOnly() {
        shimmerTimer.stop();
        progressBar.setIndeterminate(false);
        Path dir = selectedInstanceDir();
        if (currentIndex == null) {
            if (lastError != null) {
                renderErrorState(lastError);
            }
            return;
        }
        if (dir == null) {
            currentPlan = null;
            gameRunning = false;
            runningBanner.setVisible(false);
            versionPill.setStyle("v" + currentIndex.packVersion(), Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER);
            progressLeftLabel.setText(i18n.noInstanceSelected());
            progressRightLabel.setText("");
            primaryBtn.setEnabled(false);
            primaryBtn.setSuccessStyle(false);
            rebuildChangesList(null);
            return;
        }

        gameRunning = RunningGameGuard.isInstanceLikelyRunning(dir);
        runningBanner.setVisible(gameRunning);
        PackStateStore.PackState prevState = PackStateStore.load(dir);
        currentPlan = ReconcilePlanner.plan(dir, currentIndex, prevState);

        applyPlanToUi(currentPlan, currentIndex, finishedUpdate);
    }

    private void startUpdateAsync() {
        if (busy || currentPlan == null || currentIndex == null) {
            return;
        }
        if (RunningGameGuard.isInstanceLikelyRunning(currentPlan.instanceDir())) {
            gameRunning = true;
            runningBanner.setVisible(true);
            primaryBtn.setEnabled(false);
            return;
        }

        setBusyState(true);
        finishedUpdate = false;
        primaryBtn.setText(i18n.updating());
        primaryBtn.setSuccessStyle(false);
        progressBar.setIndeterminate(false);
        progressBar.setProgress(0.0);
        progressBar.setSuccess(false);

        ReconcilePlanner.Plan planToRun = currentPlan;
        ParallelDownloader downloader = new ParallelDownloader(githubMirror, assetMirror, maxChunks);

        Thread worker = new Thread(() -> {
            try {
                UpdateExecutor.execute(planToRun, downloader, new UpdateExecutor.Listener() {
                    @Override
                    public void onItemState(String relPath, String status, double itemFraction) {
                        SwingUtilities.invokeLater(() -> {
                            DiffRow row = diffRowsByPath.get(relPath);
                            if (row != null) {
                                row.setStatus(status, itemFraction);
                            }
                        });
                    }

                    @Override
                    public void onProgress(long bytesDone, long bytesTotal, double bytesPerSec, String activeFile) {
                        SwingUtilities.invokeLater(() -> {
                            double frac = bytesTotal > 0 ? Math.min(1.0, (double) bytesDone / bytesTotal) : 1.0;
                            progressBar.setProgress(frac);
                            String shortName = activeFile.contains("/")
                                    ? activeFile.substring(activeFile.lastIndexOf('/') + 1)
                                    : activeFile;
                            if (!shortName.isEmpty()) {
                                progressLeftLabel.setText(i18n.t("正在下载 ", "Downloading ") + shortName);
                            }
                            long remBytes = Math.max(0, bytesTotal - bytesDone);
                            String eta = bytesPerSec > 1024
                                    ? String.format(Locale.ROOT, " · ETA %ds", Math.max(1, (long) Math.ceil(remBytes / bytesPerSec)))
                                    : "";
                            String speed = bytesPerSec > 0 ? Theme.formatBytes((long) bytesPerSec) + "/s" : "";
                            progressRightLabel.setText(
                                    Theme.formatBytes(bytesDone) + " / " + Theme.formatBytes(bytesTotal)
                                            + (speed.isEmpty() ? "" : " · " + speed) + eta
                            );
                        });
                    }
                });
                SwingUtilities.invokeLater(() -> {
                    finishedUpdate = true;
                    setBusyState(false);
                    progressBar.setProgress(1.0);
                    progressBar.setSuccess(true);
                    recomputePlanOnly();
                });
            } catch (Exception ex) {
                SwingUtilities.invokeLater(() -> {
                    setBusyState(false);
                    lastError = ex.getMessage();
                    renderErrorState(ex.getMessage());
                });
            }
        }, "om-updater-exec");
        worker.setDaemon(true);
        worker.start();
    }

    private void setBusyState(boolean busy) {
        this.busy = busy;
        instanceCombo.setEnabled(!busy);
        browseBtn.setEnabled(!busy);
        mirrorBtn.setEnabled(!busy);
        primaryBtn.setEnabled(!busy && !gameRunning && currentPlan != null && !currentPlan.isUpToDate());
    }

    private void applyPlanToUi(ReconcilePlanner.Plan plan, ReleaseIndex index, boolean justCompleted) {
        String fromVer = plan.fromVersion();
        String toVer = plan.toVersion();
        if (plan.isUpToDate()) {
            versionPill.setStyle("v" + toVer + " · " + i18n.t("最新 ✓", "Latest ✓"),
                    Theme.EMERALD, Theme.EMERALD_SOFT, Theme.EMERALD_BORDER);
            progressBar.setProgress(1.0);
            progressBar.setSuccess(true);
            progressLeftLabel.setText(i18n.upToDateHeadline(toVer, plan.unchangedPaths().size()));
            progressRightLabel.setText("SHA-512 ✓");
            primaryBtn.setText(justCompleted ? i18n.doneButton() : i18n.upToDateButton());
            primaryBtn.setSuccessStyle(true);
            primaryBtn.setEnabled(false);
        } else {
            String verText = (fromVer != null && !fromVer.isBlank() && !fromVer.equals(toVer))
                    ? "v" + fromVer + " → v" + toVer
                    : "→ v" + toVer;
            versionPill.setStyle(verText, Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER);
            progressBar.setProgress(0.0);
            progressBar.setSuccess(false);
            int dlCount = plan.countByAction(ReconcilePlanner.ActionType.ADD)
                    + plan.countByAction(ReconcilePlanner.ActionType.UPDATE);
            int rmCount = plan.countByAction(ReconcilePlanner.ActionType.REMOVE);
            progressLeftLabel.setText(i18n.readyStatus(dlCount, rmCount, plan.downloadBytes()));
            progressRightLabel.setText(plan.downloadBytes() > 0 ? Theme.formatBytes(plan.downloadBytes()) : "");
            primaryBtn.setText(i18n.updateNow());
            primaryBtn.setSuccessStyle(false);
            primaryBtn.setEnabled(!busy && !gameRunning);
        }

        rebuildSummaryPills(plan);
        rebuildChangesList(plan);
        String logText = i18n.isZh()
                ? (!index.changelogZh().isBlank() ? index.changelogZh() : index.changelogEn())
                : (!index.changelogEn().isBlank() ? index.changelogEn() : index.changelogZh());
        rebuildChangelogPanel(logText);
    }

    private void rebuildChangelogPanel(String markdownText) {
        changelogPanel.removeAll();
        if (markdownText != null) {
            for (String rawLine : markdownText.split("\r?\n")) {
                String line = rawLine.trim();
                if (line.isEmpty()) {
                    changelogPanel.add(Box.createVerticalStrut(6));
                    continue;
                }
                if (line.startsWith("# ")) {
                    JLabel h1 = new JLabel(line.substring(2).trim());
                    h1.setFont(Theme.FONT_TITLE.deriveFont(15.5f));
                    h1.setForeground(Theme.TEXT_PRIMARY);
                    h1.setBorder(BorderFactory.createEmptyBorder(0, 0, 0, 12));
                    h1.setAlignmentX(LEFT_ALIGNMENT);
                    changelogPanel.add(h1);
                    changelogPanel.add(Box.createVerticalStrut(6));
                } else if (line.startsWith("## ") || line.startsWith("### ")) {
                    String title = line.replaceFirst("^#{2,3}\\s+", "").trim();
                    JPanel sec = new JPanel(new FlowLayout(FlowLayout.LEFT, 0, 0));
                    sec.setOpaque(false);
                    sec.setAlignmentX(LEFT_ALIGNMENT);
                    JPanel bar = new JPanel();
                    bar.setPreferredSize(new Dimension(3, 14));
                    bar.setBackground(Theme.ACCENT_SKY);
                    JLabel h2 = new JLabel("  " + title);
                    h2.setFont(Theme.FONT_SECTION);
                    h2.setForeground(Theme.ACCENT_SKY);
                    h2.setBorder(BorderFactory.createEmptyBorder(0, 0, 0, 12));
                    sec.add(bar);
                    sec.add(h2);
                    sec.setMaximumSize(new Dimension(Integer.MAX_VALUE, 26));
                    changelogPanel.add(Box.createVerticalStrut(4));
                    changelogPanel.add(sec);
                    changelogPanel.add(Box.createVerticalStrut(4));
                } else if (line.startsWith("> ")) {
                    JLabel quote = new JLabel(line.substring(2).trim());
                    quote.setFont(Theme.FONT_BODY);
                    quote.setForeground(Theme.ACCENT_TEAL);
                    quote.setBorder(BorderFactory.createEmptyBorder(2, 10, 4, 0));
                    quote.setAlignmentX(LEFT_ALIGNMENT);
                    changelogPanel.add(quote);
                } else if (line.startsWith("- ") || line.startsWith("* ")) {
                    String clean = line.substring(2).trim().replace("**", "").replace("`", "");
                    JPanel row = new JPanel(new BorderLayout(8, 0));
                    row.setOpaque(false);
                    row.setAlignmentX(LEFT_ALIGNMENT);
                    JLabel dot = new JLabel("•");
                    dot.setFont(Theme.FONT_BODY_BOLD);
                    dot.setForeground(Theme.ACCENT_TEAL);
                    dot.setVerticalAlignment(JLabel.TOP);
                    JTextArea body = new JTextArea(clean);
                    body.setEditable(false);
                    body.setOpaque(false);
                    body.setLineWrap(true);
                    body.setWrapStyleWord(true);
                    body.setFont(Theme.FONT_BODY);
                    body.setForeground(new Color(0xCB, 0xD5, 0xE1));
                    body.setBorder(BorderFactory.createEmptyBorder(0, 0, 3, 4));
                    row.add(dot, BorderLayout.WEST);
                    row.add(body, BorderLayout.CENTER);
                    row.setMaximumSize(new Dimension(Integer.MAX_VALUE, 60));
                    changelogPanel.add(row);
                } else {
                    String clean = line.replace("**", "").replace("`", "");
                    JLabel para = new JLabel(clean);
                    para.setFont(Theme.FONT_BODY);
                    para.setForeground(Theme.TEXT_SECONDARY);
                    para.setAlignmentX(LEFT_ALIGNMENT);
                    changelogPanel.add(para);
                }
            }
        }
        changelogPanel.add(Box.createVerticalGlue());
        changelogPanel.revalidate();
        changelogPanel.repaint();
    }

    private void rebuildSummaryPills(ReconcilePlanner.Plan plan) {
        summaryPillsPanel.removeAll();
        int added = plan.countByAction(ReconcilePlanner.ActionType.ADD);
        int updated = plan.countByAction(ReconcilePlanner.ActionType.UPDATE);
        int removed = plan.countByAction(ReconcilePlanner.ActionType.REMOVE);
        int unchanged = plan.unchangedPaths().size();

        if (added > 0) {
            summaryPillsPanel.add(new CustomComponents.PillBadge(
                    "+" + added + " " + i18n.t("新增", "Add"), Theme.EMERALD, Theme.EMERALD_SOFT, Theme.EMERALD_BORDER
            ));
        }
        if (updated > 0) {
            summaryPillsPanel.add(new CustomComponents.PillBadge(
                    "↑" + updated + " " + i18n.t("更新", "Upd"), Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER
            ));
        }
        if (removed > 0) {
            summaryPillsPanel.add(new CustomComponents.PillBadge(
                    "−" + removed + " " + i18n.t("清理", "Del"), Theme.ROSE, Theme.ROSE_SOFT, Theme.ROSE_BORDER
            ));
        }
        summaryPillsPanel.add(new CustomComponents.PillBadge(
                "✓ " + unchanged + " " + i18n.t("跳过", "OK"), Theme.TEXT_SECONDARY, Theme.SLATE_SOFT, Theme.SLATE_BORDER
        ));
        summaryPillsPanel.revalidate();
        summaryPillsPanel.repaint();
    }

    private void rebuildChangesList(ReconcilePlanner.Plan plan) {
        changesListPanel.removeAll();
        diffRowsByPath.clear();

        if (plan == null) {
            changesListPanel.revalidate();
            changesListPanel.repaint();
            return;
        }
        if (plan.isUpToDate()) {
            JPanel empty = new JPanel();
            empty.setOpaque(false);
            empty.setLayout(new BoxLayout(empty, BoxLayout.Y_AXIS));
            empty.setBorder(BorderFactory.createEmptyBorder(56, 20, 40, 20));
            JLabel big = new JLabel("✓", JLabel.CENTER);
            big.setFont(new java.awt.Font(Theme.FONT_TITLE.getFamily(), java.awt.Font.BOLD, 34));
            big.setForeground(Theme.EMERALD);
            big.setAlignmentX(CENTER_ALIGNMENT);
            JLabel msg = new JLabel(i18n.upToDateHeadline(plan.toVersion(), plan.unchangedPaths().size()));
            msg.setFont(Theme.FONT_SECTION);
            msg.setForeground(Theme.TEXT_PRIMARY);
            msg.setBorder(BorderFactory.createEmptyBorder(0, 8, 0, 8));
            msg.setAlignmentX(CENTER_ALIGNMENT);
            JLabel sub = new JLabel(i18n.t(
                    "无需下载任何文件，直接回到启动器启动 Minecraft 1.21.4 即可！",
                    "Zero files needed — return to your launcher and launch Minecraft 1.21.4!"
            ));
            sub.setFont(Theme.FONT_BODY);
            sub.setForeground(Theme.TEXT_SECONDARY);
            sub.setAlignmentX(CENTER_ALIGNMENT);
            empty.add(big);
            empty.add(Box.createVerticalStrut(8));
            empty.add(msg);
            empty.add(Box.createVerticalStrut(6));
            empty.add(sub);
            changesListPanel.add(empty);
        } else {
            for (ReconcilePlanner.PlanItem item : plan.operations()) {
                DiffRow row = new DiffRow(item);
                diffRowsByPath.put(item.path(), row);
                changesListPanel.add(row);
            }
            changesListPanel.add(Box.createVerticalGlue());
        }
        changesListPanel.revalidate();
        changesListPanel.repaint();
    }

    private void renderErrorState(String msg) {
        shimmerTimer.stop();
        progressBar.setIndeterminate(false);
        versionPill.setStyle(i18n.t("连接失败", "Offline"), Theme.ROSE, Theme.ROSE_SOFT, Theme.ROSE_BORDER);
        progressLeftLabel.setText(i18n.t("错误：", "Error: ") + (msg != null ? msg : "unknown"));
        progressLeftLabel.setForeground(Theme.ROSE);
        progressRightLabel.setText(i18n.t("可尝试点右上角「网络源」切换镜像", "Try Mirror button above"));
        primaryBtn.setText(i18n.t("重试检查", "Retry"));
        primaryBtn.setEnabled(true);
        primaryBtn.setSuccessStyle(false);
        // Rebind retry cleanly if index not loaded
        if (currentIndex == null) {
            for (var al : primaryBtn.getActionListeners()) {
                primaryBtn.removeActionListener(al);
            }
            primaryBtn.addActionListener(e -> {
                progressLeftLabel.setForeground(Theme.TEXT_SECONDARY);
                for (var al : primaryBtn.getActionListeners()) {
                    primaryBtn.removeActionListener(al);
                }
                primaryBtn.addActionListener(ev -> startUpdateAsync());
                checkAsync();
            });
        }
    }

    private void refreshTexts() {
        setTitle(i18n.windowTitle());
        boolean customSource = !assetMirror.isEmpty()
                || (!githubMirror.isEmpty() && !ParallelDownloader.AUTO_MIRROR_TOKEN.equalsIgnoreCase(githubMirror));
        mirrorBtn.setText(customSource ? i18n.mirrorButton() + " ●" : i18n.mirrorButton());
        instanceTitleLabel.setText(i18n.instanceSectionTitle());
        browseBtn.setText(i18n.browse());
        recheckBtn.setText(i18n.recheck());
        runningLabel.setText(i18n.runningWarning());
        contentTabs.setLabels(i18n.tabChanges(), i18n.tabChangelog());
        shieldLabel.setText(i18n.safetyShield());
        openFolderBtn.setText(i18n.openFolder());
        updateLauncherBadge();
        if (currentPlan != null && currentIndex != null) {
            applyPlanToUi(currentPlan, currentIndex, finishedUpdate);
        } else {
            primaryBtn.setText(i18n.updateNow());
        }
    }

    /**
     * Single styled diff row inside the scrollable changes list.
     */
    private final class DiffRow extends JPanel {
        private final CustomComponents.PillBadge statusPill;

        DiffRow(ReconcilePlanner.PlanItem item) {
            setOpaque(true);
            setBackground(Theme.BG_CARD_INNER);
            setLayout(new BorderLayout(10, 0));
            setBorder(BorderFactory.createCompoundBorder(
                    BorderFactory.createMatteBorder(0, 0, 1, 0, new Color(0x19, 0x23, 0x34)),
                    BorderFactory.createEmptyBorder(8, 12, 8, 12)
            ));
            setMaximumSize(new Dimension(Integer.MAX_VALUE, 46));
            setPreferredSize(new Dimension(640, 46));

            JPanel left = new JPanel(new FlowLayout(FlowLayout.LEFT, 8, 2));
            left.setOpaque(false);

            String symbol = switch (item.action()) {
                case ADD -> "+";
                case UPDATE -> "↑";
                case REMOVE -> "−";
                case MERGE_OPTIONS -> "≈";
                case UNCHANGED -> "✓";
            };
            Color symColor = switch (item.action()) {
                case ADD -> Theme.EMERALD;
                case UPDATE -> Theme.ACCENT_SKY;
                case REMOVE -> Theme.ROSE;
                case MERGE_OPTIONS -> Theme.VIOLET;
                case UNCHANGED -> Theme.TEXT_MUTED;
            };
            JLabel symLbl = new JLabel(symbol);
            symLbl.setFont(new java.awt.Font(Theme.FONT_SECTION.getFamily(), java.awt.Font.BOLD, 14));
            symLbl.setForeground(symColor);
            symLbl.setPreferredSize(new Dimension(14, 20));
            left.add(symLbl);

            left.add(categoryBadge(item.category()));

            String fullPath = item.path();
            int slash = fullPath.lastIndexOf('/');
            String dirPart = slash > 0 ? fullPath.substring(0, slash + 1) : "";
            String filePart = slash > 0 ? fullPath.substring(slash + 1) : fullPath;

            JPanel pathPair = new JPanel(new FlowLayout(FlowLayout.LEFT, 0, 0));
            pathPair.setOpaque(false);
            if (!dirPart.isEmpty()) {
                JLabel dirLbl = new JLabel(dirPart);
                dirLbl.setFont(Theme.FONT_BODY);
                dirLbl.setForeground(Theme.TEXT_MUTED);
                pathPair.add(dirLbl);
            }
            JLabel fileLbl = new JLabel(filePart);
            fileLbl.setFont(Theme.FONT_BODY_BOLD);
            fileLbl.setForeground(Theme.TEXT_PRIMARY);
            fileLbl.setBorder(BorderFactory.createEmptyBorder(0, 0, 0, 12));
            pathPair.add(fileLbl);
            left.add(pathPair);

            JPanel right = new JPanel(new FlowLayout(FlowLayout.RIGHT, 8, 2));
            right.setOpaque(false);
            if (item.size() > 0) {
                JLabel sizeLbl = new JLabel(Theme.formatBytes(item.size()));
                sizeLbl.setFont(Theme.FONT_MONO);
                sizeLbl.setForeground(Theme.TEXT_SECONDARY);
                right.add(sizeLbl);
            }
            this.statusPill = new CustomComponents.PillBadge(
                    i18n.itemStatusLabel("QUEUED", 0.0),
                    Theme.TEXT_SECONDARY,
                    Theme.SLATE_SOFT,
                    Theme.SLATE_BORDER
            );
            right.add(statusPill);

            add(left, BorderLayout.CENTER);
            add(right, BorderLayout.EAST);
        }

        void setStatus(String status, double frac) {
            String label = i18n.itemStatusLabel(status, frac);
            switch (status) {
                case "DOWNLOADING" -> statusPill.setStyle(label, Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER);
                case "VERIFIED", "MERGED" -> statusPill.setStyle(label, Theme.EMERALD, Theme.EMERALD_SOFT, Theme.EMERALD_BORDER);
                case "REMOVED" -> statusPill.setStyle(label, Theme.ROSE, Theme.ROSE_SOFT, Theme.ROSE_BORDER);
                default -> statusPill.setStyle(label, Theme.TEXT_SECONDARY, Theme.SLATE_SOFT, Theme.SLATE_BORDER);
            }
        }

        private CustomComponents.PillBadge categoryBadge(String cat) {
            return switch (cat) {
                case "BGM" -> new CustomComponents.PillBadge("BGM", Theme.VIOLET, Theme.VIOLET_SOFT, Theme.VIOLET_BORDER);
                case "MOD" -> new CustomComponents.PillBadge("MOD", Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER);
                case "RP" -> new CustomComponents.PillBadge("RP", Theme.EMERALD, Theme.EMERALD_SOFT, Theme.EMERALD_BORDER);
                case "SHADER" -> new CustomComponents.PillBadge("SHD", Theme.AMBER, Theme.AMBER_SOFT, Theme.AMBER_BORDER);
                default -> new CustomComponents.PillBadge("CFG", Theme.TEXT_SECONDARY, Theme.SLATE_SOFT, Theme.SLATE_BORDER);
            };
        }
    }

    /**
     * Renders real HiDPI (2x) PNG captures of the Swing/Java2D window across key visual states
     * for automated visual inspection during QA.
     */
    public static void renderPreviewScreenshots(Path outDir) throws IOException {
        Files.createDirectories(outDir);
        ReleaseIndex sampleIndex = new ReleaseIndex(
                1,
                "2.6.0",
                "1.21.4",
                "0.20.1",
                "O-Machine Companion SMP 1.21.4",
                "https://github.com/EricSanchezok/o-machine-embodied/releases/tag/smp-v2.6.0",
                """
                # Companion SMP 1.21.4 — v2.6.0 更新亮点

                ## 1. 动态日常 BGM（Reactive Music 1.0.3）
                - 内置 61 首高质量奇幻/凯尔特/冒险/洞穴/雨夜/日出日落/Boss 战动态配乐；
                - 彻底告别原版按群系死循环 3 首歌和 15 分钟冷场静音；
                - 已预调为舒适的 12.5 秒切换与曲间呼吸节奏，且保护主音量不被压低（不影响 Emily 3D 语音）。

                ## 2. 一键跨版本更新器 + 游戏内更新提醒
                - 告别单跳差分包：从任意旧版本（v2.0 ~ v2.5）均可一键增量同步至最新；
                - 4 线程并行下载 + .part 断点续传 + SHA-512 强校验；
                - 严格保护你的 options.txt 个人设置、服务器列表、Xaero 地图、DH 远景缓存与语音 API Key。
                """,
                """
                # Companion SMP 1.21.4 — v2.6.0 Highlights

                ## 1. Dynamic Daily BGM (Reactive Music 1.0.3)
                - Bundles 61 dynamic fantasy, celtic, home, rain, cave, sunset/sunrise, and boss tracks.
                - Eliminates repetitive biome-locked loops and 15-minute silent gaps.
                - Pre-tuned SHORT (12.5s) transitions and Master Volume protection so Emily's 3D voice stays crystal clear.

                ## 2. One-Click Cross-Version Client Updater & In-Game Notifier
                - Jump straight from any older version (v2.0 - v2.5) to latest in one click.
                - 4-thread parallel Range-resumable downloads with strict SHA-512 verification.
                - Hardcoded user-data shield preserves options.txt preferences, servers.dat, Xaero maps, DH cache, and Voice API key.
                """,
                null,
                List.of(),
                List.of(),
                List.of(),
                List.of(),
                List.of()
        );

        Path mockInstance = Path.of("/Users/eric/Library/Application Support/PrismLauncher/instances/Companion-SMP-1.21.4/minecraft");
        List<ReconcilePlanner.PlanItem> ops = List.of(
                new ReconcilePlanner.PlanItem(ReconcilePlanner.ActionType.ADD, "mods/reactivemusic-1.0.3+1.21.4.jar", "BGM", "", "sha512", "x", 294701688L, "new_file"),
                new ReconcilePlanner.PlanItem(ReconcilePlanner.ActionType.ADD, "mods/om-pack-updater-1.0.0+1.21.4.jar", "MOD", "", "sha256", "x", 32768L, "new_file"),
                new ReconcilePlanner.PlanItem(ReconcilePlanner.ActionType.ADD, "config/ReactiveMusic.json5", "CFG", "", "sha256", "x", 215L, "default_config"),
                new ReconcilePlanner.PlanItem(ReconcilePlanner.ActionType.UPDATE, "config/om-pack-updater.json", "CFG", "", "sha256", "x", 180L, "version_sync"),
                new ReconcilePlanner.PlanItem(ReconcilePlanner.ActionType.REMOVE, "mods/modpack-update-checker-1.21.4-fabric-0.15.6.jar", "MOD", "", "", "", 0L, "retired_mod")
        );
        List<String> unchanged = new ArrayList<>();
        for (int i = 0; i < 80; i++) {
            unchanged.add("mods/ok-" + i + ".jar");
        }
        ReconcilePlanner.Plan updatePlan = new ReconcilePlanner.Plan(
                mockInstance, "2.6.0", "2.7.0", ops, unchanged, List.of(), unchanged, List.of(), 294734851L
        );
        ReconcilePlanner.Plan donePlan = new ReconcilePlanner.Plan(
                mockInstance, "2.7.0", "2.7.0", List.of(), unchanged, List.of(), unchanged, List.of(), 0L
        );

        // State 1: ZH Update Available preview
        UpdaterFrame f1 = new UpdaterFrame("", "auto", null, I18n.Lang.ZH);
        injectPreviewInstance(f1, mockInstance, "Prism Launcher", "Companion-SMP-1.21.4", "2.6.0");
        f1.currentIndex = sampleIndex;
        f1.currentPlan = updatePlan;
        f1.applyPlanToUi(updatePlan, sampleIndex, false);
        renderComponentToPng(f1.rootPanel, WINDOW_W, WINDOW_H, outDir.resolve("preview-1-zh-ready.png"));
        f1.dispose();

        // State 2: ZH Mid-Download Progress preview (multi-chunk accelerated!)
        UpdaterFrame f2 = new UpdaterFrame("", "https://gh-proxy.com/", null, I18n.Lang.ZH);
        injectPreviewInstance(f2, mockInstance, "Prism Launcher", "Companion-SMP-1.21.4", "2.6.0");
        f2.currentIndex = sampleIndex;
        f2.currentPlan = updatePlan;
        f2.applyPlanToUi(updatePlan, sampleIndex, false);
        f2.primaryBtn.setText(f2.i18n.updating());
        f2.primaryBtn.setEnabled(false);
        f2.progressBar.setProgress(0.64);
        f2.progressLeftLabel.setText("正在下载 reactivemusic-1.0.3+1.21.4.jar (6 线程分片)");
        f2.progressRightLabel.setText("188.9 MB / 281.1 MB · 28.4 MB/s · ETA 3s");
        f2.diffRowsByPath.get("mods/reactivemusic-1.0.3+1.21.4.jar").setStatus("DOWNLOADING", 0.64);
        f2.diffRowsByPath.get("mods/om-pack-updater-1.0.0+1.21.4.jar").setStatus("VERIFIED", 1.0);
        f2.diffRowsByPath.get("config/ReactiveMusic.json5").setStatus("VERIFIED", 1.0);
        f2.diffRowsByPath.get("config/om-pack-updater.json").setStatus("VERIFIED", 1.0);
        renderComponentToPng(f2.rootPanel, WINDOW_W, WINDOW_H, outDir.resolve("preview-2-zh-downloading.png"));
        f2.dispose();

        // State 3: ZH Completed preview with Open Launcher CTA
        UpdaterFrame f3 = new UpdaterFrame("", "auto", null, I18n.Lang.ZH);
        injectPreviewInstance(f3, mockInstance, "Prism Launcher", "Companion-SMP-1.21.4", "2.7.0");
        f3.currentIndex = sampleIndex;
        f3.currentPlan = donePlan;
        f3.finishedUpdate = true;
        f3.applyPlanToUi(donePlan, sampleIndex, true);
        f3.openLauncherBtn.setText(f3.i18n.openLauncher("Prism Launcher"));
        f3.openLauncherBtn.setVisible(true);
        renderComponentToPng(f3.rootPanel, WINDOW_W, WINDOW_H, outDir.resolve("preview-3-zh-complete.png"));
        f3.dispose();

        // State 4: EN Changelog tab + running-game warning preview
        UpdaterFrame f4 = new UpdaterFrame("", "auto", null, I18n.Lang.EN);
        injectPreviewInstance(f4, mockInstance, "Prism Launcher", "Companion-SMP-1.21.4", "2.6.0");
        f4.currentIndex = sampleIndex;
        f4.currentPlan = updatePlan;
        f4.gameRunning = true;
        f4.runningBanner.setVisible(true);
        f4.applyPlanToUi(updatePlan, sampleIndex, false);
        f4.contentTabs.setSelectedIndex(1);
        f4.contentCards.show(f4.contentCardHolder, "changelog");
        renderComponentToPng(f4.rootPanel, WINDOW_W, WINDOW_H, outDir.resolve("preview-4-en-changelog.png"));
        f4.dispose();

        // State 5: ZH Seamless In-Game Handoff Waiting for Minecraft PID preview
        UpdaterFrame f5 = new UpdaterFrame("", "auto", "", 6, null, 48291L, true, I18n.Lang.ZH);
        injectPreviewInstance(f5, mockInstance, "Prism Launcher", "Companion-SMP-1.21.4", "2.6.0");
        f5.versionPill.setStyle("交接中...", Theme.ACCENT_SKY, Theme.SKY_SOFT, Theme.SKY_BORDER);
        f5.progressLeftLabel.setText(f5.i18n.waitingForMinecraft());
        f5.progressRightLabel.setText("PID 48291");
        f5.progressBar.setIndeterminate(true);
        f5.primaryBtn.setEnabled(false);
        f5.renderWaitingState();
        renderComponentToPng(f5.rootPanel, WINDOW_W, WINDOW_H, outDir.resolve("preview-5-zh-handoff-waiting.png"));
        f5.dispose();
    }

    private static void injectPreviewInstance(UpdaterFrame f, Path path, String launcher, String name, String ver) {
        f.instanceModel.removeAllElements();
        f.instanceModel.addElement(new InstanceChoice(new InstanceLocator.Candidate(path, launcher, name, ver, 200)));
        f.instanceCombo.setSelectedIndex(0);
        f.updateLauncherBadge();
        f.openFolderBtn.setEnabled(true);
    }

    private static void renderComponentToPng(JPanel panel, int width, int height, Path target) throws IOException {
        panel.setSize(width, height);
        layoutRecursively(panel);
        int scale = 2;
        BufferedImage img = new BufferedImage(width * scale, height * scale, BufferedImage.TYPE_INT_ARGB);
        Graphics2D g2 = img.createGraphics();
        Theme.enableQualityHints(g2);
        g2.scale(scale, scale);
        panel.printAll(g2);
        g2.dispose();
        ImageIO.write(img, "png", target.toFile());
    }

    private static void layoutRecursively(java.awt.Container c) {
        c.doLayout();
        for (java.awt.Component child : c.getComponents()) {
            if (child instanceof java.awt.Container sub) {
                layoutRecursively(sub);
            }
        }
    }
}
