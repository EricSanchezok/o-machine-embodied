package dev.omachine.voice;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.OptionalDouble;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.TextColor;
import org.bukkit.Bukkit;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.command.TabCompleter;
import org.bukkit.entity.Player;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Two-tier {@code /om-voice} command handler matching {@code om-chat-style} permissions:
 * <ul>
 *   <li>{@code om.voice.self} (default true): {@code voices}, {@code preview}, {@code mute},
 *       {@code radio}, {@code stop}, {@code status}.</li>
 *   <li>{@code om.voice.admin} (default op): {@code set}, {@code rate}, {@code enable}, {@code disable},
 *       {@code test}, {@code reload}, {@code stop all}.</li>
 * </ul>
 */
public final class VoiceBridgeCommand implements CommandExecutor, TabCompleter {
    private static final TextColor ACCENT = TextColor.color(0xE8A8C0);
    private static final TextColor TEXT = TextColor.color(0xE6E9EF);
    private static final TextColor MUTED = TextColor.color(0x9AA3B2);
    private static final TextColor OK = TextColor.color(0x8CD9A8);
    private static final TextColor WARN = TextColor.color(0xF0C674);
    private static final TextColor ERR = TextColor.color(0xE88282);

    private static final List<String> SELF_SUBS = List.of("voices", "preview", "mute", "radio", "stop", "status");
    private static final List<String> ADMIN_SUBS = List.of("set", "rate", "enable", "disable", "test", "reload");
    private static final List<String> SUGGESTED_RATES = List.of("0.8", "0.9", "1.0", "1.1", "1.15", "1.2", "1.3", "1.5");

    private final JavaPlugin plugin;
    private final VoiceConfig config;
    private final DashScopeTtsClient ttsClient;
    private final VoiceBridgeService service;
    private final ConcurrentHashMap<UUID, Long> lastPreviewAtMs = new ConcurrentHashMap<>();

    public VoiceBridgeCommand(
        JavaPlugin plugin,
        VoiceConfig config,
        DashScopeTtsClient ttsClient,
        VoiceBridgeService service
    ) {
        this.plugin = plugin;
        this.config = config;
        this.ttsClient = ttsClient;
        this.service = service;
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (args.length == 0) {
            sendUsage(sender);
            return true;
        }
        String sub = args[0].toLowerCase(Locale.ROOT);
        switch (sub) {
            case "voices" -> handleVoices(sender);
            case "preview" -> handlePreview(sender, args);
            case "mute" -> handleMute(sender);
            case "radio" -> handleRadio(sender, args);
            case "stop" -> handleStop(sender, args);
            case "status" -> handleStatus(sender);
            case "set" -> handleSet(sender, args);
            case "rate" -> handleRate(sender, args);
            case "enable" -> handleToggleSpeaker(sender, args, true);
            case "disable" -> handleToggleSpeaker(sender, args, false);
            case "test" -> handleTest(sender, args);
            case "reload" -> handleReload(sender);
            default -> sendUsage(sender);
        }
        return true;
    }

    private void handleVoices(CommandSender sender) {
        sender.sendMessage(prefix().append(Component.text("可用音色列表（支持填英文 ID 或中文名）：", TEXT)));
        for (VoiceCatalog.VoiceEntry v : VoiceCatalog.all()) {
            sender.sendMessage(
                Component.text("  " + v.id(), ACCENT)
                    .append(Component.text(" (" + v.chineseName() + ") ", TEXT))
                    .append(Component.text("— " + v.description(), MUTED))
            );
        }
    }

