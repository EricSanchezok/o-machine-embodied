package dev.omachine.updater.ui;

import java.awt.Color;
import java.awt.Font;
import java.awt.Graphics2D;
import java.awt.GraphicsEnvironment;
import java.awt.RenderingHints;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Curated dark-obsidian visual theme and HiDPI typography system for O-Machine Companion Updater.
 */
public final class Theme {
    // Surfaces
    public static final Color BG_CANVAS = new Color(0x0B, 0x0F, 0x17);
    public static final Color BG_TOP_GLOW = new Color(0x13, 0x20, 0x36);
    public static final Color BG_CARD = new Color(0x12, 0x18, 0x24);
    public static final Color BG_CARD_INNER = new Color(0x0E, 0x14, 0x1F);
    public static final Color BG_ROW_HOVER = new Color(0x18, 0x22, 0x34);
    public static final Color BG_INPUT = new Color(0x16, 0x1F, 0x30);
    public static final Color BG_INPUT_HOVER = new Color(0x1E, 0x2A, 0x40);

    // Borders & Rim Highlights
    public static final Color BORDER_SUBTLE = new Color(0x1E, 0x29, 0x3B);
    public static final Color BORDER_STRONG = new Color(0x2D, 0x3E, 0x57);
    public static final Color RIM_HIGHLIGHT = new Color(0x33, 0x47, 0x66, 95);

    // Typography
    public static final Color TEXT_PRIMARY = new Color(0xF8, 0xFA, 0xFC);
    public static final Color TEXT_SECONDARY = new Color(0x94, 0xA3, 0xB8);
    public static final Color TEXT_MUTED = new Color(0x64, 0x74, 0x8B);

    // Luminous Accents
    public static final Color ACCENT_TEAL = new Color(0x2D, 0xD4, 0xBF);
    public static final Color ACCENT_SKY = new Color(0x38, 0xBD, 0xF8);
    public static final Color ACCENT_INDIGO = new Color(0x81, 0x8C, 0xF8);

    // Button Gradients
    public static final Color BTN_GRAD_START = new Color(0x0D, 0x94, 0x88);
    public static final Color BTN_GRAD_MID = new Color(0x02, 0x84, 0xC7);
    public static final Color BTN_GRAD_END = new Color(0x4F, 0x46, 0xE5);
    public static final Color BTN_OK_START = new Color(0x05, 0x96, 0x69);
    public static final Color BTN_OK_END = new Color(0x10, 0xB9, 0x81);

    // Semantic Accents
    public static final Color EMERALD = new Color(0x10, 0xB9, 0x81);
    public static final Color EMERALD_SOFT = new Color(0x10, 0xB9, 0x81, 32);
    public static final Color EMERALD_BORDER = new Color(0x10, 0xB9, 0x81, 95);

    public static final Color SKY_SOFT = new Color(0x38, 0xBD, 0xF8, 32);
    public static final Color SKY_BORDER = new Color(0x38, 0xBD, 0xF8, 95);

    public static final Color VIOLET = new Color(0xA7, 0x8B, 0xFA);
    public static final Color VIOLET_SOFT = new Color(0xA7, 0x8B, 0xFA, 36);
    public static final Color VIOLET_BORDER = new Color(0xA7, 0x8B, 0xFA, 100);

    public static final Color ROSE = new Color(0xFB, 0x71, 0x85);
    public static final Color ROSE_SOFT = new Color(0xFB, 0x71, 0x85, 32);
    public static final Color ROSE_BORDER = new Color(0xFB, 0x71, 0x85, 95);

    public static final Color AMBER = new Color(0xF5, 0x9E, 0x0B);
    public static final Color AMBER_SOFT = new Color(0xF5, 0x9E, 0x0B, 30);
    public static final Color AMBER_BORDER = new Color(0xF5, 0x9E, 0x0B, 110);

    public static final Color SLATE_SOFT = new Color(0x64, 0x74, 0x8B, 34);
    public static final Color SLATE_BORDER = new Color(0x64, 0x74, 0x8B, 90);

    private static final String UI_FONT_FAMILY = resolveUiFontFamily();
    private static final String MONO_FONT_FAMILY = resolveMonoFontFamily();

    public static final Font FONT_TITLE = new Font(UI_FONT_FAMILY, Font.BOLD, 18);
    public static final Font FONT_SUBTITLE = new Font(UI_FONT_FAMILY, Font.PLAIN, 12);
    public static final Font FONT_SECTION = new Font(UI_FONT_FAMILY, Font.BOLD, 13);
    public static final Font FONT_BODY = new Font(UI_FONT_FAMILY, Font.PLAIN, 12);
    public static final Font FONT_BODY_BOLD = new Font(UI_FONT_FAMILY, Font.BOLD, 12);
    public static final Font FONT_SMALL = new Font(UI_FONT_FAMILY, Font.PLAIN, 11);
    public static final Font FONT_BADGE = new Font(UI_FONT_FAMILY, Font.BOLD, 11);
    public static final Font FONT_BUTTON = new Font(UI_FONT_FAMILY, Font.BOLD, 13);
    public static final Font FONT_MONO = new Font(MONO_FONT_FAMILY, Font.PLAIN, 11);

    private Theme() {}

    public static void enableQualityHints(Graphics2D g2) {
        g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
        g2.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
        g2.setRenderingHint(RenderingHints.KEY_RENDERING, RenderingHints.VALUE_RENDER_QUALITY);
        g2.setRenderingHint(RenderingHints.KEY_STROKE_CONTROL, RenderingHints.VALUE_STROKE_PURE);
        g2.setRenderingHint(RenderingHints.KEY_FRACTIONALMETRICS, RenderingHints.VALUE_FRACTIONALMETRICS_OFF);
    }

    public static String formatBytes(long bytes) {
        if (bytes < 0) {
            return "0 B";
        }
        if (bytes < 1024) {
            return bytes + " B";
        }
        double kb = bytes / 1024.0;
        if (kb < 1024) {
            return String.format(Locale.ROOT, "%.1f KB", kb);
        }
        double mb = kb / 1024.0;
        if (mb < 1024) {
            return String.format(Locale.ROOT, "%.1f MB", mb);
        }
        return String.format(Locale.ROOT, "%.2f GB", mb / 1024.0);
    }

    private static String resolveUiFontFamily() {
        try {
            Set<String> available = new HashSet<>(Arrays.asList(
                    GraphicsEnvironment.getLocalGraphicsEnvironment().getAvailableFontFamilyNames()
            ));
            for (String candidate : new String[]{
                    "PingFang SC",
                    "Microsoft YaHei UI",
                    "Microsoft YaHei",
                    "Hiragino Sans GB",
                    "Noto Sans CJK SC",
                    "SF Pro Display",
                    "Segoe UI",
                    "Inter"
            }) {
                if (available.contains(candidate)) {
                    return candidate;
                }
            }
        } catch (Throwable ignored) {
            // Headless fallback
        }
        return Font.SANS_SERIF;
    }

    private static String resolveMonoFontFamily() {
        try {
            Set<String> available = new HashSet<>(Arrays.asList(
                    GraphicsEnvironment.getLocalGraphicsEnvironment().getAvailableFontFamilyNames()
            ));
            for (String candidate : new String[]{"SF Mono", "JetBrains Mono", "Cascadia Mono", "Consolas", "Menlo"}) {
                if (available.contains(candidate)) {
                    return candidate;
                }
            }
        } catch (Throwable ignored) {
            // Headless fallback
        }
        return Font.MONOSPACED;
    }
}
