package dev.omachine.voice;

import de.maxhenkel.voicechat.api.BukkitVoicechatService;
import io.papermc.paper.event.player.AsyncChatEvent;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.command.PluginCommand;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Paper 1.21.4 entrypoint for {@code om-voice-bridge}: bridges configured AI companion chat and
 * private whispers into Simple Voice Chat 3D spatial audio (and 2D walkie-talkie fallback) via
 * DashScope {@code qwen3-tts-flash} SSE streaming.
 */
public final class VoiceBridgePlugin extends JavaPlugin implements Listener {
    private static final Set<String> WHISPER_COMMANDS = Set.of(
        "msg", "tell", "w", "whisper", "m",
        "minecraft:msg", "minecraft:tell", "minecraft:w",
        "essentials:msg", "essentials:tell", "essentials:w", "essentials:whisper", "essentials:m"
    );
    private static final Set<String> REPLY_COMMANDS = Set.of(
        "r", "reply", "essentials:r", "essentials:reply"
    );

    private final ConcurrentHashMap<UUID, UUID> lastWhisperPartner = new ConcurrentHashMap<>();
    private VoiceConfig voiceConfig;
    private DashScopeTtsClient ttsClient;
    private VoiceBridgeService voiceService;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        this.voiceConfig = new VoiceConfig(this);
        VoiceConfig.Snapshot snap = voiceConfig.snapshot();
        this.ttsClient = new DashScopeTtsClient(snap.connectTimeoutMs(), snap.requestTimeoutMs());
        this.voiceService = new VoiceBridgeService(this, voiceConfig, ttsClient);

        BukkitVoicechatService vcService = getServer().getServicesManager().load(BukkitVoicechatService.class);
        if (vcService != null) {
            vcService.registerPlugin(this.voiceService);
            getLogger().info("Registered Simple Voice Chat plugin '" + VoiceBridgeService.PLUGIN_ID + "'.");
        } else {
            getLogger().warning("Simple Voice Chat (voicechat) plugin not found; om-voice-bridge will stay idle until voicechat is installed.");
        }

        PluginCommand cmd = getCommand("om-voice");
        if (cmd != null) {
            VoiceBridgeCommand executor = new VoiceBridgeCommand(this, voiceConfig, ttsClient, voiceService);
            cmd.setExecutor(executor);
            cmd.setTabCompleter(executor);
        }

        getServer().getPluginManager().registerEvents(this, this);
        getLogger().info("om-voice-bridge enabled: " + voiceService.formatStatusSummary());
    }

    @Override
    public void onDisable() {
        if (voiceService != null) {
            voiceService.shutdown();
        }
        lastWhisperPartner.clear();
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onAsyncChat(AsyncChatEvent event) {
        Player speaker = event.getPlayer();
        VoiceConfig.SpeakerSpec spec = voiceConfig.snapshot().findSpeaker(speaker.getName());
        if (spec == null || !spec.enabled()) {
            return;
        }
        String plain = PlainTextComponentSerializer.plainText().serialize(event.message());
        if (plain == null || plain.isBlank()) {
            return;
        }
        // Snapshot Bukkit world/location safely on the server main thread before starting async audio.
        Bukkit.getScheduler().runTask(this, () -> {
            if (speaker.isOnline()) {
                voiceService.enqueuePublicSpeech(speaker, plain);
            }
        });
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onPlayerCommand(PlayerCommandPreprocessEvent event) {
        String raw = event.getMessage();
        if (raw == null || !raw.startsWith("/")) {
            return;
        }
        String body = raw.substring(1).trim();
        int firstSpace = body.indexOf(' ');
        if (firstSpace < 0) {
            return;
        }
        String cmdName = body.substring(0, firstSpace).toLowerCase(Locale.ROOT);
        String rest = body.substring(firstSpace + 1).trim();
        if (rest.isEmpty()) {
            return;
        }

        Player sender = event.getPlayer();
        Player target = null;
        String text = null;

        if (WHISPER_COMMANDS.contains(cmdName)) {
            int secondSpace = rest.indexOf(' ');
            if (secondSpace < 0) {
                return;
            }
            String targetName = rest.substring(0, secondSpace).trim();
            text = rest.substring(secondSpace + 1).trim();
            target = Bukkit.getPlayerExact(targetName);
        } else if (REPLY_COMMANDS.contains(cmdName)) {
            UUID partnerId = lastWhisperPartner.get(sender.getUniqueId());
            if (partnerId != null) {
                target = Bukkit.getPlayer(partnerId);
                text = rest;
            }
        } else {
            return;
        }

        if (target == null || !target.isOnline() || text == null || text.isEmpty()) {
            return;
        }

        // Track conversation partner for all players so `/r` always resolves accurately.
        lastWhisperPartner.put(sender.getUniqueId(), target.getUniqueId());
        lastWhisperPartner.put(target.getUniqueId(), sender.getUniqueId());

        VoiceConfig.SpeakerSpec spec = voiceConfig.snapshot().findSpeaker(sender.getName());
        if (spec != null && spec.enabled()) {
            voiceService.enqueuePrivateWhisper(sender, target, text);
        }
    }

    @EventHandler
    public void onPlayerQuit(PlayerQuitEvent event) {
        UUID id = event.getPlayer().getUniqueId();
        lastWhisperPartner.remove(id);
        voiceService.stopForListener(id);
    }
}