    private void handlePreview(CommandSender sender, String[] args) {
        if (!(sender instanceof Player player)) {
            sender.sendMessage(prefix().append(Component.text("preview 仅支持游戏内玩家试听，控制台请使用 /om-voice test。", WARN)));
            return;
        }
        if (args.length < 2) {
            sender.sendMessage(prefix().append(Component.text("用法：/om-voice preview <音色ID或中文名> [语速 0.5~2.0]（如 Maia 1.15）", WARN)));
            return;
        }
        Optional<String> voiceOpt = VoiceCatalog.resolveVoiceId(args[1]);
        if (voiceOpt.isEmpty()) {
            sender.sendMessage(prefix().append(Component.text("无效音色名：" + args[1] + "，输入 /om-voice voices 查看列表。", ERR)));
            return;
        }
        double speechRate = VoiceConfig.DEFAULT_SPEECH_RATE;
        if (args.length >= 3) {
            OptionalDouble parsedRate = VoiceConfig.parseSpeechRate(args[2]);
            if (parsedRate.isEmpty()) {
                sender.sendMessage(prefix().append(Component.text("语速必须在 0.5 ~ 2.0 之间（如 1.0 / 1.15 / 1.3）。", ERR)));
                return;
            }
            speechRate = parsedRate.getAsDouble();
        }
        VoiceConfig.Snapshot snap = config.snapshot();
        if (snap.resolveApiKey().isEmpty()) {
            sender.sendMessage(prefix().append(Component.text("服务端尚未配置 " + snap.apiKeyEnv() + " 环境变量。", ERR)));
            return;
        }
        if (!service.isVoicechatReady()) {
            sender.sendMessage(prefix().append(Component.text("Simple Voice Chat 服务端尚未就绪。", ERR)));
            return;
        }
        long now = System.currentTimeMillis();
        long cooldownMs = snap.previewCooldownSeconds() * 1000L;
        if (!sender.hasPermission("om.voice.admin") && cooldownMs > 0) {
            Long prev = lastPreviewAtMs.get(player.getUniqueId());
            if (prev != null && now - prev < cooldownMs) {
                long remain = Math.max(1, (cooldownMs - (now - prev) + 999) / 1000);
                sender.sendMessage(prefix().append(Component.text("试听冷却中，请 " + remain + " 秒后再试。", WARN)));
                return;
            }
        }
        lastPreviewAtMs.put(player.getUniqueId(), now);

        String voiceId = voiceOpt.get();
        String label = VoiceCatalog.describe(voiceId);
        String rateLabel = VoiceConfig.formatSpeechRate(speechRate) + "x";
        String sample = "你好，这是" + VoiceCatalog.find(voiceId).map(VoiceCatalog.VoiceEntry::chineseName).orElse(voiceId) + "的声音，一起去冒险吧！";
        service.enqueuePersonalPreview(player, voiceId, speechRate, sample);
        sender.sendMessage(prefix().append(Component.text("正在为你试听音色 " + label + " @" + rateLabel + "（仅你自己可听见）。", OK)));
    }

    private void handleMute(CommandSender sender) {
        if (!(sender instanceof Player player)) {
            sender.sendMessage(prefix().append(Component.text("mute 仅限玩家个人切换。", WARN)));
            return;
        }
        boolean nowMuted = config.toggleMute(player.getUniqueId());
        if (nowMuted) {
            service.stopForListener(player.getUniqueId());
            sender.sendMessage(prefix().append(Component.text("已为你个人静音 AI 伙伴语音（再次输入 /om-voice mute 恢复）。", WARN)));
        } else {
            sender.sendMessage(prefix().append(Component.text("已恢复收听 AI 伙伴 3D 语音。", OK)));
        }
    }

    private void handleRadio(CommandSender sender, String[] args) {
        if (!(sender instanceof Player player)) {
            sender.sendMessage(prefix().append(Component.text("radio 仅限玩家个人切换。", WARN)));
            return;
        }
        VoiceConfig.Snapshot snap = config.snapshot();
        boolean current = snap.isRadioEnabled(player.getUniqueId());
        boolean next;
        if (args.length >= 2) {
            String v = args[1].toLowerCase(Locale.ROOT);
            if ("on".equals(v) || "true".equals(v)) {
                next = true;
            } else if ("off".equals(v) || "false".equals(v)) {
                next = false;
            } else {
                sender.sendMessage(prefix().append(Component.text("用法：/om-voice radio <on|off>", WARN)));
                return;
            }
        } else {
            next = !current;
        }
        config.setRadioEnabled(player.getUniqueId(), next);
        sender.sendMessage(prefix().append(Component.text(
            next
                ? "已开启 48 格外 / 跨维度 2D 对讲机兜底。"
                : "已关闭远距对讲机（仅在 48 格内收听 3D 空间语音）。",
            next ? OK : MUTED
        )));
    }

