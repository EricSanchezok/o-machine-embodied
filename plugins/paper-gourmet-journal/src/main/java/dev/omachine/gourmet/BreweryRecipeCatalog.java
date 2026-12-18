package dev.omachine.gourmet;

import org.bukkit.Color;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.YamlConfiguration;

import java.io.File;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Read-only catalog parsed from {@code plugins/BreweryX/recipes.yml}.
 *
 * <p>Provides:
 * <ul>
 *   <li>All enabled BreweryX drinks with Chinese ingredient, wood-barrel, and effect labels.</li>
 *   <li>Reverse lookup from any quality tier display name (low / normal / high) back to the
 *       canonical BreweryX recipe ID so all tiers share one Gourmet Journal entry.</li>
 * </ul>
 */
public final class BreweryRecipeCatalog {

    public enum Category {
        ALL("全部饮品"),
        PRACTICAL("实用提神"),
        WORLD("中式与异国"),
        PARTY("整活特调"),
        CLASSIC("经典酒馆");

        private final String label;

        Category(String label) {
            this.label = label;
        }

        public String label() {
            return label;
        }
    }

    public record BreweryRecipe(
        String id,
        String displayName,
        List<String> tierNames,
        Category category,
        List<String> ingredients,
        int cookingTimeMinutes,
        int distillRuns,
        int woodId,
        int ageDays,
        String colorSpec,
        int difficulty,
        int alcohol,
        List<String> effects,
        List<String> loreLines
    ) {
        public String canonicalFoodId() {
            return "brewery:" + FoodIdentity.slugify(id);
        }
    }

    private static final Pattern COLOR_CODES = Pattern.compile("[&§][0-9a-fk-orxA-FK-ORX]");

    private static final Set<String> PRACTICAL_IDS = Set.of(
        "espresso", "iced_americano", "ginger_jujube_tea", "ocean_chowder",
        "nether_mulled_wine", "honey_lemon_soda", "matcha_latte", "sobering_tea",
        "coffee", "iced_coffee", "hot_choc", "potato_soup"
    );

    private static final Set<String> WORLD_IDS = Set.of(
        "osmanthus_wine", "plum_wine", "bamboo_liquor", "huadiao_aged",
        "peach_blossom_wine", "boba_milk_tea", "peach_oolong", "mojito",
        "butterbeer", "sangria"
    );

    private static final Set<String> PARTY_IDS = Set.of(
        "stardust_fizz", "creeper_lime_pop", "obsidian_blackout",
        "phantom_midnight", "golden_champagne", "slime_bounce_brew"
    );

    private static final Map<Integer, String> WOOD_NAMES = Map.ofEntries(
        Map.entry(0, "任意木桶"),
        Map.entry(1, "白桦木桶"),
        Map.entry(2, "橡木桶"),
        Map.entry(3, "丛林木桶"),
        Map.entry(4, "云杉木桶"),
        Map.entry(5, "金合欢木桶"),
        Map.entry(6, "深色橡木桶"),
        Map.entry(7, "绯红木桶"),
        Map.entry(8, "诡异木桶"),
        Map.entry(9, "红树木桶"),
        Map.entry(10, "樱花木桶"),
        Map.entry(11, "竹木桶"),
        Map.entry(12, "切制铜桶")
    );

