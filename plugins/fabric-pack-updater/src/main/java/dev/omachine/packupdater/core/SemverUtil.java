package dev.omachine.packupdater.core;

/**
 * Semantic version comparison utility supporting standard {@code major.minor.patch} and legacy
 * wildcard tags like {@code 2.3.x}.
 */
public final class SemverUtil {
    private SemverUtil() {}

    public static boolean isNewer(String candidate, String current) {
        if (candidate == null || candidate.isBlank()) {
            return false;
        }
        if (current == null || current.isBlank()) {
            return true;
        }
        return compare(candidate, current) > 0;
    }

    public static int compare(String a, String b) {
        int[] pa = parseTriple(a);
        int[] pb = parseTriple(b);
        for (int i = 0; i < 3; i++) {
            int cmp = Integer.compare(pa[i], pb[i]);
            if (cmp != 0) {
                return cmp;
            }
        }
        return 0;
    }

    private static int[] parseTriple(String raw) {
        if (raw == null) {
            return new int[]{0, 0, 0};
        }
        String clean = raw.trim();
        if (clean.startsWith("v") || clean.startsWith("V")) {
            clean = clean.substring(1);
        }
        int dash = clean.indexOf('-');
        if (dash >= 0) {
            clean = clean.substring(0, dash);
        }
        String[] parts = clean.split("\\.");
        int[] out = new int[]{0, 0, 0};
        for (int i = 0; i < Math.min(3, parts.length); i++) {
            String token = parts[i].trim();
            try {
                out[i] = Integer.parseInt(token);
            } catch (NumberFormatException ignored) {
                out[i] = 0;
            }
        }
        return out;
    }
}
