package dev.omachine.updater.ui;

import java.util.Locale;

/**
 * Bilingual Simplified Chinese / English localization for the desktop updater UI.
 */
public final class I18n {
    public enum Lang {
        ZH,
        EN
    }

    private Lang lang;

    public I18n() {
        Locale def = Locale.getDefault();
        this.lang = "zh".equalsIgnoreCase(def.getLanguage()) ? Lang.ZH : Lang.EN;
    }

    public I18n(Lang initial) {
        this.lang = initial;
    }

    public Lang lang() {
        return lang;
    }

    public void setLang(Lang lang) {
        this.lang = lang;
    }

    public boolean isZh() {
        return lang == Lang.ZH;
    }

    public String t(String zh, String en) {
        return lang == Lang.ZH ? zh : en;
    }

    public String windowTitle() {
        return t("O-Machine Companion SMP 一键更新器", "O-Machine Companion SMP Updater");
    }

    public String mirrorButton() {
        return t("网络源", "Mirror");
    }

    public String instanceSectionTitle() {
        return t("游戏实例目录", "Minecraft Instance");
    }

    public String browse() {
        return t("浏览目录", "Browse");
    }

    public String recheck() {
        return t("重新检测", "Recheck");
    }

    public String openFolder() {
        return t("打开实例目录", "Open Folder");
    }

    public String openLauncher(String launcherName) {
        return t("打开 " + launcherName, "Open " + launcherName);
    }

    public String waitingForMinecraft() {
        return t("正在等待 Minecraft 安全退出以释放文件锁...", "Waiting for Minecraft to exit and release file locks...");
    }

    public String waitingSubtitle() {
        return t("游戏退出后将自动开始多线程分片更新，无需额外操作", "Multi-chunk update will begin automatically as soon as Minecraft exits");
    }

    public String updateNow() {
        return t("立即一键更新", "Update Now");
    }

    public String updating() {
        return t("正在更新中...", "Updating...");
    }

    public String upToDateButton() {
        return t("已是最新版本 ✓", "Up to Date ✓");
    }

    public String doneButton() {
        return t("更新完成，去启动游戏吧 ✓", "Updated — Ready to Play ✓");
    }

    public String tabChanges() {
        return t("变更清单", "Changes");
    }

    public String tabChangelog() {
        return t("更新日志", "Changelog");
    }

    public String safetyShield() {
        return t(
                "用户数据安全锁：绝不覆盖按键/画质设置、服务器列表、Xaero 地图、DH 远景缓存、语音 API Key 及自装 Mod",
                "User Data Protected: Never overwrites options.txt preferences, servers.dat, Xaero maps, DH cache, Voice API key, or personal mods"
        );
    }

    public String runningWarning() {
        return t(
                "检测到 Minecraft 正在运行，请先关闭游戏窗口后再点击更新",
                "Minecraft is running on this instance — please close it before updating"
        );
    }

    public String checkingRemote() {
        return t("正在连接云端清单并校验本地文件...", "Checking latest release manifest and verifying local files...");
    }

    public String noInstanceSelected() {
        return t("未自动检测到 1.21.4 实例，请点击右上角「浏览目录」选择游戏文件夹", "No 1.21.4 instance detected automatically — click Browse to select your game folder");
    }

    public String upToDateHeadline(String version, int verifiedCount) {
        return t(
                "当前客户端已是最新版本 v" + version + "（已校验 " + verifiedCount + " 个托管文件完整无误）",
                "Client is already up to date on v" + version + " (" + verifiedCount + " managed files verified intact)"
        );
    }

    public String readyStatus(int downloadCount, int removeCount, long bytes) {
        if (downloadCount == 0 && removeCount == 0) {
            return t("一切就绪，仅需同步少量配置", "Ready to apply lightweight config sync");
        }
        return t(
                "待下载 " + downloadCount + " 项（" + Theme.formatBytes(bytes) + "）"
                        + (removeCount > 0 ? "，清理 " + removeCount + " 个旧版本文件" : "")
                        + " · 多线程分片 + SHA-512 校验",
                downloadCount + " file(s) to download (" + Theme.formatBytes(bytes) + ")"
                        + (removeCount > 0 ? ", " + removeCount + " superseded file(s) to remove" : "")
                        + " · Multi-chunk + SHA-512 verified"
        );
    }

    public String mirrorDialogTitle() {
        return t("网络源与国内加速设置", "Download Sources & Acceleration");
    }

    public String mirrorDialogHelp() {
        return t(
                "默认自动故障转移（GitHub Raw → gh-proxy → jsDelivr）并对大文件启用 HTTP/1.1 4–6 线程分片加速；可选填国内 OSS/COS/R2 加速基址：",
                "Auto mode fails over across GitHub Raw → gh-proxy → jsDelivr with HTTP/1.1 multi-chunk downloading for large assets. Optionally set a custom proxy or OSS/CDN mirror:"
        );
    }

    public String launcherDisplay(String raw) {
        if ("Current Folder".equals(raw)) {
            return t("当前目录", "Current Folder");
        }
        return raw;
    }

    public String itemStatusLabel(String status, double frac) {
        return switch (status) {
            case "QUEUED" -> t("待处理", "Pending");
            case "DOWNLOADING" -> String.format(Locale.ROOT, "%d%%", Math.max(1, Math.min(99, (int) Math.round(frac * 100))));
            case "VERIFIED" -> t("校验通过 ✓", "Verified ✓");
            case "REMOVED" -> t("已清理 ✓", "Removed ✓");
            case "MERGED" -> t("已增量合并 ✓", "Merged ✓");
            default -> status;
        };
    }
}