    private static final Map<String, Color> NAMED_COLORS = Map.ofEntries(
        Map.entry("DARK_RED", Color.fromRGB(0x8B0000)),
        Map.entry("RED", Color.fromRGB(0xDC2626)),
        Map.entry("BRIGHT_RED", Color.fromRGB(0xFF4444)),
        Map.entry("ORANGE", Color.fromRGB(0xF97316)),
        Map.entry("YELLOW", Color.fromRGB(0xFACC15)),
        Map.entry("PINK", Color.fromRGB(0xF472B6)),
        Map.entry("PURPLE", Color.fromRGB(0x9333EA)),
        Map.entry("BLUE", Color.fromRGB(0x3B82F6)),
        Map.entry("CYAN", Color.fromRGB(0x06B6D4)),
        Map.entry("WATER", Color.fromRGB(0x60A5FA)),
        Map.entry("TEAL", Color.fromRGB(0x14B8A6)),
        Map.entry("OLIVE", Color.fromRGB(0x84CC16)),
        Map.entry("GREEN", Color.fromRGB(0x22C55E)),
        Map.entry("LIME", Color.fromRGB(0x84CC16)),
        Map.entry("BLACK", Color.fromRGB(0x1F2937)),
        Map.entry("GREY", Color.fromRGB(0x9CA3AF)),
        Map.entry("BRIGHT_GREY", Color.fromRGB(0xD1D5DB)),
        Map.entry("WHITE", Color.fromRGB(0xF9FAFB))
    );

    private static final Map<String, String> ITEM_ZH = Map.ofEntries(
        Map.entry("COCOA_BEANS", "可可豆"),
        Map.entry("SUGAR", "糖"),
        Map.entry("SUGAR_CANE", "甘蔗"),
        Map.entry("MILK_BUCKET", "牛奶桶"),
        Map.entry("WATER_BUCKET", "水桶"),
        Map.entry("HONEY_BOTTLE", "蜂蜜瓶"),
        Map.entry("HONEYCOMB", "蜜脾"),
        Map.entry("WHEAT", "小麦"),
        Map.entry("APPLE", "苹果"),
        Map.entry("GOLDEN_APPLE", "金苹果"),
        Map.entry("SWEET_BERRIES", "甜浆果"),
        Map.entry("GLOW_BERRIES", "发光浆果"),
        Map.entry("CHORUS_FRUIT", "紫颂果"),
        Map.entry("MELON_SLICE", "西瓜片"),
        Map.entry("GLISTERING_MELON_SLICE", "闪烁西瓜片"),
        Map.entry("CARROT", "胡萝卜"),
        Map.entry("GOLDEN_CARROT", "金胡萝卜"),
        Map.entry("POTATO", "马铃薯"),
        Map.entry("BAKED_POTATO", "烤马铃薯"),
        Map.entry("BEETROOT", "甜菜根"),
        Map.entry("PUMPKIN", "南瓜"),
        Map.entry("PUMPKIN_SEEDS", "南瓜种子"),
        Map.entry("BROWN_MUSHROOM", "棕色蘑菇"),
        Map.entry("RED_MUSHROOM", "红色蘑菇"),
        Map.entry("CRIMSON_FUNGUS", "绯红菌"),
        Map.entry("WARPED_FUNGUS", "诡异菌"),
        Map.entry("NETHER_WART", "下界疣"),
        Map.entry("BLAZE_POWDER", "烈焰粉"),
        Map.entry("MAGMA_CREAM", "岩浆膏"),
        Map.entry("GLOWSTONE_DUST", "荧石粉"),
        Map.entry("REDSTONE", "红石粉"),
        Map.entry("GUNPOWDER", "火药"),
        Map.entry("SLIME_BALL", "粘液球"),
        Map.entry("PHANTOM_MEMBRANE", "幻翼膜"),
        Map.entry("OBSIDIAN", "黑曜石"),
        Map.entry("CRYING_OBSIDIAN", "哭泣的黑曜石"),
        Map.entry("AMETHYST_SHARD", "紫水晶碎片"),
        Map.entry("GOLD_NUGGET", "金粒"),
        Map.entry("KELP", "海带"),
        Map.entry("DRIED_KELP", "干海带"),
        Map.entry("COD", "生鳕鱼"),
        Map.entry("SALMON", "生鲑鱼"),
        Map.entry("TROPICAL_FISH", "热带鱼"),
        Map.entry("PUFFERFISH", "河豚"),
        Map.entry("EGG", "鸡蛋"),
        Map.entry("ICE", "冰"),
        Map.entry("PACKED_ICE", "浮冰"),
        Map.entry("BLUE_ICE", "蓝冰"),
        Map.entry("SNOWBALL", "雪球"),
        Map.entry("BAMBOO", "竹子"),
        Map.entry("OAK_LEAVES", "橡树树叶"),
        Map.entry("BIRCH_LEAVES", "白桦树叶"),
        Map.entry("SPRUCE_LEAVES", "云杉树叶"),
        Map.entry("CHERRY_LEAVES", "樱花树叶"),
        Map.entry("AZALEA_LEAVES", "杜鹃树叶"),
        Map.entry("SHORT_GRASS", "矮草"),
        Map.entry("GRASS", "草"),
        Map.entry("FERN", "蕨"),
        Map.entry("VINE", "藤蔓"),
        Map.entry("LILY_PAD", "睡莲"),
        Map.entry("DANDELION", "蒲公英"),
        Map.entry("POPPY", "虞美人"),
        Map.entry("CORNFLOWER", "矢车菊"),
        Map.entry("BLUE_ORCHID", "兰花"),
        Map.entry("PINK_PETALS", "粉红色花簇"),
        Map.entry("PINK_TULIP", "粉红色郁金香"),
        Map.entry("PEONY", "牡丹"),
        Map.entry("LILAC", "丁香"),
        Map.entry("SUNFLOWER", "向日葵"),
        Map.entry("ROSE_BUSH", "玫瑰丛"),
        Map.entry("TORCHFLOWER", "火把花"),
        Map.entry("WHITE_TULIP", "白色郁金香"),
        Map.entry("CACTUS", "仙人掌"),
        Map.entry("COOKIE", "曲奇"),
        Map.entry("BREAD", "面包"),
        Map.entry("BOWL", "碗"),
        Map.entry("GLASS_BOTTLE", "玻璃瓶"),
        Map.entry("SOUL_SAND", "灵魂沙"),
        Map.entry("COAL", "煤炭"),
        Map.entry("CHARCOAL", "木炭"),
        Map.entry("FEATHER", "羽毛"),
        Map.entry("SPIDER_EYE", "蜘蛛眼"),
        Map.entry("FERMENTED_SPIDER_EYE", "发酵蛛眼"),
        Map.entry("ROTTEN_FLESH", "腐肉"),
        Map.entry("POISONOUS_POTATO", "毒马铃薯"),
        Map.entry("INK_SAC", "墨囊"),
        Map.entry("GLOW_INK_SAC", "荧光墨囊")
    );