    private void handleStop(CommandSender sender, String[] args) {
        if (args.length >= 2 && "all".equalsIgnoreCase(args[1])) {
            if (!requireAdmin(sender)) {
                return;
            }
            int n = service.stopAll();
            sender.sendMessage(prefix().append(Component.text("已停止全部正在播报的语音流（" + n + " 路）。", OK)));
            return;
        }
        if (sender instanceof Player player) {
            service.stopForListener(player.getUniqueId());
            sender.sendMessage(prefix().append(Component.text("已跳过当前正在收听的语音。", OK)));
        } else {
            int n = service.stopAll();
            sender.sendMessage(prefix().append(Component.text("已停止全部语音流（" + n + " 路）。", OK)));
        }
    }

    private void handleStatus(CommandSender sender) {
        sender.sendMessage(prefix().append(Component.text(service.formatStatusSummary(), TEXT)));
        if (sender instanceof Player player) {
            VoiceConfig.Snapshot snap = config.snapshot();
            sender.sendMessage(prefix().append(Component.text(
                "你的个人状态：静音=" + (snap.isMuted(player.getUniqueId()) ? "是" : "否")
                    + " | 远距对讲机=" + (snap.isRadioEnabled(player.getUniqueId()) ? "开" : "关"),
                MUTED
            )));
        }
    }

    private void handleSet(CommandSender sender, String[] args) {
        if (!requireAdmin(sender)) {
            return;
        }
        if (args.length < 3) {
            sender.sendMessage(prefix().append(Component.text("用法：/om-voice set <角色名> <音色ID或中文名> [语速 0.5~2.0]（如 /om-voice set Emily Maia 1.15）", WARN)));
            return;
        }
        String targetName = args[1].trim();
        Optional<String> voiceOpt = VoiceCatalog.resolveVoiceId(args[2]);
        if (voiceOpt.isEmpty()) {
            sender.sendMessage(prefix().append(Component.text("无效音色：" + args[2] + "，输入 /om-voice voices 查看列表。", ERR)));
            return;
        }
        Double optionalRate = null;
        if (args.length >= 4) {
            OptionalDouble parsedRate = VoiceConfig.parseSpeechRate(args[3]);
            if (parsedRate.isEmpty()) {
                sender.sendMessage(prefix().append(Component.text("语速必须在 0.5 ~ 2.0 之间（如 1.0 / 1.15 / 1.3）。", ERR)));
                return;
            }
            optionalRate = parsedRate.getAsDouble();
        }
        VoiceConfig.SpeakerSpec updated = config.setSpeakerVoice(targetName, voiceOpt.get(), optionalRate);
        sender.sendMessage(prefix().append(Component.text(
            "已将 " + updated.canonicalName() + " 的音色设为 " + VoiceCatalog.describe(updated.voice())
                + " @" + VoiceConfig.formatSpeechRate(updated.speechRate()) + "x"
                + "（状态：" + (updated.enabled() ? "已启用" : "已关闭") + "）。",
            OK
        )));
    }

    private void handleRate(CommandSender sender, String[] args) {
        if (!requireAdmin(sender)) {
            return;
        }
        if (args.length < 3) {
            sender.sendMessage(prefix().append(Component.text("用法：/om-voice rate <角色名> <0.5~2.0>（如 /om-voice rate Emily 1.15）", WARN)));
            return;
        }
        OptionalDouble parsedRate = VoiceConfig.parseSpeechRate(args[2]);
        if (parsedRate.isEmpty()) {
            sender.sendMessage(prefix().append(Component.text("语速必须在 0.5 ~ 2.0 之间（如 1.0 / 1.15 / 1.3）。", ERR)));
            return;
        }
        VoiceConfig.SpeakerSpec updated = config.setSpeakerSpeechRate(args[1].trim(), parsedRate.getAsDouble());
        sender.sendMessage(prefix().append(Component.text(
            "已将 " + updated.canonicalName() + " 的语速设为 " + VoiceConfig.formatSpeechRate(updated.speechRate()) + "x"
                + "（音色：" + VoiceCatalog.describe(updated.voice())
                + "，状态：" + (updated.enabled() ? "已启用" : "已关闭") + "）。",
            OK
        )));
    }

