package dev.omachine.updater.core;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Surgical additive merger for Minecraft's {@code options.txt} {@code resourcePacks:[...]} line.
 *
 * <p>Preserves every other setting (keybinds, FOV, sensitivity, shaders, language, volume) byte-for-byte
 * and writes a one-time {@code options.txt.omachine.bak} backup before the first edit.
 */
public final class OptionsMerger {
    private static final String PREFIX = "resourcePacks:";

    private OptionsMerger() {}

    public static List<String> missingResourcePacks(Path instanceDir, List<String> requiredPacks) {
        if (requiredPacks == null || requiredPacks.isEmpty()) {
            return List.of();
        }
        Path optionsFile = instanceDir.resolve("options.txt");
        if (!Files.isRegularFile(optionsFile)) {
            return List.of();
        }
        try {
            String raw = Files.readString(optionsFile, StandardCharsets.UTF_8);
            for (String line : raw.split("\r?\n", -1)) {
                if (line.startsWith(PREFIX)) {
                    List<String> current = parsePackArray(line.substring(PREFIX.length()).trim());
                    Set<String> present = new LinkedHashSet<>(current);
                    List<String> missing = new ArrayList<>();
                    for (String req : requiredPacks) {
                        if (!present.contains(req)) {
                            missing.add(req);
                        }
                    }
                    return missing;
                }
            }
            return List.copyOf(requiredPacks);
        } catch (Exception ignored) {
            return List.of();
        }
    }

    /**
     * Appends any missing required resource packs into {@code options.txt}. Returns the list of
     * pack IDs actually appended (empty when no modification was needed).
     */
    public static List<String> mergeRequiredResourcePacks(Path instanceDir, List<String> requiredPacks) throws IOException {
        List<String> missing = missingResourcePacks(instanceDir, requiredPacks);
        if (missing.isEmpty()) {
            return List.of();
        }
        Path optionsFile = instanceDir.resolve("options.txt");
        String raw = Files.readString(optionsFile, StandardCharsets.UTF_8);
        String lineSep = raw.contains("\r\n") ? "\r\n" : "\n";
        String[] lines = raw.split("\r?\n", -1);

        boolean replaced = false;
        StringBuilder out = new StringBuilder(raw.length() + 128);
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            if (!replaced && line.startsWith(PREFIX)) {
                List<String> merged = new ArrayList<>(parsePackArray(line.substring(PREFIX.length()).trim()));
                for (String pack : missing) {
                    if (!merged.contains(pack)) {
                        merged.add(pack);
                    }
                }
                out.append(PREFIX).append(formatPackArray(merged));
                replaced = true;
            } else {
                out.append(line);
            }
            if (i + 1 < lines.length) {
                out.append(lineSep);
            }
        }
        if (!replaced) {
            List<String> initial = new ArrayList<>();
            initial.add("vanilla");
            initial.add("fabric");
            initial.addAll(missing);
            if (out.length() > 0 && out.charAt(out.length() - 1) != '\n') {
                out.append(lineSep);
            }
            out.append(PREFIX).append(formatPackArray(initial)).append(lineSep);
        }

        Path backup = instanceDir.resolve("options.txt.omachine.bak");
        if (!Files.exists(backup)) {
            Files.copy(optionsFile, backup, StandardCopyOption.COPY_ATTRIBUTES);
        }
        Path tmp = instanceDir.resolve("options.txt.omachine.tmp");
        Files.writeString(tmp, out.toString(), StandardCharsets.UTF_8);
        try {
            Files.move(tmp, optionsFile, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, optionsFile, StandardCopyOption.REPLACE_EXISTING);
        }
        return missing;
    }

    private static List<String> parsePackArray(String jsonArray) {
        List<String> result = new ArrayList<>();
        try {
            for (Object item : MinimalJson.asArray(MinimalJson.parse(jsonArray))) {
                String s = MinimalJson.asString(item, "");
                if (!s.isEmpty()) {
                    result.add(s);
                }
            }
        } catch (Exception ignored) {
            // Leave existing malformed array untouched by returning empty fallback only if unparseable.
        }
        return result;
    }

    private static String formatPackArray(List<String> packs) {
        StringBuilder sb = new StringBuilder();
        sb.append('[');
        for (int i = 0; i < packs.size(); i++) {
            if (i > 0) {
                sb.append(',');
            }
            MinimalJson.writeQuoted(sb, packs.get(i));
        }
        sb.append(']');
        return sb.toString();
    }
}
