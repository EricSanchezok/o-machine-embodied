package dev.omachine.watch;

import com.destroystokyo.paper.event.player.PlayerStartSpectatingEntityEvent;
import com.destroystokyo.paper.event.player.PlayerStopSpectatingEntityEvent;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.event.ClickEvent;
import net.kyori.adventure.text.event.HoverEvent;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextColor;
import net.kyori.adventure.text.format.TextDecoration;
import org.bukkit.Bukkit;
import org.bukkit.GameMode;
import org.bukkit.Location;
import org.bukkit.block.Block;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.command.PluginCommand;
import org.bukkit.command.TabCompleter;
import org.bukkit.entity.Entity;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerMoveEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerTeleportEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * First-party zero-dependency Paper 1.21.4 plugin providing safe, survival-friendly 1st-person and
 * anti-xray tethered 3rd-person player spectating via {@code /watch}.
 */
public final class WatchPlugin extends JavaPlugin implements Listener, CommandExecutor, TabCompleter {
    private static final TextColor COLOR_ACCENT = TextColor.color(0x2DD4BF);
    private static final TextColor COLOR_SKY = TextColor.color(0x38BDF8);
    private static final TextColor COLOR_EMERALD = TextColor.color(0x10B981);
    private static final TextColor COLOR_AMBER = TextColor.color(0xF59E0B);
    private static final TextColor COLOR_ROSE = TextColor.color(0xFB7185);
    private static final TextColor COLOR_MUTED = TextColor.color(0x94A3B8);

    private enum ViewMode {
        FIRST_PERSON,
        THIRD_PERSON
    }

    private static final class WatchSession {
        final UUID watcherId;
        UUID targetId;
        final WatchOrigin origin;
        ViewMode mode;
        Location lastOpenAirLoc;
        long lastXrayNoticeAtMs;

        WatchSession(UUID watcherId, UUID targetId, WatchOrigin origin, ViewMode mode, Location openAir) {
            this.watcherId = watcherId;
            this.targetId = targetId;
            this.origin = origin;
            this.mode = mode;
            this.lastOpenAirLoc = openAir;
        }
    }

    private WatchStorage storage;
    private final Map<UUID, WatchSession> activeSessions = new LinkedHashMap<>();
    private final Map<UUID, WatchOrigin> persistedOrigins = new LinkedHashMap<>();
    private final Set<UUID> optOutPlayers = new HashSet<>();
    private final Map<UUID, Long> lastDamagedAtMs = new ConcurrentHashMap<>();
    private final Set<UUID> internalTransitions = new HashSet<>();
    private int tickCounter = 0;

    @Override
    public void onEnable() {
        this.storage = new WatchStorage(getDataFolder().toPath());
        this.persistedOrigins.putAll(storage.loadOrigins());
        this.optOutPlayers.addAll(storage.loadOptOutPlayers());

        PluginCommand watchCmd = getCommand("watch");
        if (watchCmd != null) {
            watchCmd.setExecutor(this);
            watchCmd.setTabCompleter(this);
        }
        PluginCommand unwatchCmd = getCommand("unwatch");
        if (unwatchCmd != null) {
            unwatchCmd.setExecutor(this);
            unwatchCmd.setTabCompleter(this);
        }

        Bukkit.getPluginManager().registerEvents(this, this);

        // Enforce 1st-person lock sync, 3rd-person orbit tether + anti-xray clamp, and ActionBar HUD every 4 ticks.
        Bukkit.getScheduler().runTaskTimer(this, this::tickSessions, 4L, 4L);

        // Restore any online players who might still have a persisted origin (e.g. after /reload).
        for (Player p : Bukkit.getOnlinePlayers()) {
            recoverIfPersisted(p);
        }

        getLogger().info(
                "om-watch enabled (recoveredOrigins=" + persistedOrigins.size()
                        + ", optOutPlayers=" + optOutPlayers.size() + ")."
        );
    }

