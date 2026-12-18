package dev.omachine.race;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Locale;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Zero-dependency companion Paper plugin that enables TimingSystem Push-to-Pass nitro by default
 * whenever a player creates a QuickRace via `/race create ...`.
 *
 * <p>Uses soft reflection against TimingSystem's own plugin ClassLoader so this plugin remains
 * strictly compile-time independent of third-party JARs and gracefully no-ops when TimingSystem is
 * absent.
 */
public final class RaceDefaultsPlugin extends JavaPlugin implements Listener {
    private static final String COMMAND_RACE_CLASS =
            "me.makkuusen.timing.system.commands.CommandRace";

    private boolean defaultQuickRacePushToPass = true;
    private boolean announceEnabled = true;
    private Class<?> commandRaceClass;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        defaultQuickRacePushToPass = getConfig().getBoolean("default-quickrace-pushtopass", true);
        announceEnabled = getConfig().getBoolean("announce-enabled", true);

        Plugin timingSystem = getServer().getPluginManager().getPlugin("TimingSystem");
        if (timingSystem == null) {
            getLogger().info("TimingSystem not installed; om-race-defaults standing by.");
            return;
        }
        try {
            commandRaceClass =
                    Class.forName(COMMAND_RACE_CLASS, false, timingSystem.getClass().getClassLoader());
        } catch (ClassNotFoundException ex) {
            getLogger()
                    .warning(
                            "TimingSystem CommandRace class not found ("
                                    + ex.getMessage()
                                    + "); auto Push-to-Pass disabled.");
            return;
        }

        getServer().getPluginManager().registerEvents(this, this);
        getLogger()
                .info(
                        "om-race-defaults ready (default-quickrace-pushtopass="
                                + defaultQuickRacePushToPass
                                + ")");
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onPlayerCommand(PlayerCommandPreprocessEvent event) {
        if (!defaultQuickRacePushToPass || commandRaceClass == null) {
            return;
        }
        if (!isRaceCreateCommand(event.getMessage())) {
            return;
        }
        final Object previousHeat = readQuickRaceHeat(commandRaceClass);
        final Player player = event.getPlayer();
        getServer()
                .getScheduler()
                .runTask(
                        this,
                        () -> {
                            try {
                                boolean enabled =
                                        enablePushToPassOnNewHeat(commandRaceClass, previousHeat);
                                if (enabled && announceEnabled && player.isOnline()) {
                                    player.sendMessage(
                                            Component.text("⚡ ", NamedTextColor.GOLD)
                                                    .append(
                                                            Component.text(
                                                                    "已默认开启氮气加速（Push-to-Pass）",
                                                                    NamedTextColor.WHITE))
                                                    .append(
                                                            Component.text(
                                                                    " · 行进中按 ",
                                                                    NamedTextColor.GRAY))
                                                    .append(
                                                            Component.text(
                                                                    "Shift",
                                                                    NamedTextColor.YELLOW))
                                                    .append(
                                                            Component.text(
                                                                    " 喷射",
                                                                    NamedTextColor.GRAY)));
                                }
                            } catch (ReflectiveOperationException ex) {
                                getLogger()
                                        .warning(
                                                "Failed to enable default QuickRace Push-to-Pass: "
                                                        + ex.getMessage());
                            }
                        });
    }

    /** Returns true iff {@code rawMessage} invokes TimingSystem's {@code /race create ...}. */
    static boolean isRaceCreateCommand(String rawMessage) {
        if (rawMessage == null) {
            return false;
        }
        String trimmed = rawMessage.trim();
        if (!trimmed.startsWith("/")) {
            return false;
        }
        String body = trimmed.substring(1).trim();
        if (body.isEmpty()) {
            return false;
        }
        String[] tokens = body.split("\\s+");
        if (tokens.length < 2) {
            return false;
        }
        String root = tokens[0].toLowerCase(Locale.ROOT);
        if (!root.equals("race") && !root.equals("timingsystem:race")) {
            return false;
        }
        return tokens[1].equalsIgnoreCase("create");
    }

    static Object readQuickRaceHeat(Class<?> cmdRaceClass) {
        try {
            Field heatField = cmdRaceClass.getField("heat");
            return heatField.get(null);
        } catch (ReflectiveOperationException ex) {
            return null;
        }
    }

    /**
     * Enables Push-to-Pass on {@code cmdRaceClass.heat} iff a brand-new Heat instance replaced
     * {@code previousHeat} and Push-to-Pass is not already enabled.
     */
    static boolean enablePushToPassOnNewHeat(Class<?> cmdRaceClass, Object previousHeat)
            throws ReflectiveOperationException {
        Field heatField = cmdRaceClass.getField("heat");
        Object currentHeat = heatField.get(null);
        if (currentHeat == null || currentHeat == previousHeat) {
            return false;
        }
        Method getPushToPass = currentHeat.getClass().getMethod("getPushToPass");
        Object existing = getPushToPass.invoke(currentHeat);
        if (Boolean.TRUE.equals(existing)) {
            return false;
        }
        Method setPushToPass = currentHeat.getClass().getMethod("setPushToPass", Boolean.class);
        setPushToPass.invoke(currentHeat, Boolean.TRUE);
        return true;
    }
}
