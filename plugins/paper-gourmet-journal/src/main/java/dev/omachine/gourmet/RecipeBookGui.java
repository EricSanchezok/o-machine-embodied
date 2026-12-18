package dev.omachine.gourmet;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextDecoration;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.NamespacedKey;
import org.bukkit.entity.Player;
import org.bukkit.inventory.Inventory;
import org.bukkit.inventory.InventoryHolder;
import org.bukkit.inventory.ItemFlag;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.meta.ItemMeta;
import org.bukkit.inventory.meta.PotionMeta;
import org.bukkit.persistence.PersistentDataType;

import java.util.ArrayList;
import java.util.List;

/**
 * Pure Paper 1.21.4 interactive 54-slot chest GUIs for:
 * <ul>
 *   <li>{@code /brewbook} — All enabled BreweryX recipes with potion color icons, Chinese brewing steps,
 *       category tabs, pagination, and live per-player tasting badges.</li>
 *   <li>{@code /kitchenbook} — All EmakiCooking station recipes (Chopping Board / Wok / Grinder / Steamer).</li>
 * </ul>
 */
public final class RecipeBookGui {

    public static final int PAGE_SIZE = 45;

    public enum ViewMode {
        BREWERY,
        KITCHEN
    }

    public static final class Holder implements InventoryHolder {
        private final ViewMode mode;
        private final BreweryRecipeCatalog.Category category;
        private final int page;
        private Inventory inventory;

        public Holder(ViewMode mode, BreweryRecipeCatalog.Category category, int page) {
            this.mode = mode;
            this.category = category;
            this.page = Math.max(0, page);
        }

        public ViewMode mode() {
            return mode;
        }

        public BreweryRecipeCatalog.Category category() {
            return category;
        }

        public int page() {
            return page;
        }

        void attach(Inventory inventory) {
            this.inventory = inventory;
        }

        @Override
        public Inventory getInventory() {
            return inventory;
        }
    }

    private RecipeBookGui() {}

    public static void openBreweryBook(
        Player player,
        BreweryRecipeCatalog catalog,
        GourmetProgress progress,
        BreweryRecipeCatalog.Category category,
        int requestedPage
    ) {
        BreweryRecipeCatalog.Category cat = category == null ? BreweryRecipeCatalog.Category.ALL : category;
        List<BreweryRecipeCatalog.BreweryRecipe> list = catalog.byCategory(cat);
        int totalPages = Math.max(1, (list.size() + PAGE_SIZE - 1) / PAGE_SIZE);
        int page = Math.max(0, Math.min(requestedPage, totalPages - 1));

        Holder holder = new Holder(ViewMode.BREWERY, cat, page);
        Component title = Component.text(
            "星野酒馆酒谱 · " + cat.label() + " (" + (page + 1) + "/" + totalPages + ")",
            NamedTextColor.DARK_AQUA
        );
        Inventory inv = Bukkit.createInventory(holder, 54, title);
        holder.attach(inv);

        int start = page * PAGE_SIZE;
        int end = Math.min(list.size(), start + PAGE_SIZE);
        for (int i = start; i < end; i++) {
            BreweryRecipeCatalog.BreweryRecipe recipe = list.get(i);
            boolean tasted = progress != null && progress.entries().containsKey(recipe.canonicalFoodId());
            inv.setItem(i - start, buildBreweryIcon(recipe, tasted));
        }

        // Bottom control bar (slots 45-53)
        ItemStack filler = simpleIcon(Material.GRAY_STAINED_GLASS_PANE, " ", NamedTextColor.GRAY, List.of());
        for (int slot = 45; slot < 54; slot++) {
            inv.setItem(slot, filler);
        }

        if (page > 0) {
            inv.setItem(45, simpleIcon(
                Material.ARROW,
                "⬅ 上一页 (" + page + "/" + totalPages + ")",
                NamedTextColor.YELLOW,
                List.of(Component.text("点击翻到上一页", NamedTextColor.GRAY))
            ));
        }

        inv.setItem(46, categoryTabIcon(
            Material.BOOK, BreweryRecipeCatalog.Category.ALL, cat, catalog.all().size()
        ));
        inv.setItem(47, categoryTabIcon(
            Material.COCOA_BEANS, BreweryRecipeCatalog.Category.PRACTICAL, cat,
            catalog.byCategory(BreweryRecipeCatalog.Category.PRACTICAL).size()
        ));
        inv.setItem(48, categoryTabIcon(
            Material.CHERRY_SAPLING, BreweryRecipeCatalog.Category.WORLD, cat,
            catalog.byCategory(BreweryRecipeCatalog.Category.WORLD).size()
        ));
        inv.setItem(49, categoryTabIcon(
            Material.FIREWORK_STAR, BreweryRecipeCatalog.Category.PARTY, cat,
            catalog.byCategory(BreweryRecipeCatalog.Category.PARTY).size()
        ));
        inv.setItem(50, categoryTabIcon(
            Material.WHEAT, BreweryRecipeCatalog.Category.CLASSIC, cat,
            catalog.byCategory(BreweryRecipeCatalog.Category.CLASSIC).size()
        ));

        inv.setItem(51, simpleIcon(
            Material.CAMPFIRE,
            "🍳 切换：中式厨具食谱",
            NamedTextColor.GOLD,
            List.of(Component.text("查看砧板 / 炒锅 / 石磨 / 蒸笼配方", NamedTextColor.GRAY))
        ));
        inv.setItem(52, simpleIcon(
            Material.WRITABLE_BOOK,
            "📖 返回星野美食手账",
            NamedTextColor.AQUA,
            List.of(Component.text("查看品尝收集进度与体魄加成", NamedTextColor.GRAY))
        ));

        if (page + 1 < totalPages) {
            inv.setItem(53, simpleIcon(
                Material.ARROW,
                "➡ 下一页 (" + (page + 2) + "/" + totalPages + ")",
                NamedTextColor.YELLOW,
                List.of(Component.text("点击翻到下一页", NamedTextColor.GRAY))
            ));
        }

        player.openInventory(inv);
    }

