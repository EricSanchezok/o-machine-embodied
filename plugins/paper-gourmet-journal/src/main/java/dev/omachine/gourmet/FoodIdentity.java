package dev.omachine.gourmet;

import java.util.Locale;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Pure, server-independent food/drink identity resolver across Vanilla 1.21.4 foods,
 * Josh's More Foods (`jmmf:*` 1.21.4 `item_model`), BreweryX brews, Silly Eatables, and
 * custom-named dishes.
 */
public record FoodIdentity(String canonicalId, String displayName, String category) {

    public static final String CATEGORY_KITCHEN = "像素厨房 & 花茶";
    public static final String CATEGORY_TAVERN = "酒馆 & 咖啡茶饮";
    public static final String CATEGORY_NOVELTY = "整活 & 创意料理";
    public static final String CATEGORY_VANILLA = "经典原版美食";

    private static final Set<String> NON_FOOD_POTION_MATERIALS = Set.of(
        "minecraft:potion",
        "minecraft:splash_potion",
        "minecraft:lingering_potion",
        "potion",
        "splash_potion",
        "lingering_potion"
    );

    private static final Pattern QUALITY_STARS = Pattern.compile("[★☆✦✧⭐*]+");
    private static final Pattern WHITESPACE = Pattern.compile("\\s+");

    public FoodIdentity {
        Objects.requireNonNull(canonicalId, "canonicalId");
        Objects.requireNonNull(displayName, "displayName");
        Objects.requireNonNull(category, "category");
    }

    /**
     * Resolves a consumed item's canonical tasting identity, or returns {@code null} when the
     * consumed item is a non-food utility item (e.g. a plain vanilla healing potion).
     *
     * @param itemModelKey   1.21.4 {@code minecraft:item_model} namespaced key (nullable)
     * @param breweryRecipe  canonical BreweryX recipe id from PDC when present (nullable)
     * @param isBreweryItem  whether the item carries BreweryX PDC metadata
     * @param customName     plain custom/item display name without color codes (nullable)
     * @param materialKey    vanilla material key such as {@code minecraft:bread}
     * @param fallbackLabel  human-readable label when no custom name is present
     */
    public static FoodIdentity resolve(
        String itemModelKey,
        String breweryRecipe,
        boolean isBreweryItem,
        String customName,
        String materialKey,
        String fallbackLabel
    ) {
        String normMat = normalizeKey(materialKey);
        if (normMat.isEmpty()) {
            return null;
        }

        // 1. BreweryX drink (takes priority because brews ride on minecraft:potion).
        if (isBreweryItem || (breweryRecipe != null && !breweryRecipe.isBlank())) {
            String cleanName = cleanDisplayName(customName);
            String idPart = (breweryRecipe != null && !breweryRecipe.isBlank())
                ? slugify(breweryRecipe)
                : slugify(cleanName);
            if (idPart.isEmpty()) {
                idPart = "mystery_brew";
            }
            String label = !cleanName.isEmpty() ? cleanName : prettifySlug(idPart);
            return new FoodIdentity("brewery:" + idPart, label, CATEGORY_TAVERN);
        }

        // 2. 1.21.4 custom `item_model` foods (e.g., Josh's More Foods `jmmf:fried_rice`, `jmmf:sakura_tea`).
        String normModel = normalizeKey(itemModelKey);
        if (!normModel.isEmpty() && !normModel.startsWith("minecraft:")) {
            String cleanName = cleanDisplayName(customName);
            boolean rawKey = cleanName.startsWith("item.") || cleanName.startsWith("block.");
            String label = (!cleanName.isEmpty() && !rawKey) ? cleanName : prettifyModelKey(normModel);
            String category = normModel.startsWith("jmmf:") ? CATEGORY_KITCHEN : CATEGORY_NOVELTY;
            return new FoodIdentity("model:" + normModel, label, category);
        }

        // 3. Exclude plain vanilla utility potions (healing/swiftness/etc.) unless custom-named.
        if (NON_FOOD_POTION_MATERIALS.contains(normMat)) {
            return null;
        }

        // 4. Custom-named edible items (e.g., Silly Eatables: Cotton Candy, Explosive Treat, Sugar-Coated Bedrock).
        String cleanName = cleanDisplayName(customName);
        if (!cleanName.isEmpty()) {
            String matShort = stripMinecraftNamespace(normMat);
            String slug = slugify(cleanName);
            if (!slug.isEmpty()) {
                return new FoodIdentity("custom:" + matShort + ":" + slug, cleanName, CATEGORY_NOVELTY);
            }
        }

        // 5. Vanilla food / honey bottle / milk bucket / cake slice.
        String matShort = stripMinecraftNamespace(normMat);
        String label = (fallbackLabel != null && !fallbackLabel.isBlank())
            ? prettifySlug(fallbackLabel.trim())
            : prettifySlug(matShort);
        return new FoodIdentity("vanilla:" + matShort, label, CATEGORY_VANILLA);
    }

    static String cleanDisplayName(String raw) {
        if (raw == null) {
            return "";
        }
        String stripped = QUALITY_STARS.matcher(raw).replaceAll(" ");
        return WHITESPACE.matcher(stripped).replaceAll(" ").trim();
    }

    static String normalizeKey(String raw) {
        if (raw == null) {
            return "";
        }
        return raw.trim().toLowerCase(Locale.ROOT);
    }

    static String stripMinecraftNamespace(String key) {
        return key.startsWith("minecraft:") ? key.substring("minecraft:".length()) : key;
    }

    static String slugify(String text) {
        if (text == null || text.isBlank()) {
            return "";
        }
        String lower = text.trim().toLowerCase(Locale.ROOT);
        StringBuilder sb = new StringBuilder(lower.length());
        boolean lastDash = false;
        for (int i = 0; i < lower.length(); i++) {
            char c = lower.charAt(i);
            if (Character.isLetterOrDigit(c)) {
                sb.append(c);
                lastDash = false;
            } else if (!lastDash && sb.length() > 0) {
                sb.append('_');
                lastDash = true;
            }
        }
        int len = sb.length();
        while (len > 0 && sb.charAt(len - 1) == '_') {
            len--;
        }
        return sb.substring(0, len);
    }

    private static String prettifyModelKey(String modelKey) {
        int slash = modelKey.lastIndexOf('/');
        int colon = modelKey.indexOf(':');
        int start = Math.max(slash, colon);
        String tail = start >= 0 ? modelKey.substring(start + 1) : modelKey;
        return prettifySlug(tail);
    }

    private static String prettifySlug(String slug) {
        if (slug == null || slug.isBlank()) {
            return "Unknown Food";
        }
        String[] parts = slug.split("[_-]+");
        StringBuilder sb = new StringBuilder();
        for (String part : parts) {
            if (part.isEmpty()) {
                continue;
            }
            if (sb.length() > 0) {
                sb.append(' ');
            }
            sb.append(Character.toUpperCase(part.charAt(0)));
            if (part.length() > 1) {
                sb.append(part.substring(1));
            }
        }
        return sb.toString();
    }
}
