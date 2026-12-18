package dev.omachine.gourmet;

import net.kyori.adventure.inventory.Book;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.event.ClickEvent;
import net.kyori.adventure.text.event.HoverEvent;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextDecoration;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Builds the interactive multi-page `/food` Gourmet Journal written book and its
 * plain-text `/food text` counterpart (for AI companions and CLI/console inspection).
 */
public final class GourmetBookBuilder {

    private static final int ENTRIES_PER_PAGE = 9;

    private GourmetBookBuilder() {}

    public static Book buildBook(
        String playerName,
        GourmetProgress progress,
        boolean rewardsEnabled,
        int foodsPerHeart,
        int maxBonusHearts,
        int breweryRecipeCount,
        int kitchenRecipeCount
    ) {
        List<Component> pages = new ArrayList<>();
        int total = progress.totalUnique();
        int bonusHearts = GourmetProgress.calculateBonusHearts(total, rewardsEnabled, foodsPerHeart, maxBonusHearts);
        int toNext = GourmetProgress.foodsUntilNextHeart(total, rewardsEnabled, foodsPerHeart, maxBonusHearts);

        // Page 1: Cover, tasting milestone summary, and clickable quick actions
        Component page1 = Component.empty()
            .append(Component.text("★ 星野美食手账 ★\n", NamedTextColor.DARK_RED, TextDecoration.BOLD))
            .append(Component.text("食客：", NamedTextColor.DARK_GRAY))
            .append(Component.text(playerName + "\n", NamedTextColor.BLACK, TextDecoration.BOLD))
            .append(Component.text("──────────────\n", NamedTextColor.GRAY))
            .append(Component.text("已品尝独特美味：", NamedTextColor.DARK_GRAY))
            .append(Component.text(total + " 种\n", NamedTextColor.DARK_GREEN, TextDecoration.BOLD))
            .append(buildRewardLine(rewardsEnabled, bonusHearts, maxBonusHearts, toNext))
            .append(Component.text("\n快速入口（点击执行）：\n", NamedTextColor.DARK_GRAY))
            .append(clickableCommand(
                "▶ [打开酒馆酒谱书 (" + breweryRecipeCount + ")]\n",
                "/brewbook",
                "点击打开酿酒/咖啡/茶饮完整图鉴 GUI"
            ))
            .append(clickableCommand(
                "▶ [领取实体《酒馆酒谱》]\n",
                "/brewbook give",
                "点击获得手持右键打开的实体酒谱书"
            ))
            .append(clickableCommand(
                "▶ [中式厨具食谱 (" + kitchenRecipeCount + ")]\n",
                "/kitchenbook",
                "点击查看砧板/炒锅/石磨/蒸笼全部配方"
            ))
            .append(clickableCommand(
                "▶ [输出纯文本总览]\n",
                "/food text",
                "在聊天栏打印美食手账进度与菜系指南"
            ));
        pages.add(page1);

        // Page 2: Pillars 1 & 2 (BreweryX Tavern + Josh's More Foods Kitchen)
        Component page2 = Component.empty()
            .append(Component.text("一、酒馆与咖啡茶饮\n", NamedTextColor.DARK_BLUE, TextDecoration.BOLD))
            .append(Component.text(
                "共 " + breweryRecipeCount + " 款饮品：含浓缩咖啡、桂花酿、青梅酒、珍珠奶茶、黄油啤酒、星尘汽水等。\n"
                    + "• 点 /brewbook 或 书+纸 合成实体酒谱\n"
                    + "• 工艺：火上满水坩埚熬煮 → 酿造台荧石粉蒸馏 → 木桶陈酿。\n\n",
                NamedTextColor.BLACK
            ))
            .append(Component.text("二、像素厨房与花茶\n", NamedTextColor.DARK_GREEN, TextDecoration.BOLD))
            .append(Component.text(
                "Josh's More Foods 70+ 独立贴图菜肴与 13 种花果茶。\n"
                    + "• 合成：面包 + 书与笔 = 52页《食谱书》\n"
                    + "• 含炒饭、汉堡、派、寿司、冰淇淋、樱花茶等。",
                NamedTextColor.BLACK
            ));
        pages.add(page2);

        // Page 3: Pillars 3 & 4 (Silly Eatables + EmakiCooking)
        Component page3 = Component.empty()
            .append(Component.text("三、整活创意零嘴\n", NamedTextColor.DARK_PURPLE, TextDecoration.BOLD))
            .append(Component.text(
                "Silly Eatables 16 种趣味道具食物，打开工作台绿色配方书直查！\n"
                    + "• 棉花糖(蛛网+糖)、爆炸曲奇、泥土蛋糕、糖衣基岩、糖玻璃等。\n\n",
                NamedTextColor.BLACK
            ))
            .append(Component.text("四、中式物理厨具\n", NamedTextColor.GOLD, TextDecoration.BOLD))
            .append(Component.text(
                "EmakiCooking 实体互动烹饪（点 /kitchenbook 查全谱）：\n"
                    + "• 砧板：橡木原木+铁斧切制\n"
                    + "• 炒锅：火上铁块+铁铲翻炒\n"
                    + "• 石磨：砂轮直接右键研磨\n"
                    + "• 蒸笼：炉上木桶加水蒸制",
                NamedTextColor.BLACK
            ));
        pages.add(page3);

        // Pages 4+: Categorized tasted checklist
        if (total == 0) {
            pages.add(
                Component.empty()
                    .append(Component.text("品尝记录\n", NamedTextColor.DARK_RED, TextDecoration.BOLD))
                    .append(Component.text("──────────────\n", NamedTextColor.GRAY))
                    .append(Component.text(
                        "你还没有打卡任何美味！\n\n吃下任意原版食物、像素料理、整活零嘴，或饮用一杯酒馆酿造饮品，都会自动记入此处。",
                        NamedTextColor.DARK_GRAY
                    ))
            );
        } else {
            Map<String, List<GourmetProgress.TastedEntry>> grouped = groupByCategory(progress);
            List<Component> lines = new ArrayList<>();
            for (Map.Entry<String, List<GourmetProgress.TastedEntry>> group : grouped.entrySet()) {
                lines.add(Component.text("■ " + group.getKey() + " (" + group.getValue().size() + ")\n",
                    NamedTextColor.DARK_BLUE, TextDecoration.BOLD));
                for (GourmetProgress.TastedEntry entry : group.getValue()) {
                    lines.add(Component.text("  ✓ " + entry.displayName() + "\n", NamedTextColor.BLACK));
                }
            }

            for (int i = 0; i < lines.size(); i += ENTRIES_PER_PAGE) {
                Component page = Component.text("品尝记录\n", NamedTextColor.DARK_RED, TextDecoration.BOLD);
                int end = Math.min(lines.size(), i + ENTRIES_PER_PAGE);
                for (int j = i; j < end; j++) {
                    page = page.append(lines.get(j));
                }
                pages.add(page);
            }
        }

        return Book.book(
            Component.text("星野美食手账"),
            Component.text("O-Machine SMP"),
            pages
        );
    }