    public static void openKitchenBook(Player player, KitchenRecipeCatalog catalog) {
        List<KitchenRecipeCatalog.KitchenRecipe> list = catalog.all();
        Holder holder = new Holder(ViewMode.KITCHEN, BreweryRecipeCatalog.Category.ALL, 0);
        Component title = Component.text(
            "中式物理厨具食谱 (" + list.size() + " 道)",
            NamedTextColor.GOLD
        );
        Inventory inv = Bukkit.createInventory(holder, 54, title);
        holder.attach(inv);

        int limit = Math.min(PAGE_SIZE, list.size());
        for (int i = 0; i < limit; i++) {
            inv.setItem(i, buildKitchenIcon(list.get(i)));
        }

        ItemStack filler = simpleIcon(Material.GRAY_STAINED_GLASS_PANE, " ", NamedTextColor.GRAY, List.of());
        for (int slot = 45; slot < 54; slot++) {
            inv.setItem(slot, filler);
        }

        inv.setItem(46, simpleIcon(
            Material.OAK_LOG,
            "砧板搭法",
            NamedTextColor.YELLOW,
            List.of(Component.text("橡木原木 + 铁斧右键放上食材切制", NamedTextColor.GRAY))
        ));
        inv.setItem(47, simpleIcon(
            Material.IRON_BLOCK,
            "大炒锅搭法",
            NamedTextColor.YELLOW,
            List.of(Component.text("篝火/火焰上方放铁块，铁铲翻炒、空碗出锅", NamedTextColor.GRAY))
        ));
        inv.setItem(48, simpleIcon(
            Material.GRINDSTONE,
            "石磨搭法",
            NamedTextColor.YELLOW,
            List.of(Component.text("手持原料右键原版砂轮即可研磨", NamedTextColor.GRAY))
        ));
        inv.setItem(49, simpleIcon(
            Material.BARREL,
            "蒸笼搭法",
            NamedTextColor.YELLOW,
            List.of(Component.text("熔炉/烟熏炉上方放木桶，加水并点燃炉火", NamedTextColor.GRAY))
        ));

        inv.setItem(51, simpleIcon(
            Material.BREWING_STAND,
            "🍺 切换：星野酒馆酒谱",
            NamedTextColor.LIGHT_PURPLE,
            List.of(Component.text("查看 47 种酿酒 / 咖啡 / 茶饮 / 特调", NamedTextColor.GRAY))
        ));
        inv.setItem(52, simpleIcon(
            Material.WRITABLE_BOOK,
            "📖 返回星野美食手账",
            NamedTextColor.AQUA,
            List.of(Component.text("查看品尝收集进度与体魄加成", NamedTextColor.GRAY))
        ));

        player.openInventory(inv);
    }

