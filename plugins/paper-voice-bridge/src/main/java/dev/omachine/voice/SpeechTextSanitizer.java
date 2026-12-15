package dev.omachine.voice;

import java.util.regex.Pattern;

/**
 * Cleans Minecraft chat text into natural spoken prose for TTS while leaving the full text
 * untouched in the in-game chat box.
 */
public final class SpeechTextSanitizer {
    private static final Pattern HEX_COLOR_CODE = Pattern.compile("§x(§[0-9a-fA-F]){6}");
    private static final Pattern LEGACY_COLOR_CODE = Pattern.compile("§[0-9a-fk-orA-FK-OR]");
    private static final Pattern URL_PATTERN = Pattern.compile("https?://\\S+", Pattern.CASE_INSENSITIVE);
    private static final Pattern PAREN_COORDS = Pattern.compile(
        "[\\(（\\[]\\s*(?:[xyzXYZ]\\s*[=:]\\s*)?-?\\d+(?:\\.\\d+)?\\s*[,，\\s]+\\s*(?:[xyzXYZ]\\s*[=:]\\s*)?-?\\d+(?:\\.\\d+)?(?:\\s*[,，\\s]+\\s*(?:[xyzXYZ]\\s*[=:]\\s*)?-?\\d+(?:\\.\\d+)?)?\\s*[\\)）\\]]"
    );
    private static final Pattern LABELED_COORDS = Pattern.compile(
        "\\b[xX]\\s*[=:]\\s*-?\\d+(?:\\.\\d+)?\\s*[,，\\s]+\\s*[yY]\\s*[=:]\\s*-?\\d+(?:\\.\\d+)?\\s*[,，\\s]+\\s*[zZ]\\s*[=:]\\s*-?\\d+(?:\\.\\d+)?"
    );
    private static final Pattern DECORATIVE_SYMBOLS = Pattern.compile("[❖»«✦⚒◈✿♥⛏⚔★☆♪♫•·|*_`]+");
    private static final Pattern REPEATED_TILDE = Pattern.compile("[~～]{2,}");
    private static final Pattern REPEATED_EXCLAIM = Pattern.compile("[!！]{2,}");
    private static final Pattern REPEATED_QUESTION = Pattern.compile("[?？]{2,}");
    private static final Pattern CONTROL_CHARS = Pattern.compile("[\\p{Cc}\\p{Cf}]");
    private static final Pattern MULTI_SPACE = Pattern.compile("\\s+");
    private static final Pattern CJK_GAP = Pattern.compile("([\\u4E00-\\u9FFF，。！？；：、～])\\s+([\\u4E00-\\u9FFF])");
    private static final Pattern EMPTY_PARENS = Pattern.compile("[\\(（\\[]\\s*[\\)）\\]]");
    private static final Pattern HAS_SPEAKABLE_CHAR = Pattern.compile("[\\p{L}\\p{N}]");

    private static final String SENTENCE_BREAKS = "。！？!?；;";
    private static final String CLAUSE_BREAKS = "，,、：:";

    private SpeechTextSanitizer() {
    }

    /**
     * Produces concise, natural spoken text capped around {@code maxSpokenChars}, or returns an
     * empty string if the message contains nothing worth vocalizing.
     */
    public static String sanitize(String raw, int maxSpokenChars) {
        if (raw == null || raw.isBlank()) {
            return "";
        }
        String text = HEX_COLOR_CODE.matcher(raw).replaceAll("");
        text = LEGACY_COLOR_CODE.matcher(text).replaceAll("");
        text = URL_PATTERN.matcher(text).replaceAll(" ");
        text = PAREN_COORDS.matcher(text).replaceAll(" ");
        text = LABELED_COORDS.matcher(text).replaceAll(" ");
        text = DECORATIVE_SYMBOLS.matcher(text).replaceAll(" ");
        text = CONTROL_CHARS.matcher(text).replaceAll(" ");
        text = EMPTY_PARENS.matcher(text).replaceAll(" ");
        text = REPEATED_TILDE.matcher(text).replaceAll("～");
        text = REPEATED_EXCLAIM.matcher(text).replaceAll("！");
        text = REPEATED_QUESTION.matcher(text).replaceAll("？");
        text = MULTI_SPACE.matcher(text).replaceAll(" ").trim();
        text = CJK_GAP.matcher(text).replaceAll("$1$2").trim();

        if (text.isEmpty() || !HAS_SPEAKABLE_CHAR.matcher(text).find()) {
            return "";
        }

        int cap = Math.max(24, maxSpokenChars);
        if (text.codePointCount(0, text.length()) <= cap) {
            return text;
        }
        return truncateAtNaturalBoundary(text, cap);
    }

    private static String truncateAtNaturalBoundary(String text, int maxCodePoints) {
        int hardIdx = text.offsetByCodePoints(0, maxCodePoints);
        int minSearchIdx = text.offsetByCodePoints(0, Math.max(12, maxCodePoints / 2));

        // Prefer ending on a full sentence punctuation mark first.
        for (int i = hardIdx - 1; i >= minSearchIdx; i--) {
            char c = text.charAt(i);
            if (SENTENCE_BREAKS.indexOf(c) >= 0) {
                return text.substring(0, i + 1).trim();
            }
        }
        // Fallback to a clause break so we don't stop mid-phrase.
        for (int i = hardIdx - 1; i >= minSearchIdx; i--) {
            char c = text.charAt(i);
            if (CLAUSE_BREAKS.indexOf(c) >= 0) {
                return text.substring(0, i).trim();
            }
        }
        // Fallback to whitespace for English/mixed text.
        for (int i = hardIdx - 1; i >= minSearchIdx; i--) {
            if (Character.isWhitespace(text.charAt(i))) {
                return text.substring(0, i).trim();
            }
        }
        return text.substring(0, hardIdx).trim();
    }
}
