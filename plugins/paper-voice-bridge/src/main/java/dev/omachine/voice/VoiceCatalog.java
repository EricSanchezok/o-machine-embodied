package dev.omachine.voice;

import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.regex.Pattern;

/**
 * Built-in catalog of DashScope {@code qwen3-tts-flash} voices with bilingual display names and
 * descriptions. Also accepts custom cloned voice IDs matching {@link #CUSTOM_VOICE_ID}.
 */
public final class VoiceCatalog {
    public record VoiceEntry(String id, String chineseName, String description) {
    }

    private static final Pattern CUSTOM_VOICE_ID = Pattern.compile("^[A-Za-z0-9_-]{2,64}$");

    private static final List<VoiceEntry> VOICES = List.of(
        new VoiceEntry("Maia", "四月", "知性与温柔的碰撞（女性 · Emily 默认）"),
        new VoiceEntry("Cherry", "芊悦", "阳光积极、亲切自然（女性）"),
        new VoiceEntry("Serena", "苏瑶", "温柔知性、沉静耐听（女性）"),
        new VoiceEntry("Chelsie", "千雪", "清甜灵动、二次元少女（女性）"),
        new VoiceEntry("Ethan", "晨煦", "阳光活力、标准男声（男性）"),
        new VoiceEntry("Nofish", "不吃鱼", "轻松随性、带点幽默（男性）"),
        new VoiceEntry("Jennifer", "詹妮弗", "电影质感、自然美音（女性）"),
        new VoiceEntry("Ryan", "甜茶", "戏感与节奏张力（男性）"),
        new VoiceEntry("Katerina", "卡捷琳娜", "成熟御姐音色（女性）"),
        new VoiceEntry("Elias", "墨讲师", "清晰叙事与讲解感（男性）"),
        new VoiceEntry("Sunny", "晴儿", "甜美四川方言（女性）"),
        new VoiceEntry("Jada", "阿珍", "生动上海方言（女性）"),
        new VoiceEntry("Dylan", "晓东", "地道北京胡同口音（男性）"),
        new VoiceEntry("Li", "老李", "耐听南京方言（男性）"),
        new VoiceEntry("Marcus", "秦川", "沉稳陕西方言（男性）"),
        new VoiceEntry("Roy", "阿杰", "爽朗闽南口音（男性）"),
        new VoiceEntry("Peter", "李彼得", "幽默天津口音（男性）")
    );

    private VoiceCatalog() {
    }

    public static List<VoiceEntry> all() {
        return VOICES;
    }

    /** Resolves either a canonical voice ID ({@code Maia}) or Chinese alias ({@code 四月}). */
    public static Optional<VoiceEntry> find(String input) {
        if (input == null || input.isBlank()) {
            return Optional.empty();
        }
        String trimmed = input.trim();
        String lower = trimmed.toLowerCase(Locale.ROOT);
        for (VoiceEntry entry : VOICES) {
            if (entry.id().toLowerCase(Locale.ROOT).equals(lower) || entry.chineseName().equals(trimmed)) {
                return Optional.of(entry);
            }
        }
        return Optional.empty();
    }

    /**
     * Resolves an input string to a valid DashScope voice parameter: built-in IDs/Chinese names
     * normalize to their canonical ID (e.g. {@code "四月"} -> {@code "Maia"}), while unknown tokens
     * matching {@code [A-Za-z0-9_-]{2,64}} pass through for future custom cloned voices.
     */
    public static Optional<String> resolveVoiceId(String input) {
        if (input == null || input.isBlank()) {
            return Optional.empty();
        }
        Optional<VoiceEntry> known = find(input);
        if (known.isPresent()) {
            return Optional.of(known.get().id());
        }
        String trimmed = input.trim();
        return CUSTOM_VOICE_ID.matcher(trimmed).matches() ? Optional.of(trimmed) : Optional.empty();
    }

    public static String describe(String voiceId) {
        return find(voiceId)
            .map(v -> v.id() + "（" + v.chineseName() + "）")
            .orElse(voiceId);
    }
}