    private static final Map<String, String> EFFECT_ZH = Map.ofEntries(
        Map.entry("SPEED", "迅捷"),
        Map.entry("SLOWNESS", "缓慢"),
        Map.entry("SLOW", "缓慢"),
        Map.entry("HASTE", "急迫"),
        Map.entry("FAST_DIGGING", "急迫"),
        Map.entry("MINING_FATIGUE", "挖掘疲劳"),
        Map.entry("STRENGTH", "力量"),
        Map.entry("INCREASE_DAMAGE", "力量"),
        Map.entry("INSTANT_HEALTH", "瞬间治疗"),
        Map.entry("HEAL", "瞬间治疗"),
        Map.entry("INSTANT_DAMAGE", "瞬间伤害"),
        Map.entry("JUMP_BOOST", "跳跃提升"),
        Map.entry("JUMP", "跳跃提升"),
        Map.entry("NAUSEA", "反胃"),
        Map.entry("CONFUSION", "反胃"),
        Map.entry("REGENERATION", "生命恢复"),
        Map.entry("RESISTANCE", "抗性提升"),
        Map.entry("DAMAGE_RESISTANCE", "抗性提升"),
        Map.entry("FIRE_RESISTANCE", "抗火"),
        Map.entry("WATER_BREATHING", "水下呼吸"),
        Map.entry("INVISIBILITY", "隐身"),
        Map.entry("BLINDNESS", "失明"),
        Map.entry("NIGHT_VISION", "夜视"),
        Map.entry("HUNGER", "饥饿"),
        Map.entry("WEAKNESS", "虚弱"),
        Map.entry("POISON", "中毒"),
        Map.entry("WITHER", "凋零"),
        Map.entry("HEALTH_BOOST", "生命提升"),
        Map.entry("ABSORPTION", "伤害吸收"),
        Map.entry("SATURATION", "饱和"),
        Map.entry("GLOWING", "发光"),
        Map.entry("LEVITATION", "漂浮"),
        Map.entry("LUCK", "幸运"),
        Map.entry("SLOW_FALLING", "缓降"),
        Map.entry("CONDUIT_POWER", "潮涌能量"),
        Map.entry("DOLPHINS_GRACE", "海豚的恩惠"),
        Map.entry("DARKNESS", "黑暗"),
        Map.entry("OOZING", "渗浆")
    );

