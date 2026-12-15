package dev.omachine.bubble;

import java.util.HashSet;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.minimessage.MiniMessage;
import org.bukkit.Bukkit;
import org.bukkit.Color;
import org.bukkit.Location;
import org.bukkit.entity.Display;
import org.bukkit.entity.Player;
import org.bukkit.entity.TextDisplay;
import org.bukkit.scheduler.BukkitTask;
import org.bukkit.util.Transformation;
import org.joml.AxisAngle4f;
import org.joml.Vector3f;

/**
 * Renders per-player 3D overhead thought bubbles and ambient status capsules using Paper 1.21.4
 * native {@link TextDisplay} entities with GPU-interpolated spring pop-in, smooth morphing,
 * sinusoidal levitation, comic thought-dot tails, sneak-aware height, owner self-hiding, and
 * zero-leak cleanup.
 */
public final class BubbleManager {
    private static final MiniMessage MM = MiniMessage.miniMessage();
    private static final Display.Brightness FULL_BRIGHT = new Display.Brightness(15, 15);
    private static final AxisAngle4f IDENTITY_ROT = new AxisAngle4f(0f, 0f, 0f, 1f);
    private static final Color TRANSPARENT_BG = Color.fromARGB(0, 0, 0, 0);
    private static final Component TAIL_COMPONENT =
        MM.deserialize("<#94A3B8>•\n  <#64748B>·");
    private static final String[] PULSE_FRAMES = {" <#64748B>·", " <#64748B>··", " <#64748B>···"};

    private static final int TICK_PERIOD = 2; // 10 Hz server tracking, 60/120 FPS client interpolation
    private static final int INTERP_TICKS = 4;
    private static final int FADEOUT_TICKS = 6;
    private static final int MAX_TITLE_CHARS = 26;
    private static final int MAX_DETAIL_CHARS = 30;

    public enum Stage {
        THINKING(Color.fromARGB(0xBE, 0x0F, 0x17, 0x2A), "<gradient:#7DD3FC:#C4B5FD>✦ %s</gradient>", false),
        OBSERVE(Color.fromARGB(0xBE, 0x18, 0x14, 0x0D), "<gradient:#FDE68A:#F59E0B>◈ %s</gradient>", false),
        SCRIPT(Color.fromARGB(0xBE, 0x0B, 0x1B, 0x1A), "<gradient:#6EE7B7:#14B8A6>⌘ %s</gradient>", false),
        DESIGN(Color.fromARGB(0xBE, 0x17, 0x11, 0x26), "<gradient:#E9D5FF:#A78BFA>❖ %s</gradient>", false),
        ACT(Color.fromARGB(0xBE, 0x1E, 0x14, 0x0F), "<gradient:#FED7AA:#FB923C>⚒ %s</gradient>", false),
        RESPOND(Color.fromARGB(0xBE, 0x1E, 0x11, 0x1D), "<gradient:#FBCFE8:#F472B6>✎ %s</gradient>", false),
        AMBIENT(Color.fromARGB(0x8E, 0x0F, 0x17, 0x2A), "<#CBD5E1>%s</#CBD5E1>", true);

        final Color background;
        final String headerTemplate;
        final boolean ambient;

        Stage(Color background, String headerTemplate, boolean ambient) {
            this.background = background;
            this.headerTemplate = headerTemplate;
            this.ambient = ambient;
        }

        static Stage parse(String raw) {
            if (raw == null) return THINKING;
            return switch (raw.toLowerCase(Locale.ROOT)) {
                case "observe" -> OBSERVE;
                case "script" -> SCRIPT;
                case "design" -> DESIGN;
                case "act" -> ACT;
                case "respond" -> RESPOND;
                case "ambient" -> AMBIENT;
                default -> THINKING;
            };
        }
    }

    private static final class BubbleEntry {
        final UUID ownerId;
        TextDisplay card;
        TextDisplay tail;
        Stage stage;
        String title;
        String detail;
        long createdAtMs;
        long updatedAtMs;
        long expiresAtMs;
        long tickCounter;
        boolean poppedIn;
        boolean fadingOut;
        int fadeTicksLeft;
        int lastPulseIdx = -1;
        long lastRenderedSec = -1;

        BubbleEntry(UUID ownerId, Stage stage, String title, String detail, long nowMs, long ttlMs) {
            this.ownerId = ownerId;
            this.stage = stage;
            this.title = title;
            this.detail = detail;
            this.createdAtMs = nowMs;
            this.updatedAtMs = nowMs;
            this.expiresAtMs = nowMs + ttlMs;
        }
    }