    public static List<String> buildPlainTextSummary(
        String playerName,
        GourmetProgress progress,
        boolean rewardsEnabled,
        int foodsPerHeart,
        int maxBonusHearts,
        int breweryRecipeCount,
        int kitchenRecipeCount
    ) {
        int total = progress.totalUnique();
        int bonusHearts = GourmetProgress.calculateBonusHearts(total, rewardsEnabled, foodsPerHeart, maxBonusHearts);
        int toNext = GourmetProgress.foodsUntilNextHeart(total, rewardsEnabled, foodsPerHeart, maxBonusHearts);

        List<String> out = new ArrayList<>();
        out.add("=== 星野美食手账 (" + playerName + ") ===");
        if (rewardsEnabled && maxBonusHearts > 0) {
            String nextInfo = toNext > 0
                ? ("再尝 " + toNext + " 种可再 +1 ❤")
                : "已满级体魄加成！";
            out.add("已品尝独特美味: " + total + " 种 | 体魄加成: +" + bonusHearts + "/" + maxBonusHearts + " ❤，" + nextInfo);
        } else {
            out.add("已品尝独特美味: " + total + " 种");
        }
        out.add("1) 酒馆酿酒(" + breweryRecipeCount + "): /brewbook (或 /brecipes) 图形酒谱 | /brewbook text [关键词] 文本查谱 | 书+纸 合成实体酒谱");
        out.add("2) 像素厨房(70+): 面包+书与笔 合成52页《食谱书》 (炒饭/派/冰淇淋/13种花茶)");
        out.add("3) 整活零嘴(16): 原版绿色配方书直查 (棉花糖/爆炸曲奇/糖衣基岩/糖玻璃)");
        out.add("4) 物理厨具(" + kitchenRecipeCount + "): /kitchenbook (或 /kitchenbook text) 查看砧板/炒锅/石磨/蒸笼配方");

        if (total > 0) {
            Map<String, List<GourmetProgress.TastedEntry>> grouped = groupByCategory(progress);
            for (Map.Entry<String, List<GourmetProgress.TastedEntry>> group : grouped.entrySet()) {
                List<String> names = new ArrayList<>();
                for (GourmetProgress.TastedEntry e : group.getValue()) {
                    names.add(e.displayName());
                }
                String preview = names.size() <= 12
                    ? String.join(", ", names)
                    : String.join(", ", names.subList(0, 12)) + " 等 " + names.size() + " 种";
                out.add("  [" + group.getKey() + " " + names.size() + "]: " + preview);
            }
        }
        return out;
    }

    private static Component buildRewardLine(
        boolean rewardsEnabled,
        int bonusHearts,
        int maxBonusHearts,
        int toNext
    ) {
        if (!rewardsEnabled || maxBonusHearts <= 0) {
            return Component.text("美食打卡模式：纯图鉴记录\n", NamedTextColor.DARK_GRAY);
        }
        Component base = Component.text("永久体魄加成：", NamedTextColor.DARK_GRAY)
            .append(Component.text("+" + bonusHearts + "/" + maxBonusHearts + " ❤\n", NamedTextColor.DARK_RED, TextDecoration.BOLD));
        if (toNext > 0) {
            return base.append(Component.text("再尝 " + toNext + " 种新美味可 +1 ❤\n", NamedTextColor.DARK_AQUA));
        }
        return base.append(Component.text("已达成顶级美食家称号！\n", NamedTextColor.GOLD, TextDecoration.BOLD));
    }

    private static Component clickableCommand(String label, String command, String hoverText) {
        return Component.text(label, NamedTextColor.DARK_BLUE, TextDecoration.UNDERLINED)
            .clickEvent(ClickEvent.runCommand(command))
            .hoverEvent(HoverEvent.showText(Component.text(hoverText, NamedTextColor.YELLOW)));
    }

    private static Map<String, List<GourmetProgress.TastedEntry>> groupByCategory(GourmetProgress progress) {
        Map<String, List<GourmetProgress.TastedEntry>> grouped = new LinkedHashMap<>();
        for (GourmetProgress.TastedEntry entry : progress.entries().values()) {
            grouped.computeIfAbsent(entry.category(), k -> new ArrayList<>()).add(entry);
        }
        return grouped;
    }
}