    private final List<BreweryRecipe> recipes;
    private final Map<String, BreweryRecipe> byId;
    private final Map<String, BreweryRecipe> byVariantName;

    public BreweryRecipeCatalog(List<BreweryRecipe> recipes) {
        this.recipes = List.copyOf(recipes);
        Map<String, BreweryRecipe> idMap = new LinkedHashMap<>();
        Map<String, BreweryRecipe> variantMap = new HashMap<>();
        for (BreweryRecipe recipe : recipes) {
            idMap.put(recipe.id().toLowerCase(Locale.ROOT), recipe);
            variantMap.put(normalizeLookup(recipe.id()), recipe);
            variantMap.put(normalizeLookup(recipe.displayName()), recipe);
            for (String tier : recipe.tierNames()) {
                String norm = normalizeLookup(tier);
                if (!norm.isEmpty()) {
                    variantMap.putIfAbsent(norm, recipe);
                }
            }
        }
        this.byId = Collections.unmodifiableMap(idMap);
        this.byVariantName = Collections.unmodifiableMap(variantMap);
    }

    public static BreweryRecipeCatalog empty() {
        return new BreweryRecipeCatalog(List.of());
    }

    public static BreweryRecipeCatalog loadFromFile(File file) {
        if (file == null || !file.isFile()) {
            return empty();
        }
        YamlConfiguration yaml = YamlConfiguration.loadConfiguration(file);
        ConfigurationSection section = yaml.getConfigurationSection("recipes");
        if (section == null) {
            return empty();
        }
        return loadFromSection(section);
    }

    static BreweryRecipeCatalog loadFromSection(ConfigurationSection section) {
        List<BreweryRecipe> loaded = new ArrayList<>();
        for (String id : section.getKeys(false)) {
            ConfigurationSection entry = section.getConfigurationSection(id);
            if (entry == null) {
                continue;
            }
            if (!entry.getBoolean("enabled", true)) {
                continue;
            }
            String rawName = entry.getString("name", id);
            List<String> tiers = parseTierNames(rawName, id);
            String displayName = tiers.size() >= 2 ? tiers.get(1) : tiers.get(0);

            List<String> ingredients = new ArrayList<>();
            for (String rawIng : entry.getStringList("ingredients")) {
                if (rawIng != null && !rawIng.isBlank()) {
                    ingredients.add(rawIng.trim());
                }
            }

            List<String> effects = new ArrayList<>();
            for (String rawEff : entry.getStringList("effects")) {
                if (rawEff != null && !rawEff.isBlank()) {
                    effects.add(rawEff.trim());
                }
            }

            List<String> loreLines = new ArrayList<>();
            for (String rawLore : entry.getStringList("lore")) {
                if (rawLore == null || rawLore.isBlank()) {
                    continue;
                }
                String trimmed = rawLore.trim();
                // Skip quality-only prefix lines (+ / ++ / +++) in book summary if general line exists
                if (trimmed.startsWith("+")) {
                    continue;
                }
                String clean = stripColorCodes(trimmed).trim();
                if (!clean.isEmpty()) {
                    loreLines.add(clean);
                }
            }

            loaded.add(new BreweryRecipe(
                id,
                displayName,
                tiers,
                classify(id),
                ingredients,
                Math.max(0, entry.getInt("cookingtime", 0)),
                Math.max(0, entry.getInt("distillruns", 0)),
                Math.max(0, entry.getInt("wood", 0)),
                Math.max(0, entry.getInt("age", 0)),
                entry.getString("color", "ORANGE"),
                Math.max(1, entry.getInt("difficulty", 1)),
                Math.max(0, entry.getInt("alcohol", 0)),
                effects,
                loreLines
            ));
        }

        // Order curated tabs first (Practical -> World -> Party -> Classic) so the first page
        // immediately showcases our signature coffees, Chinese teas/wines, and party drinks.
        loaded.sort((a, b) -> {
            int cmp = Integer.compare(categoryOrder(a.category()), categoryOrder(b.category()));
            if (cmp != 0) {
                return cmp;
            }
            return a.displayName().compareToIgnoreCase(b.displayName());
        });

        return new BreweryRecipeCatalog(loaded);
    }