    private final ThoughtBubblePlugin plugin;
    private final Map<UUID, BubbleEntry> active = new ConcurrentHashMap<>();
    private final Set<UUID> hiddenViewers = new HashSet<>();
    private BukkitTask loopTask;

    public BubbleManager(ThoughtBubblePlugin plugin) {
        this.plugin = plugin;
    }

    public void start() {
        this.loopTask = Bukkit.getScheduler().runTaskTimer(plugin, this::tickAll, TICK_PERIOD, TICK_PERIOD);
    }

    public void shutdown() {
        if (loopTask != null) {
            loopTask.cancel();
            loopTask = null;
        }
        for (BubbleEntry entry : active.values()) {
            destroyEntities(entry);
        }
        active.clear();
        hiddenViewers.clear();
    }

    public void setBubble(Player player, Stage stage, String rawTitle, String rawDetail) {
        String title = clampText(rawTitle, MAX_TITLE_CHARS);
        String detail = rawDetail == null ? null : clampText(rawDetail, MAX_DETAIL_CHARS);
        if (title.isEmpty()) {
            fadeOut(player.getUniqueId());
            return;
        }

        long now = System.currentTimeMillis();
        long ttlMs = (stage.ambient
            ? plugin.getConfig().getLong("ambient-ttl-seconds", 14L)
            : plugin.getConfig().getLong("brain-ttl-seconds", 18L)) * 1000L;

        BubbleEntry entry = active.get(player.getUniqueId());
        if (entry == null || entry.card == null || !entry.card.isValid()) {
            if (entry != null) {
                destroyEntities(entry);
            }
            entry = new BubbleEntry(player.getUniqueId(), stage, title, detail, now, ttlMs);
            spawnEntities(player, entry);
            active.put(player.getUniqueId(), entry);
            return;
        }

        boolean stageChanged = entry.stage != stage;
        boolean wasAmbient = entry.stage.ambient;
        boolean wasFading = entry.fadingOut;
        if (wasAmbient && !stage.ambient) {
            entry.createdAtMs = now;
        }
        entry.stage = stage;
        entry.title = title;
        entry.detail = detail;
        entry.updatedAtMs = now;
        entry.expiresAtMs = now + ttlMs;
        entry.fadingOut = false;
        entry.fadeTicksLeft = 0;
        entry.lastPulseIdx = -1;
        entry.lastRenderedSec = -1;

        entry.card.setBackgroundColor(stage.background);
        entry.card.text(renderCardComponent(entry, now));

        // Manage comic thought-dot tail when morphing between Brain and Ambient modes.
        if (stage.ambient) {
            if (entry.tail != null) {
                entry.tail.remove();
                entry.tail = null;
            }
        } else if (entry.tail == null || !entry.tail.isValid()) {
            entry.tail = spawnTail(player, entry);
        }

        if (stageChanged || wasFading) {
            float targetScale = targetScale(stage);
            applyCardTransform(entry.card, 0f, targetScale, 255, INTERP_TICKS);
            if (entry.tail != null && entry.tail.isValid()) {
                applyCardTransform(entry.tail, 0f, 0.44f, 235, INTERP_TICKS);
            }
            entry.poppedIn = true;
        }
    }

    public void fadeOut(UUID ownerId) {
        BubbleEntry entry = active.get(ownerId);
        if (entry == null || entry.fadingOut) return;
        entry.fadingOut = true;
        entry.fadeTicksLeft = FADEOUT_TICKS;
        if (entry.card != null && entry.card.isValid()) {
            applyCardTransform(entry.card, 0.12f, 0.08f, 32, INTERP_TICKS);
        }
        if (entry.tail != null && entry.tail.isValid()) {
            applyCardTransform(entry.tail, 0.06f, 0.05f, 32, INTERP_TICKS);
        }
    }

    public void removeImmediate(UUID ownerId) {
        BubbleEntry entry = active.remove(ownerId);
        if (entry != null) {
            destroyEntities(entry);
        }
    }

    public void handleWorldChange(Player player) {
        BubbleEntry entry = active.get(player.getUniqueId());
        if (entry == null) return;
        destroyEntities(entry);
        if (!entry.fadingOut) {
            spawnEntities(player, entry);
        } else {
            active.remove(player.getUniqueId());
        }
    }