    public static ItemStack createPhysicalBrewBook(NamespacedKey bookTypeKey) {
        ItemStack book = new ItemStack(Material.BOOK);
        ItemMeta meta = book.getItemMeta();
        if (meta != null) {
            meta.displayName(
                Component.text("《星野酒馆酒谱》", NamedTextColor.GOLD)
                    .decoration(TextDecoration.ITALIC, false)
                    .decoration(TextDecoration.BOLD, true)
            );
            meta.lore(List.of(
                noItalic(Component.text("手持右键直接打开完整酒馆配方书", NamedTextColor.GRAY)),
                noItalic(Component.text("收录咖啡、花果茶、中式酿酒与派对特调", NamedTextColor.YELLOW)),
                noItalic(Component.text("快捷指令：/brewbook 或 /food", NamedTextColor.DARK_GRAY))
            ));
            meta.setEnchantmentGlintOverride(true);
            meta.getPersistentDataContainer().set(bookTypeKey, PersistentDataType.STRING, "brewbook");
            book.setItemMeta(meta);
        }
        return book;
    }

    private static ItemStack buildBreweryIcon(BreweryRecipeCatalog.BreweryRecipe r, boolean tasted) {
        ItemStack item = new ItemStack(Material.POTION);
        ItemMeta rawMeta = item.getItemMeta();
        if (rawMeta instanceof PotionMeta meta) {
            meta.setColor(BreweryRecipeCatalog.parsePotionColor(r.colorSpec()));
            meta.addItemFlags(ItemFlag.HIDE_ADDITIONAL_TOOLTIP);
            if (tasted) {
                meta.setEnchantmentGlintOverride(true);
            }
            NamedTextColor titleColor = tasted ? NamedTextColor.GREEN : NamedTextColor.GOLD;
            String prefix = tasted ? "✅ " : "🍷 ";
            meta.displayName(noItalic(Component.text(prefix + r.displayName(), titleColor)
                .decoration(TextDecoration.BOLD, true)));

            List<Component> lore = new ArrayList<>();
            lore.add(noItalic(Component.text(
                "分类：" + r.category().label() + "  ·  " + (tasted ? "已品尝打卡" : "尚未品尝"),
                tasted ? NamedTextColor.GREEN : NamedTextColor.DARK_GRAY
            )));
            if (r.tierNames().size() > 1) {
                lore.add(noItalic(Component.text(
                    "品质阶梯：" + String.join(" / ", r.tierNames()),
                    NamedTextColor.GRAY
                )));
            }
            lore.add(Component.empty());
            lore.add(noItalic(Component.text("【坩埚原料】", NamedTextColor.AQUA)));
            for (String ing : r.ingredients()) {
                lore.add(noItalic(Component.text("  • " + BreweryRecipeCatalog.formatIngredientZh(ing), NamedTextColor.WHITE)));
            }
            lore.add(Component.empty());
            lore.add(noItalic(Component.text("【酿造工艺】", NamedTextColor.YELLOW)));
            lore.add(noItalic(Component.text(
                "  • 坩埚熬煮：" + r.cookingTimeMinutes() + " 分钟（火源上满水坩埚）",
                NamedTextColor.GRAY
            )));
            lore.add(noItalic(Component.text(
                r.distillRuns() > 0
                    ? "  • 酿造台蒸馏：" + r.distillRuns() + " 次（上方放荧石粉）"
                    : "  • 酿造台蒸馏：无需蒸馏",
                NamedTextColor.GRAY
            )));
            lore.add(noItalic(Component.text(
                r.ageDays() > 0
                    ? "  • 木桶陈酿：" + BreweryRecipeCatalog.formatWoodZh(r.woodId()) + " · " + r.ageDays() + " 天"
                    : "  • 木桶陈酿：无需陈酿（出锅即饮）",
                NamedTextColor.GRAY
            )));
            lore.add(noItalic(Component.text(
                "  • 酒精度：" + r.alcohol() + "%  |  难度：" + r.difficulty() + "/10",
                NamedTextColor.GRAY
            )));

            if (!r.effects().isEmpty()) {
                lore.add(Component.empty());
                lore.add(noItalic(Component.text("【饮用效果】", NamedTextColor.LIGHT_PURPLE)));
                for (String eff : r.effects()) {
                    lore.add(noItalic(Component.text("  ✦ " + BreweryRecipeCatalog.formatEffectZh(eff), NamedTextColor.LIGHT_PURPLE)));
                }
            }
            if (!r.loreLines().isEmpty()) {
                lore.add(Component.empty());
                lore.add(noItalic(Component.text("“" + r.loreLines().get(0) + "”", NamedTextColor.DARK_GRAY)));
            }
            meta.lore(lore);
            item.setItemMeta(meta);
        }
        return item;
    }