    public List<BreweryRecipe> all() {
        return recipes;
    }

    public List<BreweryRecipe> byCategory(Category category) {
        if (category == null || category == Category.ALL) {
            return recipes;
        }
        List<BreweryRecipe> out = new ArrayList<>();
        for (BreweryRecipe r : recipes) {
            if (r.category() == category) {
                out.add(r);
            }
        }
        return out;
    }

    public List<BreweryRecipe> search(String query) {
        if (query == null || query.isBlank()) {
            return recipes;
        }
        String q = query.trim().toLowerCase(Locale.ROOT);
        List<BreweryRecipe> out = new ArrayList<>();
        for (BreweryRecipe r : recipes) {
            if (r.id().toLowerCase(Locale.ROOT).contains(q)
                || r.displayName().toLowerCase(Locale.ROOT).contains(q)
                || r.category().label().toLowerCase(Locale.ROOT).contains(q)) {
                out.add(r);
                continue;
            }
            boolean matchedTier = false;
            for (String tier : r.tierNames()) {
                if (tier.toLowerCase(Locale.ROOT).contains(q)) {
                    matchedTier = true;
                    break;
                }
            }
            if (matchedTier) {
                out.add(r);
            }
        }
        return out;
    }

    public BreweryRecipe findById(String id) {
        if (id == null || id.isBlank()) {
            return null;
        }
        return byId.get(id.trim().toLowerCase(Locale.ROOT));
    }

    public BreweryRecipe findByVariantName(String displayName) {
        String norm = normalizeLookup(displayName);
        if (norm.isEmpty()) {
            return null;
        }
        return byVariantName.get(norm);
    }

