package dev.omachine.updater.core;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Immutable representation of {@code update-feed/latest-index.json} emitted by {@code build-pack.py}.
 */
public record ReleaseIndex(
        int schemaVersion,
        String packVersion,
        String minecraftVersion,
        String fabricLoader,
        String name,
        String releaseUrl,
        String changelogZh,
        String changelogEn,
        UpdaterArtifact updater,
        List<AssetMirror> assetMirrors,
        List<ManagedFile> files,
        List<ManagedConfig> managedConfigs,
        List<String> additiveOptionsResourcePacks,
        List<String> retiredModIds
) {
    public enum ConfigPolicy {
        ALWAYS_SYNC,
        CREATE_IF_MISSING;

        public static ConfigPolicy fromWire(String raw) {
            if ("always_sync".equalsIgnoreCase(raw)) {
                return ALWAYS_SYNC;
            }
            return CREATE_IF_MISSING;
        }
    }

    public record UpdaterArtifact(String filename, String url, String sha256, long size) {}

    public record AssetMirror(String name, String baseUrl, String layout) {
        public String resolveAssetUrl(String algorithm, String hash) {
            if (baseUrl == null || baseUrl.isBlank() || algorithm == null || hash == null || hash.isBlank()) {
                return null;
            }
            String algoLower = algorithm.toLowerCase(Locale.ROOT);
            String lay = layout == null || layout.isBlank() ? "auto" : layout.toLowerCase(Locale.ROOT);
            if (!"auto".equals(lay) && !lay.equals(algoLower)) {
                return null;
            }
            String cleanBase = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
            return cleanBase + "/" + algoLower + "/" + hash.toLowerCase(Locale.ROOT);
        }
    }

    public record ManagedFile(
            String path,
            String url,
            String algorithm,
            String hash,
            long size,
            String category,
            String modId
    ) {}

    public record ManagedConfig(
            String path,
            String url,
            String sha256,
            long size,
            ConfigPolicy policy
    ) {}

    public static ReleaseIndex parse(String rawJson) {
        Map<String, Object> root = MinimalJson.parseObject(rawJson);
        int schema = (int) MinimalJson.asLong(root.get("schema_version"), 1);
        String packVer = MinimalJson.asString(root.get("pack_version"), "0.0.0");
        String mcVer = MinimalJson.asString(root.get("minecraft_version"), "1.21.4");
        String loader = MinimalJson.asString(root.get("fabric_loader"), "0.20.1");
        String name = MinimalJson.asString(root.get("name"), "O-Machine Companion SMP");
        String releaseUrl = MinimalJson.asString(root.get("release_url"), "");
        String changelogZh = MinimalJson.asString(root.get("changelog_zh"), "");
        String changelogEn = MinimalJson.asString(root.get("changelog_en"), "");

        UpdaterArtifact updater = null;
        if (root.get("updater") instanceof Map<?, ?>) {
            Map<String, Object> u = MinimalJson.asObject(root.get("updater"));
            String uUrl = MinimalJson.asString(u.get("url"), "");
            String uSha = MinimalJson.asString(u.get("sha256"), "");
            if (!uUrl.isBlank() && !uSha.isBlank()) {
                updater = new UpdaterArtifact(
                        MinimalJson.asString(u.get("filename"), "om-client-updater.jar"),
                        uUrl,
                        uSha,
                        MinimalJson.asLong(u.get("size"), 0)
                );
            }
        }

        List<AssetMirror> assetMirrors = new ArrayList<>();
        for (Object item : MinimalJson.asArray(root.get("asset_mirrors"))) {
            if (item instanceof Map<?, ?>) {
                Map<String, Object> m = MinimalJson.asObject(item);
                String mBase = MinimalJson.asString(m.get("base_url"), "").trim();
                if (!mBase.isEmpty()) {
                    assetMirrors.add(new AssetMirror(
                            MinimalJson.asString(m.get("name"), "Mirror"),
                            mBase,
                            MinimalJson.asString(m.get("layout"), "auto")
                    ));
                }
            }
        }

        List<ManagedFile> files = new ArrayList<>();
        for (Object item : MinimalJson.asArray(root.get("files"))) {
            Map<String, Object> m = MinimalJson.asObject(item);
            String path = normalizeRelPath(MinimalJson.asString(m.get("path"), ""));
            String url = MinimalJson.asString(m.get("url"), "");
            String alg = MinimalJson.asString(m.get("algorithm"), "sha512").toLowerCase(Locale.ROOT);
            String hash = MinimalJson.asString(m.get("hash"), "");
            long size = MinimalJson.asLong(m.get("size"), 0);
            String category = MinimalJson.asString(m.get("category"), inferCategory(path));
            String modId = MinimalJson.asString(m.get("mod_id"), "");
            if (!path.isEmpty() && !url.isEmpty() && !hash.isEmpty()) {
                files.add(new ManagedFile(path, url, alg, hash, size, category, modId.isEmpty() ? null : modId));
            }
        }

        List<ManagedConfig> configs = new ArrayList<>();
        for (Object item : MinimalJson.asArray(root.get("managed_configs"))) {
            Map<String, Object> m = MinimalJson.asObject(item);
            String path = normalizeRelPath(MinimalJson.asString(m.get("path"), ""));
            String url = MinimalJson.asString(m.get("url"), "");
            String sha = MinimalJson.asString(m.get("sha256"), "");
            long size = MinimalJson.asLong(m.get("size"), 0);
            ConfigPolicy policy = ConfigPolicy.fromWire(MinimalJson.asString(m.get("policy"), "create_if_missing"));
            if (!path.isEmpty() && !url.isEmpty() && !sha.isEmpty()) {
                configs.add(new ManagedConfig(path, url, sha, size, policy));
            }
        }

        List<String> resourcePacks = new ArrayList<>();
        for (Object item : MinimalJson.asArray(root.get("additive_options_resource_packs"))) {
            String pack = MinimalJson.asString(item, "").trim();
            if (!pack.isEmpty()) {
                resourcePacks.add(pack);
            }
        }

        List<String> retiredModIds = new ArrayList<>();
        for (Object item : MinimalJson.asArray(root.get("retired_mod_ids"))) {
            String id = MinimalJson.asString(item, "").trim();
            if (!id.isEmpty()) {
                retiredModIds.add(id);
            }
        }

        return new ReleaseIndex(
                schema,
                packVer,
                mcVer,
                loader,
                name,
                releaseUrl,
                changelogZh,
                changelogEn,
                updater,
                List.copyOf(assetMirrors),
                List.copyOf(files),
                List.copyOf(configs),
                List.copyOf(resourcePacks),
                List.copyOf(retiredModIds)
        );
    }

    public static String normalizeRelPath(String raw) {
        String s = raw.replace('\\', '/').trim();
        while (s.startsWith("/")) {
            s = s.substring(1);
        }
        return s;
    }

    public static String inferCategory(String relPath) {
        String lower = relPath.toLowerCase(Locale.ROOT);
        if (lower.contains("reactivemusic") || lower.contains("music")) {
            return "BGM";
        }
        if (lower.startsWith("mods/")) {
            return "MOD";
        }
        if (lower.startsWith("resourcepacks/")) {
            return "RP";
        }
        if (lower.startsWith("shaderpacks/")) {
            return "SHADER";
        }
        return "CFG";
    }
}
