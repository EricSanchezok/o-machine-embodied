package dev.omachine.gourmet;

import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.YamlConfiguration;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Read-only catalog parsed from {@code plugins/EmakiCooking/recipes/{chopping_board,grinder,steamer,wok}/*.yml}.
 */
public final class KitchenRecipeCatalog {

    public enum Station {
        CHOPPING_BOARD("chopping_board", "砧板", "橡木原木+铁斧右键放置"),
        WOK("wok", "大炒锅", "篝火/火焰上方铁块+铁铲+碗"),
        GRINDER("grinder", "石磨", "直接使用砂轮右键研磨"),
        STEAMER("steamer", "蒸笼", "熔炉/烟熏炉上方木桶+加水");

        private final String folder;
        private final String label;
        private final String setupHint;

        Station(String folder, String label, String setupHint) {
            this.folder = folder;
            this.label = label;
            this.setupHint = setupHint;
        }

        public String folder() {
            return folder;
        }

        public String label() {
            return label;
        }

        public String setupHint() {
            return setupHint;
        }
    }

    public record KitchenRecipe(
        String id,
        Station station,
        String displayName,
        List<String> inputs,
        String processHint,
        String outputSummary
    ) {}

    private final List<KitchenRecipe> recipes;
    private record Dish(String source, String title) {}
    private final Map<Dish, Integer> models = new HashMap<>();

    Integer modelFor(String material, String title) {
        return models.get(new Dish("minecraft-" + material, title));
    }

    private static void indexOutput(Map<?, ?> output, Map<Dish, Integer> index) {
        if (!(output.get("om_model") instanceof Number model)
            || !(output.get("source") instanceof String source)) return;
        Object presentation = output.get("structured_presentation");
        if (presentation instanceof ConfigurationSection section) presentation = section.getValues(false);
        if (presentation instanceof Map<?, ?> fields
            && fields.get("base_name_template") instanceof String name && !name.isBlank()) {
            index.put(new Dish(source, name), model.intValue());
        }
    }

    public KitchenRecipeCatalog(List<KitchenRecipe> recipes) {
        this.recipes = List.copyOf(recipes);
    }

    public static KitchenRecipeCatalog empty() {
        return new KitchenRecipeCatalog(List.of());
    }

    public static KitchenRecipeCatalog loadFromDir(File recipesRoot) {
        if (recipesRoot == null || !recipesRoot.isDirectory()) {
            return empty();
        }
        List<KitchenRecipe> loaded = new ArrayList<>();
        Map<Dish, Integer> models = new HashMap<>();
        for (Station station : Station.values()) {
            File dir = new File(recipesRoot, station.folder());
            if (!dir.isDirectory()) {
                continue;
            }
            File[] files = dir.listFiles((d, name) -> name.endsWith(".yml") || name.endsWith(".yaml"));
            if (files == null) {
                continue;
            }
            Arrays.sort(files, Comparator.comparing(File::getName));
            for (File file : files) {
                YamlConfiguration yaml = YamlConfiguration.loadConfiguration(file);
                for (String field : List.of("result.output", "result.success")) {
                    ConfigurationSection section = yaml.getConfigurationSection(field);
                    if (section != null) indexOutput(section.getValues(false), models);
                }
                for (Map<?, ?> output : yaml.getMapList("result.outputs")) indexOutput(output, models);
                KitchenRecipe parsed = parseRecipeFile(station, file, yaml);
                if (parsed != null) {
                    loaded.add(parsed);
                }
            }
        }
        KitchenRecipeCatalog catalog = new KitchenRecipeCatalog(loaded);
        catalog.models.putAll(models);
        return catalog;
    }

    private static KitchenRecipe parseRecipeFile(Station station, File file, YamlConfiguration yaml) {
        String id = yaml.getString("id", file.getName().replaceAll("\\.ya?ml$", ""));
        String displayName = yaml.getString("display_name", id);
        if (displayName == null || displayName.isBlank()) {
            displayName = id;
        }

        List<String> inputs = new ArrayList<>();
        ConfigurationSection singleInput = yaml.getConfigurationSection("input");
        if (singleInput != null) {
            String src = singleInput.getString("source", "");
            int amt = Math.max(1, singleInput.getInt("amount", 1));
            if (!src.isBlank()) {
                inputs.add(formatSourceZh(src) + " × " + amt);
            }
        }
        List<Map<?, ?>> ingredients = yaml.getMapList("ingredients");
        for (Map<?, ?> ing : ingredients) {
            Object srcObj = ing.get("source");
            if (srcObj == null) continue;
            int amt = 1;
            Object amtObj = ing.get("amount");
            if (amtObj instanceof Number n) {
                amt = Math.max(1, n.intValue());
            }
            inputs.add(formatSourceZh(String.valueOf(srcObj)) + " × " + amt);
        }

        String processHint = switch (station) {
            case CHOPPING_BOARD -> "铁斧切 " + Math.max(1, yaml.getInt("cuts_required", 3)) + " 刀";
            case GRINDER -> "研磨 " + Math.max(1, yaml.getInt("grind_time_seconds", 6)) + " 秒";
            case STEAMER -> "蒸汽值 ≥ " + Math.max(1, yaml.getInt("required_steam", 30));
            case WOK -> {
                int minStir = yaml.getInt("stir_total.min", 2);
                int maxStir = yaml.getInt("stir_total.max", 5);
                yield "铁铲翻炒 " + minStir + "-" + maxStir + " 次（火候 Lv." + yaml.getInt("heat_level", 1) + "）";
            }
        };

        String outputSummary = parseOutputSummary(yaml);
        return new KitchenRecipe(id, station, displayName, inputs, processHint, outputSummary);
    }

    private static String parseOutputSummary(YamlConfiguration yaml) {
        List<String> parts = new ArrayList<>();
        // Wok: result.success
        ConfigurationSection success = yaml.getConfigurationSection("result.success");
        if (success != null && success.contains("source")) {
            parts.add(formatSourceZh(success.getString("source", "")) + " × " + Math.max(1, success.getInt("amount", 1)));
        }
        // Steamer: result.output
        ConfigurationSection output = yaml.getConfigurationSection("result.output");
        if (output != null && output.contains("source")) {
            parts.add(formatSourceZh(output.getString("source", "")) + " × " + Math.max(1, output.getInt("amount", 1)));
        }
        // Chopping board / grinder: result.outputs list
        List<Map<?, ?>> outputs = yaml.getMapList("result.outputs");
        for (Map<?, ?> out : outputs) {
            Object srcObj = out.get("source");
            if (srcObj == null) continue;
            int amt = 1;
            Object amtObj = out.get("amount");
            if (amtObj instanceof Number n) {
                amt = Math.max(1, n.intValue());
            }
            parts.add(formatSourceZh(String.valueOf(srcObj)) + " × " + amt);
        }
        return parts.isEmpty() ? "成品菜肴" : String.join(" + ", parts);
    }

    private static String formatSourceZh(String rawSource) {
        if (rawSource == null || rawSource.isBlank()) {
            return "未知食材";
        }
        String key = rawSource.trim();
        if (key.toLowerCase(Locale.ROOT).startsWith("minecraft-")) {
            key = key.substring("minecraft-".length());
        } else if (key.toLowerCase(Locale.ROOT).startsWith("minecraft:")) {
            key = key.substring("minecraft:".length());
        }
        // Reuse BreweryRecipeCatalog's comprehensive ZH item table, with extra EmakiCooking items
        String upper = key.toUpperCase(Locale.ROOT);
        return switch (upper) {
            case "BEEF" -> "生牛肉";
            case "COOKED_BEEF" -> "牛排";
            case "PORKCHOP" -> "生猪排";
            case "COOKED_PORKCHOP" -> "熟猪排";
            case "CHICKEN" -> "生鸡肉";
            case "COOKED_CHICKEN" -> "熟鸡肉";
            case "MUTTON" -> "生羊肉";
            case "COOKED_MUTTON" -> "熟羊肉";
            case "RABBIT" -> "生兔肉";
            case "COOKED_RABBIT" -> "熟兔肉";
            case "COOKED_COD" -> "熟鳕鱼";
            case "COOKED_SALMON" -> "熟鲑鱼";
            case "RABBIT_STEW" -> "兔肉煲";
            case "MUSHROOM_STEW" -> "蘑菇煲";
            case "BEETROOT_SOUP" -> "甜菜汤";
            case "SUSPICIOUS_STEW" -> "谜之炖菜";
            case "PUMPKIN_PIE" -> "南瓜派";
            case "MELON" -> "完整西瓜";
            case "BONE" -> "骨头";
            case "BONE_MEAL" -> "骨粉";
            case "BLAZE_ROD" -> "烈焰棒";
            default -> {
                String fromBrew = BreweryRecipeCatalog.formatIngredientZh(upper + "/1");
                yield fromBrew.endsWith(" × 1") ? fromBrew.substring(0, fromBrew.length() - 4) : fromBrew;
            }
        };
    }

    public List<KitchenRecipe> all() {
        return recipes;
    }

    public static String formatCompactTextLine(KitchenRecipe r) {
        return "[" + r.station().label() + "] " + r.displayName() + ": "
            + String.join(" + ", r.inputs())
            + " → " + r.processHint()
            + " → " + r.outputSummary();
    }
}