    private static ItemStack buildKitchenIcon(KitchenRecipeCatalog.KitchenRecipe r) {
        Material icon = switch (r.station()) {
            case CHOPPING_BOARD -> Material.IRON_AXE;
            case WOK -> Material.IRON_SHOVEL;
            case GRINDER -> Material.GRINDSTONE;
            case STEAMER -> Material.BARREL;
        };
        List<Component> lore = new ArrayList<>();
        lore.add(noItalic(Component.text("厨具：" + r.station().label() + "（" + r.station().setupHint() + "）", NamedTextColor.GRAY)));
        lore.add(Component.empty());
        lore.add(noItalic(Component.text("【所需食材】", NamedTextColor.AQUA)));
        for (String in : r.inputs()) {
            lore.add(noItalic(Component.text("  • " + in, NamedTextColor.WHITE)));
        }
        lore.add(Component.empty());
        lore.add(noItalic(Component.text("【烹调步骤】" + r.processHint(), NamedTextColor.YELLOW)));
        lore.add(noItalic(Component.text("【成品产出】" + r.outputSummary(), NamedTextColor.GREEN)));
        return simpleIcon(icon, "[" + r.station().label() + "] " + r.displayName(), NamedTextColor.GOLD, lore);
    }

    private static ItemStack categoryTabIcon(
        Material material,
        BreweryRecipeCatalog.Category tab,
        BreweryRecipeCatalog.Category active,
        int count
    ) {
        boolean selected = tab == active;
        ItemStack item = simpleIcon(
            material,
            (selected ? "▶ " : "") + tab.label() + " (" + count + ")",
            selected ? NamedTextColor.GREEN : NamedTextColor.YELLOW,
            List.of(noItalic(Component.text(
                selected ? "当前正在浏览此分类" : "点击筛选该分类饮品",
                selected ? NamedTextColor.GREEN : NamedTextColor.GRAY
            )))
        );
        if (selected) {
            ItemMeta meta = item.getItemMeta();
            if (meta != null) {
                meta.setEnchantmentGlintOverride(true);
                item.setItemMeta(meta);
            }
        }
        return item;
    }

    private static ItemStack simpleIcon(Material material, String name, NamedTextColor color, List<Component> lore) {
        ItemStack item = new ItemStack(material);
        ItemMeta meta = item.getItemMeta();
        if (meta != null) {
            meta.displayName(noItalic(Component.text(name, color)));
            meta.addItemFlags(ItemFlag.HIDE_ATTRIBUTES, ItemFlag.HIDE_ADDITIONAL_TOOLTIP);
            if (!lore.isEmpty()) {
                List<Component> clean = new ArrayList<>(lore.size());
                for (Component c : lore) {
                    clean.add(noItalic(c));
                }
                meta.lore(clean);
            }
            item.setItemMeta(meta);
        }
        return item;
    }

    private static Component noItalic(Component c) {
        return c.decoration(TextDecoration.ITALIC, false);
    }
}