    public void reapplyOwnerVisibility(Player player) {
        BubbleEntry entry = active.get(player.getUniqueId());
        if (entry == null) return;
        hideFromOwner(player, entry);
    }

    public void syncViewerVisibility(Player viewer) {
        if (!hiddenViewers.contains(viewer.getUniqueId())) return;
        for (BubbleEntry entry : active.values()) {
            hideFromViewer(viewer, entry);
        }
    }

    public boolean toggleViewerVisibility(Player viewer) {
        UUID id = viewer.getUniqueId();
        boolean nowHidden = hiddenViewers.add(id);
        if (!nowHidden) {
            hiddenViewers.remove(id);
            for (BubbleEntry entry : active.values()) {
                if (!entry.ownerId.equals(id)) {
                    showToViewer(viewer, entry);
                }
            }
            return true;
        }
        for (BubbleEntry entry : active.values()) {
            hideFromViewer(viewer, entry);
        }
        return false;
    }

    private void tickAll() {
        long now = System.currentTimeMillis();
        Iterator<Map.Entry<UUID, BubbleEntry>> it = active.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<UUID, BubbleEntry> mapEntry = it.next();
            BubbleEntry entry = mapEntry.getValue();
            Player player = Bukkit.getPlayer(entry.ownerId);

            if (player == null || !player.isOnline() || player.isDead()) {
                destroyEntities(entry);
                it.remove();
                continue;
            }

            if (entry.fadingOut) {
                entry.fadeTicksLeft -= TICK_PERIOD;
                if (entry.fadeTicksLeft <= 0) {
                    destroyEntities(entry);
                    it.remove();
                }
                continue;
            }

            if (now >= entry.expiresAtMs) {
                fadeOut(entry.ownerId);
                continue;
            }

            if (entry.card == null || !entry.card.isValid() || !entry.card.getWorld().equals(player.getWorld())) {
                destroyEntities(entry);
                spawnEntities(player, entry);
                continue;
            }

            entry.tickCounter++;

            // Trigger smooth pop-in on the tick right after spawn so client GPU interpolates from 0.08 -> full.
            if (!entry.poppedIn) {
                entry.poppedIn = true;
                applyCardTransform(entry.card, 0f, targetScale(entry.stage), 255, INTERP_TICKS);
                if (entry.tail != null && entry.tail.isValid()) {
                    applyCardTransform(entry.tail, 0f, 0.44f, 235, INTERP_TICKS);
                }
            } else if (!entry.stage.ambient && entry.tickCounter % 4 == 0) {
                // Subtle sinusoidal breathing float while the Brain is actively deliberating.
                float bob = (float) (Math.sin(entry.tickCounter * 0.28) * 0.026);
                applyCardTransform(entry.card, bob, targetScale(entry.stage), 255, 8);
                if (entry.tail != null && entry.tail.isValid()) {
                    applyCardTransform(entry.tail, bob * 0.45f, 0.44f, 235, 8);
                }
            }

            // Locally animate thinking pulse dots & elapsed seconds at zero network cost.
            if (entry.stage == Stage.THINKING) {
                int pulseIdx = (int) ((entry.tickCounter / 5) % PULSE_FRAMES.length);
                long elapsedSec = Math.max(0L, (now - entry.createdAtMs) / 1000L);
                if (pulseIdx != entry.lastPulseIdx || elapsedSec != entry.lastRenderedSec) {
                    entry.lastPulseIdx = pulseIdx;
                    entry.lastRenderedSec = elapsedSec;
                    entry.card.text(renderCardComponent(entry, now));
                }
            }

            Location cardLoc = computeCardLocation(player, entry.stage);
            entry.card.teleport(cardLoc);
            if (entry.tail != null && entry.tail.isValid()) {
                entry.tail.teleport(cardLoc.clone().subtract(0.0, 0.25, 0.0));
            }
        }
    }

    private void spawnEntities(Player player, BubbleEntry entry) {
        Location cardLoc = computeCardLocation(player, entry.stage);
        float viewRange = (float) plugin.getConfig().getDouble("view-range", 0.45);
        int lineWidth = plugin.getConfig().getInt("line-width", 175);

        entry.card = player.getWorld().spawn(cardLoc, TextDisplay.class, display -> {
            display.setPersistent(false);
            display.setBillboard(Display.Billboard.CENTER);
            display.setSeeThrough(false);
            display.setShadowed(true);
            display.setDefaultBackground(false);
            display.setBackgroundColor(entry.stage.background);
            display.setBrightness(FULL_BRIGHT);
            display.setLineWidth(lineWidth);
            display.setViewRange(viewRange);
            display.setTeleportDuration(TICK_PERIOD);
            display.setInterpolationDuration(0);
            display.setInterpolationDelay(0);
            display.setTextOpacity(toOpacityByte(40));
            display.setTransformation(makeTransform(-0.14f, 0.08f));
            display.text(renderCardComponent(entry, System.currentTimeMillis()));
        });
        entry.poppedIn = false;

        if (!entry.stage.ambient) {
            entry.tail = spawnTail(player, entry);
        }

        hideFromOwner(player, entry);
        for (UUID viewerId : hiddenViewers) {
            Player viewer = Bukkit.getPlayer(viewerId);
            if (viewer != null && viewer.isOnline()) {
                hideFromViewer(viewer, entry);
            }
        }
    }

    private TextDisplay spawnTail(Player player, BubbleEntry entry) {
        Location tailLoc = computeCardLocation(player, entry.stage).subtract(0.0, 0.25, 0.0);
        float viewRange = (float) plugin.getConfig().getDouble("view-range", 0.45);
        TextDisplay tail = player.getWorld().spawn(tailLoc, TextDisplay.class, display -> {
            display.setPersistent(false);
            display.setBillboard(Display.Billboard.CENTER);
            display.setSeeThrough(false);
            display.setShadowed(false);
            display.setDefaultBackground(false);
            display.setBackgroundColor(TRANSPARENT_BG);
            display.setBrightness(FULL_BRIGHT);
            display.setViewRange(viewRange);
            display.setTeleportDuration(TICK_PERIOD);
            display.setInterpolationDuration(0);
            display.setInterpolationDelay(0);
            display.setTextOpacity(toOpacityByte(40));
            display.setTransformation(makeTransform(-0.08f, 0.05f));
            display.text(TAIL_COMPONENT);
        });
        player.hideEntity(plugin, tail);
        for (UUID viewerId : hiddenViewers) {
            Player viewer = Bukkit.getPlayer(viewerId);
            if (viewer != null && viewer.isOnline()) {
                viewer.hideEntity(plugin, tail);
            }
        }
        return tail;
    }

    private Component renderCardComponent(BubbleEntry entry, long nowMs) {
        String safeTitle = MM.escapeTags(entry.title);
        if (entry.stage == Stage.AMBIENT) {
            return MM.deserialize(" " + formatAmbientAccent(safeTitle) + " ");
        }

        StringBuilder sb = new StringBuilder();
        sb.append(" ");
        sb.append(String.format(entry.stage.headerTemplate, safeTitle));
        if (entry.stage == Stage.THINKING) {
            int pulseIdx = Math.max(0, entry.lastPulseIdx) % PULSE_FRAMES.length;
            sb.append(PULSE_FRAMES[pulseIdx]);
            long elapsedSec = Math.max(0L, (nowMs - entry.createdAtMs) / 1000L);
            if (elapsedSec >= 2L) {
                sb.append(" <#64748B>").append(elapsedSec).append("s");
            }
        }
        sb.append(" ");
        if (entry.detail != null && !entry.detail.isEmpty()) {
            sb.append("\n <#CBD5E1>").append(MM.escapeTags(entry.detail)).append(" ");
        }
        return MM.deserialize(sb.toString());
    }

    /** Gives subtle accent tints to leading ambient glyph badges without heavy gradients. */
    private static String formatAmbientAccent(String safeTitle) {
        if (safeTitle.startsWith("❖ ")) {
            return "<#C4B5FD>❖</#C4B5FD> <#E2E8F0>" + safeTitle.substring(2) + "</#E2E8F0>";
        }
        if (safeTitle.startsWith("⛏ ")) {
            return "<#FCD34D>⛏</#FCD34D> <#E2E8F0>" + safeTitle.substring(2) + "</#E2E8F0>";
        }
        if (safeTitle.startsWith("⚔ ")) {
            return "<#FCA5A5>⚔</#FCA5A5> <#E2E8F0>" + safeTitle.substring(2) + "</#E2E8F0>";
        }
        if (safeTitle.startsWith("» ")) {
            return "<#7DD3FC>»</#7DD3FC> <#E2E8F0>" + safeTitle.substring(2) + "</#E2E8F0>";
        }
        if (safeTitle.startsWith("✿ ")) {
            return "<#86EFAC>✿</#86EFAC> <#E2E8F0>" + safeTitle.substring(2) + "</#E2E8F0>";
        }
        if (safeTitle.startsWith("♥ ")) {
            return "<#F9A8D4>♥</#F9A8D4> <#E2E8F0>" + safeTitle.substring(2) + "</#E2E8F0>";
        }
        if (safeTitle.startsWith("✦ ")) {
            return "<#6EE7B7>✦</#6EE7B7> <#E2E8F0>" + safeTitle.substring(2) + "</#E2E8F0>";
        }
        if (safeTitle.startsWith("⚒ ") || safeTitle.startsWith("◈ ")) {
            return "<#FDBA74>" + safeTitle.substring(0, 1) + "</#FDBA74> <#E2E8F0>"
                + safeTitle.substring(2) + "</#E2E8F0>";
        }
        return "<#CBD5E1>" + safeTitle + "</#CBD5E1>";
    }

    private Location computeCardLocation(Player player, Stage stage) {
        double base = player.isSneaking()
            ? plugin.getConfig().getDouble("sneak-height", 2.02)
            : plugin.getConfig().getDouble("base-height", 2.38);
        double height = stage.ambient ? base - 0.14 : base;
        Location loc = player.getLocation();
        return new Location(loc.getWorld(), loc.getX(), loc.getY() + height, loc.getZ(), 0f, 0f);
    }

    private float targetScale(Stage stage) {
        return (float) (stage.ambient
            ? plugin.getConfig().getDouble("ambient-scale", 0.56)
            : plugin.getConfig().getDouble("brain-scale", 0.70));
    }

    private static Transformation makeTransform(float yOffset, float scale) {
        return new Transformation(
            new Vector3f(0f, yOffset, 0f),
            IDENTITY_ROT,
            new Vector3f(scale, scale, scale),
            IDENTITY_ROT
        );
    }

    private static void applyCardTransform(
        TextDisplay display,
        float yOffset,
        float scale,
        int alpha,
        int durationTicks
    ) {
        display.setInterpolationDelay(0);
        display.setInterpolationDuration(durationTicks);
        display.setTextOpacity(toOpacityByte(alpha));
        display.setTransformation(makeTransform(yOffset, scale));
    }

    /**
     * Minecraft `text_opacity` is a signed byte representing unsigned alpha [26..255]
     * (`-1` = 255 = 100% opaque; values <= 25 are treated as invisible/default by the client).
     */
    private static byte toOpacityByte(int alpha0To255) {
        int clamped = Math.max(26, Math.min(255, alpha0To255));
        return (byte) clamped;
    }

    private void hideFromOwner(Player owner, BubbleEntry entry) {
        if (entry.card != null && entry.card.isValid()) {
            owner.hideEntity(plugin, entry.card);
        }
        if (entry.tail != null && entry.tail.isValid()) {
            owner.hideEntity(plugin, entry.tail);
        }
    }

    private void hideFromViewer(Player viewer, BubbleEntry entry) {
        if (entry.card != null && entry.card.isValid()) {
            viewer.hideEntity(plugin, entry.card);
        }
        if (entry.tail != null && entry.tail.isValid()) {
            viewer.hideEntity(plugin, entry.tail);
        }
    }

    private void showToViewer(Player viewer, BubbleEntry entry) {
        if (entry.card != null && entry.card.isValid()) {
            viewer.showEntity(plugin, entry.card);
        }
        if (entry.tail != null && entry.tail.isValid()) {
            viewer.showEntity(plugin, entry.tail);
        }
    }

    private static void destroyEntities(BubbleEntry entry) {
        if (entry.card != null) {
            if (entry.card.isValid()) entry.card.remove();
            entry.card = null;
        }
        if (entry.tail != null) {
            if (entry.tail.isValid()) entry.tail.remove();
            entry.tail = null;
        }
    }

    private static String clampText(String raw, int maxCodePoints) {
        String cleaned = raw.replace('\n', ' ').replace('\r', ' ').trim();
        int cpCount = cleaned.codePointCount(0, cleaned.length());
        if (cpCount <= maxCodePoints) return cleaned;
        int endIdx = cleaned.offsetByCodePoints(0, maxCodePoints);
        return cleaned.substring(0, endIdx).trim();
    }
}
