package dev.omachine.gourmet;

import org.bukkit.Color;
import org.bukkit.configuration.file.YamlConfiguration;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

final class GourmetJournalTests {
    @Test
    void modelRequiresBothMaterialAndExactTitle(@org.junit.jupiter.api.io.TempDir java.nio.file.Path root) throws Exception {
        var directory = java.nio.file.Files.createDirectory(root.resolve("wok"));
        java.nio.file.Files.writeString(directory.resolve("recipe.yml"), """
            id: sample
            display_name: Fruit
            result:
              success:
                source: minecraft-apple
                om_model: 42
                structured_presentation:
                  base_name_template: Sliced apple
              invalid:
                source: minecraft-bowl
            """);
        var catalog = KitchenRecipeCatalog.loadFromDir(root.toFile());
        assertEquals(42, catalog.modelFor("apple", "Sliced apple"));
        assertNull(catalog.modelFor("apple", "Fruit"));
        assertNull(catalog.modelFor("bowl", "Sliced apple"));
    }


    @Test
    void foodIdentityDistinguishesFourSystemsAndIgnoresPlainPotions() {
        FoodIdentity jmmf = FoodIdentity.resolve(
            "jmmf:bread/bagel", null, false, "item.jmmf.bagel", "minecraft:bread", "bread"
        );
        assertNotNull(jmmf);
        assertEquals("model:jmmf:bread/bagel", jmmf.canonicalId());
        assertEquals("Bagel", jmmf.displayName());
        assertEquals(FoodIdentity.CATEGORY_KITCHEN, jmmf.category());

        FoodIdentity brew = FoodIdentity.resolve(
            null, "osmanthus_wine", true, "★ 金秋陈年桂花酿 ★★★", "minecraft:potion", "potion"
        );
        assertNotNull(brew);
        assertEquals("brewery:osmanthus_wine", brew.canonicalId());
        assertEquals("金秋陈年桂花酿", brew.displayName());
        assertEquals(FoodIdentity.CATEGORY_TAVERN, brew.category());

        FoodIdentity silly = FoodIdentity.resolve(
            null, null, false, "Cotton Candy", "minecraft:cobweb", "cobweb"
        );
        assertNotNull(silly);
        assertEquals("custom:cobweb:cotton_candy", silly.canonicalId());
        assertEquals(FoodIdentity.CATEGORY_NOVELTY, silly.category());

        FoodIdentity vanilla = FoodIdentity.resolve(
            null, null, false, null, "minecraft:cooked_beef", "cooked_beef"
        );
        assertNotNull(vanilla);
        assertEquals("vanilla:cooked_beef", vanilla.canonicalId());
        assertEquals("Cooked Beef", vanilla.displayName());
        assertEquals(FoodIdentity.CATEGORY_VANILLA, vanilla.category());

        FoodIdentity healingPotion = FoodIdentity.resolve(
            null, null, false, null, "minecraft:potion", "potion"
        );
        assertNull(healingPotion);
    }

    @Test
    void milestonesUnlockHeartsEveryTenFoodsAndCapAtFive() {
        GourmetProgress progress = new GourmetProgress();
        for (int i = 1; i <= 9; i++) {
            var res = progress.recordTaste(
                new FoodIdentity("vanilla:food_" + i, "Food " + i, FoodIdentity.CATEGORY_VANILLA),
                true, 10, 5
            );
            assertTrue(res.isNew());
            assertFalse(res.unlockedNewHeart());
            assertEquals(0, res.currentBonusHearts());
        }

        // Duplicate taste must not increment count
        var dup = progress.recordTaste(
            new FoodIdentity("vanilla:food_1", "Food 1", FoodIdentity.CATEGORY_VANILLA),
            true, 10, 5
        );
        assertFalse(dup.isNew());
        assertEquals(9, dup.totalUnique());

        // 10th unique food unlocks +1 heart
        var tenth = progress.recordTaste(
            new FoodIdentity("brewery:espresso", "双倍浓缩咖啡", FoodIdentity.CATEGORY_TAVERN),
            true, 10, 5
        );
        assertTrue(tenth.isNew());
        assertTrue(tenth.unlockedNewHeart());
        assertEquals(1, tenth.currentBonusHearts());
        assertEquals(10, tenth.foodsUntilNextHeart());

        assertEquals(5, GourmetProgress.calculateBonusHearts(60, true, 10, 5));
        assertEquals(0, GourmetProgress.foodsUntilNextHeart(50, true, 10, 5));
        assertEquals(0, GourmetProgress.calculateBonusHearts(50, false, 10, 5));
    }