    @Override
    public void onDisable() {
        List<UUID> onlineWatchers = new ArrayList<>(activeSessions.keySet());
        for (UUID watcherId : onlineWatchers) {
            Player watcher = Bukkit.getPlayer(watcherId);
            if (watcher != null && watcher.isOnline()) {
                stopWatching(watcher, "服务器正在关闭或重载，已自动还原至观战前位置。", true);
            }
        }
        persistOriginsQuietly();
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player player)) {
            sender.sendMessage(prefix().append(Component.text("该指令仅支持游戏内玩家使用。", COLOR_ROSE)));
            return true;
        }

        if ("unwatch".equalsIgnoreCase(command.getName())) {
            if (!activeSessions.containsKey(player.getUniqueId())) {
                player.sendMessage(prefix().append(Component.text("你当前不在观战状态。", COLOR_MUTED)));
                return true;
            }
            stopWatching(player, "已退出观战，返回原位置。", false);
            return true;
        }

        if (args.length == 0) {
            if (activeSessions.containsKey(player.getUniqueId())) {
                stopWatching(player, "已退出观战，返回原位置。", false);
            } else {
                sendUsage(player);
            }
            return true;
        }

        String sub = args[0].toLowerCase(Locale.ROOT);
        switch (sub) {
            case "stop", "exit", "leave", "off", "back" -> {
                if (!activeSessions.containsKey(player.getUniqueId())) {
                    player.sendMessage(prefix().append(Component.text("你当前不在观战状态。", COLOR_MUTED)));
                } else {
                    stopWatching(player, "已退出观战，返回原位置。", false);
                }
                return true;
            }
            case "1p", "fp", "first" -> {
                switchCameraMode(player, ViewMode.FIRST_PERSON);
                return true;
            }
            case "3p", "cam", "third", "orbit" -> {
                switchCameraMode(player, ViewMode.THIRD_PERSON);
                return true;
            }
            case "allow", "privacy", "toggle" -> {
                handlePrivacyToggle(player, args.length >= 2 ? args[1] : null);
                return true;
            }
            default -> {
                Player target = findOnlinePlayer(args[0]);
                if (target == null) {
                    player.sendMessage(prefix().append(
                            Component.text("未找到在线玩家「" + args[0] + "」。", COLOR_ROSE)
                    ));
                    return true;
                }
                ViewMode requestedMode = ViewMode.FIRST_PERSON;
                if (args.length >= 2) {
                    String m = args[1].toLowerCase(Locale.ROOT);
                    if (m.equals("3p") || m.equals("third") || m.equals("cam") || m.equals("orbit")) {
                        requestedMode = ViewMode.THIRD_PERSON;
                    }
                }
                startOrSwitchWatch(player, target, requestedMode);
                return true;
            }
        }
    }

    @Override
    public List<String> onTabComplete(CommandSender sender, Command command, String alias, String[] args) {
        if ("unwatch".equalsIgnoreCase(command.getName())) {
            return List.of();
        }
        if (args.length == 1) {
            String prefix = args[0].toLowerCase(Locale.ROOT);
            List<String> out = new ArrayList<>();
            boolean watching = sender instanceof Player p && activeSessions.containsKey(p.getUniqueId());
            List<String> subs = watching
                    ? List.of("stop", "1p", "3p", "allow")
                    : List.of("allow", "stop");
            for (String s : subs) {
                if (s.startsWith(prefix)) {
                    out.add(s);
                }
            }
            UUID selfId = sender instanceof Player p ? p.getUniqueId() : null;
            boolean bypass = sender.hasPermission("om.watch.bypass");
            for (Player online : Bukkit.getOnlinePlayers()) {
                if (online.getUniqueId().equals(selfId)) {
                    continue;
                }
                if (!bypass && optOutPlayers.contains(online.getUniqueId())) {
                    continue;
                }
                if (online.getName().toLowerCase(Locale.ROOT).startsWith(prefix)) {
                    out.add(online.getName());
                }
            }
            return out;
        }
        if (args.length == 2) {
            String first = args[0].toLowerCase(Locale.ROOT);
            String prefix = args[1].toLowerCase(Locale.ROOT);
            List<String> opts = (first.equals("allow") || first.equals("privacy") || first.equals("toggle"))
                    ? List.of("on", "off")
                    : List.of("1p", "3p");
            List<String> out = new ArrayList<>();
            for (String o : opts) {
                if (o.startsWith(prefix)) {
                    out.add(o);
                }
            }
            return out;
        }
        return List.of();
    }

    private void handlePrivacyToggle(Player player, String explicitArg) {
        UUID id = player.getUniqueId();
        boolean currentlyBlocked = optOutPlayers.contains(id);
        boolean allow;
        if ("on".equalsIgnoreCase(explicitArg) || "true".equalsIgnoreCase(explicitArg)) {
            allow = true;
        } else if ("off".equalsIgnoreCase(explicitArg) || "false".equalsIgnoreCase(explicitArg)) {
            allow = false;
        } else {
            allow = currentlyBlocked;
        }

        if (allow) {
            optOutPlayers.remove(id);
            player.sendMessage(prefix().append(Component.text("已允许其他玩家使用 /watch 观战你的视角。", COLOR_EMERALD)));
        } else {
            optOutPlayers.add(id);
            player.sendMessage(prefix().append(Component.text("已关闭被观战权限（其他玩家将无法 /watch 你）。", COLOR_AMBER)));
            // Eject any non-bypass watchers currently observing this player.
            List<UUID> toEject = new ArrayList<>();
            for (WatchSession s : activeSessions.values()) {
                if (s.targetId.equals(id)) {
                    toEject.add(s.watcherId);
                }
            }
            for (UUID watcherId : toEject) {
                Player w = Bukkit.getPlayer(watcherId);
                if (w != null && !w.hasPermission("om.watch.bypass")) {
                    stopWatching(w, player.getName() + " 关闭了被观战权限，已返回原位置。", false);
                }
            }
        }
        try {
            storage.saveOptOutPlayers(optOutPlayers);
        } catch (IOException ex) {
            getLogger().warning("Failed to persist privacy.yml: " + ex.getMessage());
        }
    }

    private void startOrSwitchWatch(Player watcher, Player target, ViewMode mode) {
        UUID watcherId = watcher.getUniqueId();
        if (watcherId.equals(target.getUniqueId())) {
            watcher.sendMessage(prefix().append(Component.text("不能观战自己哦。", COLOR_AMBER)));
            return;
        }
        if (activeSessions.containsKey(target.getUniqueId())) {
            watcher.sendMessage(prefix().append(Component.text(target.getName() + " 当前也处于观战状态，无法套娃观战。", COLOR_AMBER)));
            return;
        }
        if (optOutPlayers.contains(target.getUniqueId()) && !watcher.hasPermission("om.watch.bypass")) {
            watcher.sendMessage(prefix().append(Component.text(target.getName() + " 已关闭被观战权限。", COLOR_AMBER)));
            return;
        }

        WatchSession existing = activeSessions.get(watcherId);
        WatchOrigin origin;
        if (existing != null) {
            // Preserve the player's true original survival origin when switching targets!
            origin = existing.origin;
        } else {
            long lastDmg = lastDamagedAtMs.getOrDefault(watcherId, -1L);
            long elapsedDmg = lastDmg < 0 ? -1L : (System.currentTimeMillis() - lastDmg);
            WatchPolicy.StartGuardFailure guard = WatchPolicy.evaluateStartSafety(
                    watcher.isDead(),
                    watcher.isInsideVehicle(),
                    watcher.isInLava(),
                    watcher.isOnGround(),
                    watcher.isSwimming(),
                    watcher.isGliding(),
                    watcher.isFlying(),
                    watcher.getFallDistance(),
                    elapsedDmg
            );
            if (guard != WatchPolicy.StartGuardFailure.NONE) {
                watcher.sendMessage(prefix().append(Component.text(guardReasonText(guard), COLOR_ROSE)));
                return;
            }
            origin = WatchOrigin.fromLocation(
                    watcher.getLocation(),
                    watcher.getGameMode(),
                    watcher.getAllowFlight(),
                    watcher.isFlying()
            );
            persistedOrigins.put(watcherId, origin);
            persistOriginsQuietly();
        }

        Location safeStart = findSafeThirdPersonLocation(target);
        WatchSession session = new WatchSession(watcherId, target.getUniqueId(), origin, mode, safeStart);
        activeSessions.put(watcherId, session);

        runInternalTransition(watcherId, () -> {
            if (watcher.getGameMode() != GameMode.SPECTATOR) {
                watcher.setGameMode(GameMode.SPECTATOR);
            }
            watcher.setSpectatorTarget(null);
            Location dest = (mode == ViewMode.FIRST_PERSON) ? target.getLocation() : safeStart;
            watcher.teleport(dest, PlayerTeleportEvent.TeleportCause.PLUGIN);
        });

        if (mode == ViewMode.FIRST_PERSON) {
            scheduleAttachFirstPerson(watcherId, target.getUniqueId(), 2L);
            sendControlBar(watcher, target.getName(), ViewMode.FIRST_PERSON);
        } else {
            sendControlBar(watcher, target.getName(), ViewMode.THIRD_PERSON);
        }
    }

    private void switchCameraMode(Player watcher, ViewMode newMode) {
        WatchSession session = activeSessions.get(watcher.getUniqueId());
        if (session == null) {
            watcher.sendMessage(prefix().append(Component.text("你当前不在观战状态，请先输入 /watch <玩家名>。", COLOR_MUTED)));
            return;
        }
        Player target = Bukkit.getPlayer(session.targetId);
        if (target == null || !target.isOnline()) {
            stopWatching(watcher, "被观战玩家已离线，已自动返回原位置。", false);
            return;
        }

        session.mode = newMode;
        if (newMode == ViewMode.FIRST_PERSON) {
            runInternalTransition(watcher.getUniqueId(), () -> {
                if (!watcher.getWorld().equals(target.getWorld())
                        || watcher.getLocation().distanceSquared(target.getLocation()) > 900.0) {
                    watcher.teleport(target.getLocation(), PlayerTeleportEvent.TeleportCause.PLUGIN);
                }
            });
            scheduleAttachFirstPerson(watcher.getUniqueId(), target.getUniqueId(), 1L);
            sendControlBar(watcher, target.getName(), ViewMode.FIRST_PERSON);
        } else {
            Location camLoc = findSafeThirdPersonLocation(target);
            session.lastOpenAirLoc = camLoc.clone();
            runInternalTransition(watcher.getUniqueId(), () -> {
                watcher.setSpectatorTarget(null);
                watcher.teleport(camLoc, PlayerTeleportEvent.TeleportCause.PLUGIN);
            });
            sendControlBar(watcher, target.getName(), ViewMode.THIRD_PERSON);
        }
    }

    private void stopWatching(Player watcher, String reason, boolean duringDisable) {
        UUID watcherId = watcher.getUniqueId();
        WatchSession session = activeSessions.remove(watcherId);
        WatchOrigin origin = session != null ? session.origin : persistedOrigins.get(watcherId);
        persistedOrigins.remove(watcherId);
        if (!duringDisable) {
            persistOriginsQuietly();
        }

        if (origin != null) {
            runInternalTransition(watcherId, () -> {
                watcher.setSpectatorTarget(null);
                Location back = origin.toLocation();
                if (back != null) {
                    watcher.teleport(back, PlayerTeleportEvent.TeleportCause.PLUGIN);
                }
                watcher.setFallDistance(0.0f);
                watcher.setGameMode(origin.gameMode());
                if (origin.gameMode() == GameMode.SURVIVAL || origin.gameMode() == GameMode.ADVENTURE) {
                    watcher.setAllowFlight(origin.allowFlight());
                    if (!origin.allowFlight()) {
                        watcher.setFlying(false);
                    }
                } else {
                    watcher.setAllowFlight(origin.allowFlight());
                    if (origin.allowFlight()) {
                        watcher.setFlying(origin.flying());
                    }
                }
            });
        }
        if (reason != null && !reason.isBlank()) {
            watcher.sendActionBar(Component.empty());
            watcher.sendMessage(prefix().append(Component.text(reason, COLOR_EMERALD)));
        }
    }

    private void scheduleAttachFirstPerson(UUID watcherId, UUID targetId, long delayTicks) {
        Bukkit.getScheduler().runTaskLater(this, () -> {
            WatchSession session = activeSessions.get(watcherId);
            if (session == null || session.mode != ViewMode.FIRST_PERSON || !session.targetId.equals(targetId)) {
                return;
            }
            Player watcher = Bukkit.getPlayer(watcherId);
            Player target = Bukkit.getPlayer(targetId);
            if (watcher == null || !watcher.isOnline() || target == null || !target.isOnline()) {
                return;
            }
            if (!watcher.getWorld().equals(target.getWorld())) {
                runInternalTransition(watcherId, () ->
                        watcher.teleport(target.getLocation(), PlayerTeleportEvent.TeleportCause.PLUGIN));
                scheduleAttachFirstPerson(watcherId, targetId, 2L);
                return;
            }
            runInternalTransition(watcherId, () -> {
                if (watcher.getGameMode() != GameMode.SPECTATOR) {
                    watcher.setGameMode(GameMode.SPECTATOR);
                }
                watcher.setSpectatorTarget(target);
            });
        }, delayTicks);
    }

    private void tickSessions() {
        tickCounter++;
        boolean sendHud = (tickCounter % 3 == 0);
        List<UUID> ids = new ArrayList<>(activeSessions.keySet());
        for (UUID watcherId : ids) {
            WatchSession session = activeSessions.get(watcherId);
            if (session == null) {
                continue;
            }
            Player watcher = Bukkit.getPlayer(watcherId);
            if (watcher == null || !watcher.isOnline()) {
                continue;
            }
            Player target = Bukkit.getPlayer(session.targetId);
            if (target == null || !target.isOnline()) {
                stopWatching(watcher, "被观战玩家已离线，已自动返回原位置。", false);
                continue;
            }

            if (session.mode == ViewMode.FIRST_PERSON) {
                if (!watcher.getWorld().equals(target.getWorld())) {
                    runInternalTransition(watcherId, () -> {
                        watcher.setSpectatorTarget(null);
                        watcher.teleport(target.getLocation(), PlayerTeleportEvent.TeleportCause.PLUGIN);
                    });
                    scheduleAttachFirstPerson(watcherId, target.getUniqueId(), 2L);
                } else {
                    Entity cur = watcher.getSpectatorTarget();
                    if (cur == null || !cur.getUniqueId().equals(target.getUniqueId())) {
                        runInternalTransition(watcherId, () -> watcher.setSpectatorTarget(target));
                    }
                }
                if (sendHud) {
                    watcher.sendActionBar(
                            Component.text("👁 第一人称观战: ", COLOR_ACCENT)
                                    .append(Component.text(target.getName(), NamedTextColor.WHITE))
                                    .append(Component.text("  ·  按 Shift 切第三人称  ·  /watch 退出", COLOR_MUTED))
                    );
                }
            } else {
                enforceThirdPersonBounds(watcher, target, session);
                if (sendHud) {
                    double dist = watcher.getWorld().equals(target.getWorld())
                            ? watcher.getLocation().distance(target.getLocation())
                            : 0.0;
                    watcher.sendActionBar(
                            Component.text("🎥 第三人称环绕: ", COLOR_SKY)
                                    .append(Component.text(target.getName(), NamedTextColor.WHITE))
                                    .append(Component.text(String.format(Locale.ROOT, " (%.1fm/12m)  ·  /watch 1p 第一人称  ·  /watch 退出", dist), COLOR_MUTED))
                    );
                }
            }
        }
    }

    private void enforceThirdPersonBounds(Player watcher, Player target, WatchSession session) {
        if (!watcher.getWorld().equals(target.getWorld())) {
            Location safe = findSafeThirdPersonLocation(target);
            session.lastOpenAirLoc = safe.clone();
            runInternalTransition(watcher.getUniqueId(), () ->
                    watcher.teleport(safe, PlayerTeleportEvent.TeleportCause.PLUGIN));
            return;
        }

        Location wLoc = watcher.getLocation();
        Location tLoc = target.getLocation();
        double distSq = wLoc.distanceSquared(tLoc);

        // If target sped ahead (e.g. F1 car/boat or teleport) beyond hard snap radius, relocate cleanly behind them.
        if (distSq > WatchPolicy.HARD_SNAP_RADIUS * WatchPolicy.HARD_SNAP_RADIUS) {
            Location safe = findSafeThirdPersonLocation(target);
            session.lastOpenAirLoc = safe.clone();
            runInternalTransition(watcher.getUniqueId(), () ->
                    watcher.teleport(safe, PlayerTeleportEvent.TeleportCause.PLUGIN));
            return;
        }

        // Anti-xray check: prevent flying into solid opaque blocks.
        if (isInsideOpaqueBlock(watcher.getEyeLocation())) {
            Location fallback = (session.lastOpenAirLoc != null
                    && session.lastOpenAirLoc.getWorld() != null
                    && session.lastOpenAirLoc.getWorld().equals(target.getWorld())
                    && session.lastOpenAirLoc.distanceSquared(tLoc) <= WatchPolicy.MAX_ORBIT_RADIUS * WatchPolicy.MAX_ORBIT_RADIUS
                    && !isInsideOpaqueBlock(session.lastOpenAirLoc.clone().add(0, watcher.getEyeHeight(), 0)))
                    ? session.lastOpenAirLoc
                    : findSafeThirdPersonLocation(target);
            runInternalTransition(watcher.getUniqueId(), () ->
                    watcher.teleport(fallback, PlayerTeleportEvent.TeleportCause.PLUGIN));
            long now = System.currentTimeMillis();
            if (now - session.lastXrayNoticeAtMs > 2500L) {
                session.lastXrayNoticeAtMs = now;
                watcher.sendActionBar(Component.text("防透视保护：不可穿入实心方块", COLOR_AMBER));
            }
            return;
        }

        // Orbit radius tether (<= 12 blocks).
        WatchPolicy.Vec3 clamped = WatchPolicy.clampToOrbitSphere(
                new WatchPolicy.Vec3(wLoc.getX(), wLoc.getY(), wLoc.getZ()),
                new WatchPolicy.Vec3(tLoc.getX(), tLoc.getY(), tLoc.getZ()),
                WatchPolicy.MAX_ORBIT_RADIUS
        );
        if (clamped != null) {
            Location dest = new Location(wLoc.getWorld(), clamped.x(), clamped.y(), clamped.z(), wLoc.getYaw(), wLoc.getPitch());
            if (isInsideOpaqueBlock(dest.clone().add(0, watcher.getEyeHeight(), 0))) {
                dest = findSafeThirdPersonLocation(target);
            }
            Location finalDest = dest;
            session.lastOpenAirLoc = finalDest.clone();
            runInternalTransition(watcher.getUniqueId(), () ->
                    watcher.teleport(finalDest, PlayerTeleportEvent.TeleportCause.PLUGIN));
        } else {
            session.lastOpenAirLoc = wLoc.clone();
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onEntityDamage(EntityDamageEvent event) {
        if (event.getEntity() instanceof Player p) {
            lastDamagedAtMs.put(p.getUniqueId(), System.currentTimeMillis());
        }
    }

    @EventHandler(priority = EventPriority.HIGHEST)
    public void onStopSpectatingEntity(PlayerStopSpectatingEntityEvent event) {
        Player watcher = event.getPlayer();
        UUID id = watcher.getUniqueId();
        if (internalTransitions.contains(id)) {
            return;
        }
        WatchSession session = activeSessions.get(id);
        if (session == null || session.mode != ViewMode.FIRST_PERSON) {
            return;
        }
        // Shift pressed in 1st-person mode -> smoothly transition into 3rd-person tethered orbit!
        Player target = Bukkit.getPlayer(session.targetId);
        if (target == null || !target.isOnline()) {
            Bukkit.getScheduler().runTask(this, () ->
                    stopWatching(watcher, "被观战玩家已离线，已自动返回原位置。", false));
            return;
        }
        session.mode = ViewMode.THIRD_PERSON;
        Location safeCam = findSafeThirdPersonLocation(target);
        session.lastOpenAirLoc = safeCam.clone();
        Bukkit.getScheduler().runTask(this, () -> {
            if (!activeSessions.containsKey(id)) {
                return;
            }
            runInternalTransition(id, () -> watcher.teleport(safeCam, PlayerTeleportEvent.TeleportCause.PLUGIN));
            sendControlBar(watcher, target.getName(), ViewMode.THIRD_PERSON);
        });
    }

    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void onStartSpectatingEntity(PlayerStartSpectatingEntityEvent event) {
        Player watcher = event.getPlayer();
        UUID id = watcher.getUniqueId();
        if (internalTransitions.contains(id)) {
            return;
        }
        WatchSession session = activeSessions.get(id);
        if (session == null) {
            return;
        }
        // Only allow attaching to the designated watch target (blocks left-clicking random mobs/players).
        if (!event.getNewSpectatorTarget().getUniqueId().equals(session.targetId)) {
            event.setCancelled(true);
            return;
        }
        if (session.mode == ViewMode.THIRD_PERSON) {
            session.mode = ViewMode.FIRST_PERSON;
            Player target = Bukkit.getPlayer(session.targetId);
            if (target != null) {
                sendControlBar(watcher, target.getName(), ViewMode.FIRST_PERSON);
            }
        }
    }

    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void onPlayerTeleport(PlayerTeleportEvent event) {
        UUID id = event.getPlayer().getUniqueId();
        if (internalTransitions.contains(id)) {
            return;
        }
        if (!activeSessions.containsKey(id)) {
            return;
        }
        if (event.getCause() == PlayerTeleportEvent.TeleportCause.SPECTATE) {
            event.setCancelled(true);
            event.getPlayer().sendActionBar(Component.text("观战期间已禁用旁观者瞬移菜单，请用 /watch <玩家> 切换", COLOR_AMBER));
        }
    }

    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void onPlayerMove(PlayerMoveEvent event) {
        Player watcher = event.getPlayer();
        WatchSession session = activeSessions.get(watcher.getUniqueId());
        if (session == null || session.mode != ViewMode.THIRD_PERSON || internalTransitions.contains(watcher.getUniqueId())) {
            return;
        }
        Location to = event.getTo();
        if (to == null) {
            return;
        }
        if (isInsideOpaqueBlock(to.clone().add(0, watcher.getEyeHeight(), 0))) {
            event.setCancelled(true);
            long now = System.currentTimeMillis();
            if (now - session.lastXrayNoticeAtMs > 2500L) {
                session.lastXrayNoticeAtMs = now;
                watcher.sendActionBar(Component.text("防透视保护：不可穿入实心方块", COLOR_AMBER));
            }
        }
    }

    @EventHandler(priority = EventPriority.HIGH, ignoreCancelled = true)
    public void onCommandPreprocess(PlayerCommandPreprocessEvent event) {
        Player watcher = event.getPlayer();
        if (!activeSessions.containsKey(watcher.getUniqueId())) {
            return;
        }
        if (WatchPolicy.isBlockedWhileWatching(event.getMessage())) {
            event.setCancelled(true);
            watcher.sendMessage(prefix().append(
                    Component.text("观战中暂不可使用传送/赛事指令，请先输入 ", COLOR_AMBER)
                            .append(clickableButton("/watch 退出观战", "/watch stop", COLOR_EMERALD))
            ));
        }
    }

    @EventHandler
    public void onPlayerQuit(PlayerQuitEvent event) {
        Player p = event.getPlayer();
        UUID id = p.getUniqueId();
        lastDamagedAtMs.remove(id);

        if (activeSessions.containsKey(id)) {
            stopWatching(p, null, false);
        }

        // Eject anyone currently watching the player who just logged off.
        List<UUID> watchersOfQuitter = new ArrayList<>();
        for (WatchSession s : activeSessions.values()) {
            if (s.targetId.equals(id)) {
                watchersOfQuitter.add(s.watcherId);
            }
        }
        for (UUID watcherId : watchersOfQuitter) {
            Player w = Bukkit.getPlayer(watcherId);
            if (w != null && w.isOnline()) {
                stopWatching(w, p.getName() + " 已离线，已自动返回观战前位置。", false);
            }
        }
    }

    @EventHandler
    public void onPlayerJoin(PlayerJoinEvent event) {
        Player p = event.getPlayer();
        Bukkit.getScheduler().runTaskLater(this, () -> {
            if (p.isOnline()) {
                recoverIfPersisted(p);
            }
        }, 2L);
    }

    private void recoverIfPersisted(Player p) {
        UUID id = p.getUniqueId();
        if (activeSessions.containsKey(id)) {
            return;
        }
        if (persistedOrigins.containsKey(id)) {
            stopWatching(p, "检测到上次观战未正常退出，已自动将你恢复至原位置与生存模式。", false);
        }
    }

    private Location findSafeThirdPersonLocation(Player target) {
        Location tFeet = target.getLocation();
        WatchPolicy.Vec3 feetVec = new WatchPolicy.Vec3(tFeet.getX(), tFeet.getY(), tFeet.getZ());
        WatchPolicy.Vec3 lookAt = new WatchPolicy.Vec3(tFeet.getX(), tFeet.getY() + 1.4, tFeet.getZ());
        double[][] offsets = {
                {3.5, 1.5},
                {2.4, 1.1},
                {1.5, 0.7},
                {0.0, 1.8},
                {0.0, 0.2}
        };
        for (double[] off : offsets) {
            WatchPolicy.Vec3 pos = WatchPolicy.computeBehindCamera(feetVec, tFeet.getYaw(), off[0], off[1]);
            float[] angles = WatchPolicy.computeLookAngles(pos, lookAt);
            Location candidate = new Location(tFeet.getWorld(), pos.x(), pos.y(), pos.z(), angles[0], angles[1]);
            if (!isInsideOpaqueBlock(candidate) && !isInsideOpaqueBlock(candidate.clone().add(0, 1.62, 0))) {
                return candidate;
            }
        }
        return tFeet.clone();
    }

    private static boolean isInsideOpaqueBlock(Location loc) {
        if (loc == null || loc.getWorld() == null) {
            return false;
        }
        Block block = loc.getBlock();
        return block.getType().isOccluding();
    }

    private void runInternalTransition(UUID id, Runnable action) {
        internalTransitions.add(id);
        try {
            action.run();
        } finally {
            internalTransitions.remove(id);
        }
    }

    private void persistOriginsQuietly() {
        try {
            storage.saveOrigins(persistedOrigins);
        } catch (IOException ex) {
            getLogger().warning("Failed to persist sessions.yml: " + ex.getMessage());
        }
    }

    private static Player findOnlinePlayer(String name) {
        Player exact = Bukkit.getPlayerExact(name);
        if (exact != null) {
            return exact;
        }
        String lower = name.toLowerCase(Locale.ROOT);
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (p.getName().toLowerCase(Locale.ROOT).equals(lower)) {
                return p;
            }
        }
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (p.getName().toLowerCase(Locale.ROOT).startsWith(lower)) {
                return p;
            }
        }
        return null;
    }

    private static void sendControlBar(Player watcher, String targetName, ViewMode mode) {
        Component modeLabel = mode == ViewMode.FIRST_PERSON
                ? Component.text("第一人称附身", COLOR_ACCENT)
                : Component.text("第三人称环绕 (≤12格)", COLOR_SKY);
        Component msg = prefix()
                .append(Component.text("正在观战 ", COLOR_MUTED))
                .append(Component.text(targetName, NamedTextColor.WHITE).decorate(TextDecoration.BOLD))
                .append(Component.text(" [", COLOR_MUTED))
                .append(modeLabel)
                .append(Component.text("]  ", COLOR_MUTED))
                .append(mode == ViewMode.FIRST_PERSON
                        ? clickableButton("切换第三人称", "/watch 3p", COLOR_SKY)
                        : clickableButton("切回第一人称", "/watch 1p", COLOR_ACCENT))
                .append(Component.text(" ", COLOR_MUTED))
                .append(clickableButton("退出观战", "/watch stop", COLOR_ROSE));
        watcher.sendMessage(msg);
    }

    private static void sendUsage(Player player) {
        player.sendMessage(prefix()
                .append(Component.text("用法：", NamedTextColor.WHITE))
                .append(Component.text("/watch <玩家名> [1p|3p]", COLOR_ACCENT))
                .append(Component.text(" 开始观战 · ", COLOR_MUTED))
                .append(Component.text("/watch", COLOR_EMERALD))
                .append(Component.text(" 退出回原位 · ", COLOR_MUTED))
                .append(Component.text("/watch allow [on|off]", COLOR_SKY))
                .append(Component.text(" 隐私开关", COLOR_MUTED)));
    }

    private static Component clickableButton(String label, String command, TextColor color) {
        return Component.text("[" + label + "]", color)
                .decorate(TextDecoration.BOLD)
                .clickEvent(ClickEvent.runCommand(command))
                .hoverEvent(HoverEvent.showText(Component.text("点击执行 " + command, NamedTextColor.GRAY)));
    }

    private static Component prefix() {
        return Component.text("[观战] ", COLOR_ACCENT).decorate(TextDecoration.BOLD);
    }

    private static String guardReasonText(WatchPolicy.StartGuardFailure failure) {
        return switch (failure) {
            case RECENT_DAMAGE -> "刚受到伤害不足 5 秒，暂时无法开启观战（防战斗脱战保护）。";
            case FALLING -> "当前处于高空坠落状态，落地后再开启观战。";
            case IN_LAVA -> "处于岩浆中时无法开启观战。";
            case IN_VEHICLE -> "请先下车/下船/下马后再开启观战。";
            case DEAD -> "复活后再开启观战。";
            case NONE -> "";
        };
    }
}