    private void handleToggleSpeaker(CommandSender sender, String[] args, boolean enabled) {
        if (!requireAdmin(sender)) {
            return;
        }
        if (args.length < 2) {
            sender.sendMessage(prefix().append(Component.text("用法：/om-voice " + (enabled ? "enable" : "disable") + " <角色名>", WARN)));
            return;
        }
        VoiceConfig.SpeakerSpec updated = config.setSpeakerEnabled(args[1].trim(), enabled);
        sender.sendMessage(prefix().append(Component.text(
            (enabled ? "已开启 " : "已关闭 ") + updated.canonicalName() + " 的 3D 语音播报（音色："
                + VoiceCatalog.describe(updated.voice())
                + " @" + VoiceConfig.formatSpeechRate(updated.speechRate()) + "x）。",
            enabled ? OK : WARN
        )));
    }

    private void handleTest(CommandSender sender, String[] args) {
        if (!requireAdmin(sender)) {
            return;
        }
        VoiceConfig.Snapshot snap = config.snapshot();
        String apiKey = snap.resolveApiKey();
        if (apiKey.isEmpty()) {
            sender.sendMessage(prefix().append(Component.text("缺少环境变量 " + snap.apiKeyEnv() + "，无法测试百炼 TTS。", ERR)));
            return;
        }
        VoiceConfig.SpeakerSpec emily = snap.findSpeaker("Emily");
        String voice = emily != null ? emily.voice() : "Maia";
        double speechRate = emily != null ? emily.speechRate() : VoiceConfig.DEFAULT_EMILY_SPEECH_RATE;
        String sampleText = args.length >= 2
            ? String.join(" ", java.util.Arrays.copyOfRange(args, 1, args.length))
            : "你好，我是四月，三维空间语音系统已连接正常。";

        sender.sendMessage(prefix().append(Component.text(
            "正在测试百炼 " + snap.model() + "（音色 " + VoiceCatalog.describe(voice)
                + " @" + VoiceConfig.formatSpeechRate(speechRate) + "x）...",
            MUTED
        )));

        Bukkit.getScheduler().runTaskAsynchronously(plugin, () -> {
            try {
                Pcm24kTo48kResampler resampler = new Pcm24kTo48kResampler();
                int[] frameCount = new int[1];
                DashScopeTtsClient.SynthesisStats stats = ttsClient.streamPcm24k(
                    snap.endpoint(),
                    apiKey,
                    snap.model(),
                    voice,
                    snap.languageType(),
                    speechRate,
                    sampleText,
                    new java.util.concurrent.atomic.AtomicBoolean(false),
                    chunk -> resampler.feed24kPcmLe(chunk, f -> frameCount[0]++)
                );
                resampler.finish(f -> frameCount[0]++);
                double audioSec = resampler.getOutputSampleCount() / (double) Pcm24kTo48kResampler.OUTPUT_SAMPLE_RATE;
                String summary = String.format(
                    Locale.ROOT,
                    "✔ 流式 TTS 测试成功：首包 %dms，总耗时 %dms，%d 块（%.2fs / %d 帧 @ 48kHz，WAV头=%s），SVC=%s。",
                    stats.ttfbMs(),
                    stats.totalMs(),
                    stats.chunks(),
                    audioSec,
                    frameCount[0],
                    resampler.wasWavHeaderStripped() ? "已剥离" : "无",
                    service.isVoicechatReady() ? "已连接" : "未连接"
                );
                Bukkit.getScheduler().runTask(plugin, () -> {
                    sender.sendMessage(prefix().append(Component.text(summary, OK)));
                    if (sender instanceof Player player && service.isVoicechatReady()) {
                        service.enqueuePersonalPreview(player, voice, speechRate, sampleText);
                    }
                });
            } catch (DashScopeTtsClient.TtsException e) {
                Bukkit.getScheduler().runTask(plugin, () ->
                    sender.sendMessage(prefix().append(Component.text("✖ TTS 测试失败：" + e.getMessage(), ERR)))
                );
            }
        });
    }

