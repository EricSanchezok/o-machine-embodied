package dev.omachine.updater.core;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Locale;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Cryptographic file hashing and Fabric mod metadata helpers.
 */
public final class HashUtil {
    private HashUtil() {}

    public static String digestHex(Path file, String algorithm) throws IOException {
        String jcaAlg = switch (algorithm.toLowerCase(Locale.ROOT)) {
            case "sha512", "sha-512" -> "SHA-512";
            case "sha256", "sha-256" -> "SHA-256";
            case "sha1", "sha-1" -> "SHA-1";
            default -> throw new IllegalArgumentException("Unsupported digest algorithm: " + algorithm);
        };
        try {
            MessageDigest md = MessageDigest.getInstance(jcaAlg);
            byte[] buf = new byte[65536];
            try (InputStream in = Files.newInputStream(file)) {
                int read;
                while ((read = in.read(buf)) > 0) {
                    md.update(buf, 0, read);
                }
            }
            return HexFormat.of().formatHex(md.digest());
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("Missing standard JCA algorithm: " + jcaAlg, e);
        }
    }

    public static boolean matchesHash(Path file, String algorithm, String expectedHex) {
        if (!Files.isRegularFile(file) || expectedHex == null || expectedHex.isBlank()) {
            return false;
        }
        try {
            return digestHex(file, algorithm).equalsIgnoreCase(expectedHex.trim());
        } catch (IOException e) {
            return false;
        }
    }

    /**
     * Reads the top-level Fabric mod ID from {@code fabric.mod.json} inside a JAR, or returns null
     * if the file is not a valid Fabric mod archive.
     */
    public static String extractFabricModId(Path jarPath) {
        if (!Files.isRegularFile(jarPath) || !jarPath.getFileName().toString().toLowerCase(Locale.ROOT).endsWith(".jar")) {
            return null;
        }
        try (ZipFile zip = new ZipFile(jarPath.toFile())) {
            ZipEntry entry = zip.getEntry("fabric.mod.json");
            if (entry == null) {
                return null;
            }
            try (InputStream in = zip.getInputStream(entry)) {
                String raw = new String(in.readAllBytes(), StandardCharsets.UTF_8);
                Map<String, Object> obj = MinimalJson.parseObject(raw);
                String id = MinimalJson.asString(obj.get("id"), "").trim();
                return id.isEmpty() ? null : id;
            }
        } catch (Exception ignored) {
            return null;
        }
    }
}