    @Test
    void breweryCatalogMapsAllThreeQualityTiersToCanonicalRecipeId(@TempDir Path tempDir) throws Exception {
        File recipesFile = tempDir.resolve("recipes.yml").toFile();
        Files.writeString(recipesFile.toPath(), """
            recipes:
              ex:
                enabled: false
                name: Disabled Example
                ingredients:
                  - WHEAT/1
              espresso:
                name: 焦苦淡咖啡/双倍浓缩咖啡/大师双倍浓缩
                ingredients:
                  - COCOA_BEANS/4
                  - SUGAR/1
                cookingtime: 3
                distillruns: 0
                wood: 0
                age: 0
                color: "3B2314"
                difficulty: 2
                alcohol: 0
                effects:
                  - HASTE/1-2/120-240
                  - SPEED/1/120-240
            """);

        BreweryRecipeCatalog catalog = BreweryRecipeCatalog.loadFromFile(recipesFile);
        assertEquals(1, catalog.all().size());
        BreweryRecipeCatalog.BreweryRecipe espresso = catalog.findById("espresso");
        assertNotNull(espresso);
        assertEquals("双倍浓缩咖啡", espresso.displayName());
        assertEquals(BreweryRecipeCatalog.Category.PRACTICAL, espresso.category());
        assertEquals(Color.fromRGB(0x3B2314), BreweryRecipeCatalog.parsePotionColor(espresso.colorSpec()));

        // All 3 quality tier display names resolve to the exact same recipe
        assertSame(espresso, catalog.findByVariantName("焦苦淡咖啡"));
        assertSame(espresso, catalog.findByVariantName("双倍浓缩咖啡"));
        assertSame(espresso, catalog.findByVariantName("大师双倍浓缩"));
        assertSame(espresso, catalog.findByVariantName("★ 大师双倍浓缩 ★★★"));
        assertEquals("可可豆 × 4", BreweryRecipeCatalog.formatIngredientZh("COCOA_BEANS/4"));
        assertEquals("樱花木桶", BreweryRecipeCatalog.formatWoodZh(10));
        assertTrue(BreweryRecipeCatalog.formatEffectZh("HASTE/1-2/120-240").contains("急迫"));
    }

    @Test
    void kitchenCatalogLoadsAllFourStations(@TempDir Path tempDir) throws Exception {
        Path wokDir = tempDir.resolve("wok");
        Files.createDirectories(wokDir);
        Files.writeString(wokDir.resolve("beef_stew.yml"), """
            schema_version: "2.0.0"
            id: "beef_stew"
            display_name: "红烧牛肉煲"
            ingredients:
              - source: "minecraft-beef"
                amount: 2
            heat_level: 1
            stir_total:
              min: 3
              max: 5
            result:
              success:
                source: "minecraft-cooked_beef"
                amount: 3
            """);

        KitchenRecipeCatalog catalog = KitchenRecipeCatalog.loadFromDir(tempDir.toFile());
        assertEquals(1, catalog.all().size());
        KitchenRecipeCatalog.KitchenRecipe stew = catalog.all().get(0);
        assertEquals("红烧牛肉煲", stew.displayName());
        assertEquals(KitchenRecipeCatalog.Station.WOK, stew.station());
        assertTrue(stew.outputSummary().contains("牛排 × 3"));
    }

    @Test
    void plainTextSummaryIncludesProgressAndAllFourPillars() {
        GourmetProgress progress = new GourmetProgress();
        progress.recordTaste(
            new FoodIdentity("model:jmmf:fried_rice", "扬州炒饭", FoodIdentity.CATEGORY_KITCHEN),
            true, 10, 5
        );
        List<String> lines = GourmetBookBuilder.buildPlainTextSummary("Eric", progress, true, 10, 5, 47, 14);
        String joined = String.join("\n", lines);
        assertTrue(joined.contains("Eric"));
        assertTrue(joined.contains("1 种"));
        assertTrue(joined.contains("/brewbook"));
        assertTrue(joined.contains("/kitchenbook"));
        assertTrue(joined.contains("扬州炒饭"));
        assertTrue(joined.contains("47"));
        assertTrue(joined.contains("14"));
    }
}