    private void handleReload(CommandSender sender) {
        if (!requireAdmin(sender)) {
            return;
        }
        config.reload();
        sender.sendMessage(prefix().append(Component.text("配置已热重载：" + service.formatStatusSummary(), OK)));
    }

    private boolean requireAdmin(CommandSender sender) {
        if (sender.hasPermission("om.voice.admin")) {
            return true;
        }
        sender.sendMessage(prefix().append(Component.text("此操作仅限 OP 管理员或服务器控制台执行。", ERR)));
        return false;
    }

    private void sendUsage(CommandSender sender) {
        sender.sendMessage(prefix().append(Component.text("个人指令：/om-voice voices | preview <音色> [语速] | mute | radio <on|off> | stop | status", TEXT)));
        if (sender.hasPermission("om.voice.admin")) {
            sender.sendMessage(prefix().append(Component.text("管理指令：/om-voice set <名> <音色> [语速] | rate <名> <0.5~2.0> | enable <名> | disable <名> | test [文本] | reload", MUTED)));
        }
    }

    private Component prefix() {
        return Component.text("[语音] ", ACCENT);
    }

    @Override
    public List<String> onTabComplete(CommandSender sender, Command command, String alias, String[] args) {
        if (args.length == 1) {
            List<String> opts = new ArrayList<>(SELF_SUBS);
            if (sender.hasPermission("om.voice.admin")) {
                opts.addAll(ADMIN_SUBS);
            }
            return filterPrefix(opts, args[0]);
        }
        String sub = args[0].toLowerCase(Locale.ROOT);
        if (args.length == 2) {
            return switch (sub) {
                case "preview" -> filterPrefix(voiceIds(), args[1]);
                case "radio" -> filterPrefix(List.of("on", "off"), args[1]);
                case "stop" -> sender.hasPermission("om.voice.admin") ? filterPrefix(List.of("all"), args[1]) : List.of();
                case "set", "rate", "enable", "disable" -> sender.hasPermission("om.voice.admin")
                    ? filterPrefix(knownAndOnlineNames(), args[1])
                    : List.of();
                default -> List.of();
            };
        }
        if (args.length == 3) {
            if ("preview".equals(sub)) {
                return filterPrefix(SUGGESTED_RATES, args[2]);
            }
            if ("set".equals(sub) && sender.hasPermission("om.voice.admin")) {
                return filterPrefix(voiceIds(), args[2]);
            }
            if ("rate".equals(sub) && sender.hasPermission("om.voice.admin")) {
                return filterPrefix(SUGGESTED_RATES, args[2]);
            }
        }
        if (args.length == 4 && "set".equals(sub) && sender.hasPermission("om.voice.admin")) {
            return filterPrefix(SUGGESTED_RATES, args[3]);
        }
        return List.of();
    }

    private List<String> voiceIds() {
        List<String> ids = new ArrayList<>();
        for (VoiceCatalog.VoiceEntry v : VoiceCatalog.all()) {
            ids.add(v.id());
        }
        return ids;
    }

    private List<String> knownAndOnlineNames() {
        List<String> names = new ArrayList<>();
        for (VoiceConfig.SpeakerSpec sp : config.snapshot().speakersByLowerName().values()) {
            names.add(sp.canonicalName());
        }
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (!names.contains(p.getName())) {
                names.add(p.getName());
            }
        }
        return names;
    }

    private static List<String> filterPrefix(List<String> options, String prefix) {
        String lower = prefix == null ? "" : prefix.toLowerCase(Locale.ROOT);
        List<String> out = new ArrayList<>();
        for (String opt : options) {
            if (opt.toLowerCase(Locale.ROOT).startsWith(lower)) {
                out.add(opt);
            }
        }
        return out;
    }
}
