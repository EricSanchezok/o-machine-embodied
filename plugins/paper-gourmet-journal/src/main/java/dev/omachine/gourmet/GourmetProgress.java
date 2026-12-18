package dev.omachine.gourmet;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Pure per-player tasting record and milestone bonus-heart calculator.
 */
public final class GourmetProgress {

    public record TastedEntry(String canonicalId, String displayName, String category) {
        public TastedEntry {
            Objects.requireNonNull(canonicalId, "canonicalId");
            Objects.requireNonNull(displayName, "displayName");
            Objects.requireNonNull(category, "category");
        }
    }

    public record TasteOutcome(
        boolean isNew,
        int totalUnique,
        int previousBonusHearts,
        int currentBonusHearts,
        int foodsUntilNextHeart
    ) {
        public boolean unlockedNewHeart() {
            return currentBonusHearts > previousBonusHearts;
        }
    }

    private final Map<String, TastedEntry> tasted = new LinkedHashMap<>();

    public void loadEntry(String canonicalId, String displayName, String category) {
        if (canonicalId == null || canonicalId.isBlank()) {
            return;
        }
        String label = (displayName == null || displayName.isBlank()) ? canonicalId : displayName;
        String cat = (category == null || category.isBlank()) ? FoodIdentity.CATEGORY_VANILLA : category;
        tasted.putIfAbsent(canonicalId, new TastedEntry(canonicalId, label, cat));
    }

    public TasteOutcome recordTaste(
        FoodIdentity identity,
        boolean rewardsEnabled,
        int foodsPerHeart,
        int maxBonusHearts
    ) {
        Objects.requireNonNull(identity, "identity");
        int prevCount = tasted.size();
        int prevHearts = calculateBonusHearts(prevCount, rewardsEnabled, foodsPerHeart, maxBonusHearts);
        boolean isNew = !tasted.containsKey(identity.canonicalId());
        if (isNew) {
            tasted.put(
                identity.canonicalId(),
                new TastedEntry(identity.canonicalId(), identity.displayName(), identity.category())
            );
        }
        int newCount = tasted.size();
        int newHearts = calculateBonusHearts(newCount, rewardsEnabled, foodsPerHeart, maxBonusHearts);
        int untilNext = foodsUntilNextHeart(newCount, rewardsEnabled, foodsPerHeart, maxBonusHearts);
        return new TasteOutcome(isNew, newCount, prevHearts, newHearts, untilNext);
    }

    public int totalUnique() {
        return tasted.size();
    }

    public Map<String, TastedEntry> entries() {
        return Collections.unmodifiableMap(tasted);
    }

    public static int calculateBonusHearts(
        int uniqueCount,
        boolean rewardsEnabled,
        int foodsPerHeart,
        int maxBonusHearts
    ) {
        if (!rewardsEnabled || uniqueCount <= 0 || foodsPerHeart <= 0 || maxBonusHearts <= 0) {
            return 0;
        }
        return Math.min(maxBonusHearts, uniqueCount / foodsPerHeart);
    }

    public static int foodsUntilNextHeart(
        int uniqueCount,
        boolean rewardsEnabled,
        int foodsPerHeart,
        int maxBonusHearts
    ) {
        if (!rewardsEnabled || foodsPerHeart <= 0 || maxBonusHearts <= 0) {
            return 0;
        }
        int currentHearts = calculateBonusHearts(uniqueCount, true, foodsPerHeart, maxBonusHearts);
        if (currentHearts >= maxBonusHearts) {
            return 0;
        }
        int nextMilestone = (currentHearts + 1) * foodsPerHeart;
        return Math.max(0, nextMilestone - Math.max(0, uniqueCount));
    }
}
