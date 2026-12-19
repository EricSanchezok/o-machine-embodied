package dev.omachine.voice;

import java.util.regex.Pattern;
import java.util.ArrayList;
import java.util.List;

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

    public static String sanitize(String raw) {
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

        return text;
    }

    /** Keep one speaker, recipient and cancellation token across every piece of a message. */
    static List<String> segments(String text, int maxSpokenChars) {
        int cap = Math.max(24, maxSpokenChars);
        List<String> parts = new ArrayList<>();
        int start = 0;
        while (start < text.length()) {
            int end = boundary(text, start, cap);
            parts.add(text.substring(start, end));
            start = end;
        }
        return parts;
    }

    private static int boundary(String text, int start, int cap) {
        int end = start;
        int sentence = -1;
        int clause = -1;
        int space = -1;
        for (int i = 0; i < cap && end < text.length(); i++) {
            int cp = text.codePointAt(end);
            end += Character.charCount(cp);
            if (i < cap / 2) continue;
            if (SENTENCE_BREAKS.indexOf(cp) >= 0 || cp == '.') sentence = end;
            if (CLAUSE_BREAKS.indexOf(cp) >= 0) clause = end;
            if (Character.isWhitespace(cp)) space = end;
        }
        if (end == text.length()) return end;
        if (sentence > 0) return sentence;
        if (clause > 0) return clause;
        return space > 0 ? space : end;
    }
}