    public static String formatIngredientZh(String raw) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        String[] parts = raw.split("/", 2);
        String key = parts[0].trim();
        String count = parts.length > 1 ? parts[1].trim() : "1";
        String upper = key.toUpperCase(Locale.ROOT).replace("MINECRAFT:", "");
        String zh = ITEM_ZH.get(upper);
        if (zh == null) {
            zh = prettifyId(key);
        }
        return zh + " × " + count;
    }

    public static String formatWoodZh(int woodId) {
        return WOOD_NAMES.getOrDefault(woodId, "木桶 #" + woodId);
    }

    public static String formatEffectZh(String raw) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        String[] parts = raw.split("/");
        String effKey = parts[0].trim().toUpperCase(Locale.ROOT);
        String name = EFFECT_ZH.getOrDefault(effKey, prettifyId(effKey));
        if (parts.length == 1) {
            return name;
        }
        if (parts.length == 2) {
            return name + " " + parts[1].trim() + "s";
        }
        return name + " Lv." + parts[1].trim() + " (" + parts[2].trim() + "s)";
    }

    public static Color parsePotionColor(String spec) {
        if (spec == null || spec.isBlank()) {
            return Color.fromRGB(0xF59E0B);
        }
        String clean = spec.trim().replace("#", "");
        Color named = NAMED_COLORS.get(clean.toUpperCase(Locale.ROOT));
        if (named != null) {
            return named;
        }
        if (clean.length() == 6) {
            try {
                return Color.fromRGB(Integer.parseInt(clean, 16));
            } catch (NumberFormatException ignored) {
                // fall through
            }
        }
        return Color.fromRGB(0xF59E0B);
    }

    public static String formatCompactTextLine(BreweryRecipe r, boolean tasted) {
        StringBuilder ing = new StringBuilder();
        for (int i = 0; i < r.ingredients().size(); i++) {
            if (i > 0) ing.append(" + ");
            ing.append(formatIngredientZh(r.ingredients().get(i)));
        }
        StringBuilder steps = new StringBuilder();
        steps.append("煮").append(r.cookingTimeMinutes()).append("分");
        if (r.distillRuns() > 0) {
            steps.append(" / 蒸馏").append(r.distillRuns()).append("次");
        }
        if (r.ageDays() > 0) {
            steps.append(" / ").append(formatWoodZh(r.woodId())).append("陈酿").append(r.ageDays()).append("天");
        }
        String mark = tasted ? "[已尝]" : "[未尝]";
        StringBuilder out = new StringBuilder();
        out.append(mark).append(" ").append(r.displayName()).append(" (").append(r.id()).append("): ")
            .append(ing).append(" | ").append(steps);
        if (r.alcohol() > 0) {
            out.append(" | 酒精度").append(r.alcohol());
        }
        if (!r.effects().isEmpty()) {
            out.append(" | 效果: ");
            for (int i = 0; i < r.effects().size(); i++) {
                if (i > 0) out.append(", ");
                out.append(formatEffectZh(r.effects().get(i)));
            }
        }
        return out.toString();
    }

    private static Category classify(String id) {
        String lower = id.toLowerCase(Locale.ROOT);
        if (PRACTICAL_IDS.contains(lower)) return Category.PRACTICAL;
        if (WORLD_IDS.contains(lower)) return Category.WORLD;
        if (PARTY_IDS.contains(lower)) return Category.PARTY;
        return Category.CLASSIC;
    }

    private static int categoryOrder(Category cat) {
        return switch (cat) {
            case PRACTICAL -> 0;
            case WORLD -> 1;
            case PARTY -> 2;
            case CLASSIC -> 3;
            case ALL -> 4;
        };
    }

    private static List<String> parseTierNames(String rawName, String fallbackId) {
        List<String> tiers = new ArrayList<>();
        if (rawName != null && !rawName.isBlank()) {
            for (String part : rawName.split("/")) {
                String clean = stripColorCodes(part).trim();
                if (!clean.isEmpty()) {
                    tiers.add(clean);
                }
            }
        }
        if (tiers.isEmpty()) {
            tiers.add(prettifyId(fallbackId));
        }
        return tiers;
    }

    static String stripColorCodes(String raw) {
        if (raw == null) {
            return "";
        }
        return COLOR_CODES.matcher(raw).replaceAll("");
    }

    private static String normalizeLookup(String raw) {
        String clean = FoodIdentity.cleanDisplayName(stripColorCodes(raw));
        return clean.toLowerCase(Locale.ROOT);
    }

    private static String prettifyId(String raw) {
        String cleaned = raw.replace("minecraft:", "").replace("Minecraft:", "");
        String[] parts = cleaned.split("[_:\\-]+");
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (p.isEmpty()) continue;
            if (sb.length() > 0) sb.append(' ');
            sb.append(Character.toUpperCase(p.charAt(0)));
            if (p.length() > 1) sb.append(p.substring(1).toLowerCase(Locale.ROOT));
        }
        return sb.toString();
    }
}
