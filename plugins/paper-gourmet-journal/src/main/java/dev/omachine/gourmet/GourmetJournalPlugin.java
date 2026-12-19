package dev.omachine.gourmet;

import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.NamespacedKey;
import org.bukkit.Sound;
import org.bukkit.attribute.Attribute;
import org.bukkit.attribute.AttributeInstance;
import org.bukkit.attribute.AttributeModifier;
import org.bukkit.block.Block;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.command.TabCompleter;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.Player;
import io.papermc.paper.event.player.PlayerInventorySlotChangeEvent;
import org.bukkit.event.entity.ItemSpawnEvent;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.block.Action;
import org.bukkit.event.inventory.InventoryClickEvent;
import org.bukkit.event.inventory.InventoryDragEvent;
import org.bukkit.event.player.PlayerInteractEvent;
import org.bukkit.event.player.PlayerItemConsumeEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.inventory.EquipmentSlot;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.ShapelessRecipe;
import org.bukkit.inventory.meta.ItemMeta;
import org.bukkit.persistence.PersistentDataContainer;
import org.bukkit.persistence.PersistentDataType;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Paper 1.21.4 plugin providing:
 * <ul>
 *   <li>{@code /food} — unified interactive Gourmet Journal book & cross-addon tasting milestones.</li>
 *   <li>{@code /brewbook} (alias {@code /brecipes}) — pure Paper 1.21.4 BreweryX recipe GUI,
 *       craftable physical book ({@code BOOK + PAPER}), and plain-text search.</li>
 *   <li>{@code /kitchenbook} — pure Paper 1.21.4 EmakiCooking station recipe GUI & text list.</li>
 * </ul>
 */
public final class GourmetJournalPlugin extends JavaPlugin implements Listener, CommandExecutor, TabCompleter {

    private static final PlainTextComponentSerializer PLAIN = PlainTextComponentSerializer.plainText();

    private final Map<UUID, GourmetProgress> progressByPlayer = new HashMap<>();
    private final Map<UUID, ItemStack> pendingConsumes = new HashMap<>();
    private NamespacedKey healthModifierKey;
    private NamespacedKey bookTypeKey;
    private NamespacedKey brewBookRecipeKey;
    private File storageFile;

    private BreweryRecipeCatalog breweryCatalog = BreweryRecipeCatalog.empty();
    private KitchenRecipeCatalog kitchenCatalog = KitchenRecipeCatalog.empty();

    private boolean pluginEnabled = true;
    private boolean rewardsEnabled = true;
    private int foodsPerHeart = 10;
    private int maxBonusHearts = 5;
    private boolean broadcastMilestones = true;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        reloadSettings();
        this.healthModifierKey = new NamespacedKey(this, "gourmet_bonus_hearts");
        this.bookTypeKey = new NamespacedKey(this, "book_type");
        this.brewBookRecipeKey = new NamespacedKey(this, "tavern_brewbook");
        this.storageFile = new File(getDataFolder(), "players.yml");
        loadAllProgress();
        reloadCatalogs();
        registerPhysicalBookRecipe();

        getServer().getPluginManager().registerEvents(this, this);
        for (String name : List.of("food", "brewbook", "kitchenbook")) {
            var cmd = getCommand(name);
            if (cmd != null) {
                cmd.setExecutor(this);
                cmd.setTabCompleter(this);
            }
        }

        for (Player online : Bukkit.getOnlinePlayers()) {
            applyHealthBonus(online);
        }

        getLogger().info(
            "om-gourmet-journal ready (rewards=" + rewardsEnabled
                + ", foods_per_heart=" + foodsPerHeart
                + ", max_bonus_hearts=" + maxBonusHearts
                + ", brewery_recipes=" + breweryCatalog.all().size()
                + ", kitchen_recipes=" + kitchenCatalog.all().size()
                + ", tracked_players=" + progressByPlayer.size() + ")"
        );
    }

    @Override
    public void onDisable() {
        saveAllProgress();
    }

    private void reloadSettings() {
        reloadConfig();
        this.pluginEnabled = getConfig().getBoolean("enabled", true);
        this.rewardsEnabled = getConfig().getBoolean("rewards.enabled", true);
        this.foodsPerHeart = Math.max(1, getConfig().getInt("rewards.foods_per_heart", 10));
        this.maxBonusHearts = Math.max(0, Math.min(20, getConfig().getInt("rewards.max_bonus_hearts", 5)));
        this.broadcastMilestones = getConfig().getBoolean("rewards.broadcast_milestones", true);
    }

    private void reloadCatalogs() {
        File pluginsDir = getDataFolder().getParentFile();
        if (pluginsDir != null) {
            this.breweryCatalog = BreweryRecipeCatalog.loadFromFile(new File(pluginsDir, "BreweryX/recipes.yml"));
            this.kitchenCatalog = KitchenRecipeCatalog.loadFromDir(new File(pluginsDir, "EmakiCooking/recipes"));
        } else {
            this.breweryCatalog = BreweryRecipeCatalog.empty();
            this.kitchenCatalog = KitchenRecipeCatalog.empty();
        }
    }

    // EmakiCooking 2.0 applies structured names during assembly. Bind optional
    // models only to these outputs, leaving plain food and renamed items alone.
    private Integer dishModel(ItemStack item) {
        if (item == null || !item.hasItemMeta()) return null;
        var meta = item.getItemMeta();
        if (meta == null || meta.hasCustomModelData() || meta.hasItemModel()
            || !meta.hasDisplayName() || !meta.getPersistentDataContainer().has(
                new NamespacedKey("emaki", "cooking.snapshot"))) return null;
        return kitchenCatalog.modelFor(item.getType().getKey().getKey(), PLAIN.serialize(meta.displayName()));
    }

    @EventHandler(ignoreCancelled = true)
    public void decorateDrop(ItemSpawnEvent event) {
        ItemStack item = event.getEntity().getItemStack();
        Integer model = dishModel(item);
        if (model == null) return;
        item.editMeta(meta -> meta.setCustomModelData(model));
        event.getEntity().setItemStack(item);
    }

    @EventHandler
    public void decorateDish(PlayerInventorySlotChangeEvent event) {
        int slot = event.getSlot();
        if (slot < 0 || slot >= 36) return;
        Player player = event.getPlayer();
        ItemStack observed = event.getNewItemStack();
        Integer model = dishModel(observed);
        if (model == null) return;
        // Let the enclosing inventory transaction finish before changing metadata.
        getServer().getScheduler().runTask(this, () -> {
            if (!player.isOnline()) return;
            ItemStack current = player.getInventory().getItem(slot);
            if (current == null || !current.isSimilar(observed) || !model.equals(dishModel(current))) return;
            ItemStack decorated = current.clone();
            decorated.editMeta(meta -> meta.setCustomModelData(model));
            player.getInventory().setItem(slot, decorated);
        });
    }

    private void registerPhysicalBookRecipe() {
        Bukkit.removeRecipe(brewBookRecipeKey);
        ShapelessRecipe recipe = new ShapelessRecipe(
            brewBookRecipeKey,
            RecipeBookGui.createPhysicalBrewBook(bookTypeKey)
        );
        recipe.addIngredient(Material.BOOK);
        recipe.addIngredient(Material.PAPER);
        Bukkit.addRecipe(recipe);
    }

    /**
     * Snapshot the original consumed item at LOWEST priority BEFORE plugins like BreweryX
     * (running at HIGHEST) replace {@code event.setItem(new ItemStack(Material.POTION))}
     * to strip NBT/effects after handling custom drinks.
     */
    @EventHandler(priority = EventPriority.LOWEST)
    public void onConsumeSnapshot(PlayerItemConsumeEvent event) {
        if (!pluginEnabled) {
            return;
        }
        ItemStack original = event.getItem();
        if (original != null && !original.getType().isAir()) {
            pendingConsumes.put(event.getPlayer().getUniqueId(), original.clone());
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onConsume(PlayerItemConsumeEvent event) {
        Player player = event.getPlayer();
        ItemStack snapped = pendingConsumes.remove(player.getUniqueId());
        if (!pluginEnabled) {
            return;
        }
        ItemStack effective = snapped != null ? snapped : event.getItem();
        FoodIdentity identity = resolveItemIdentity(effective);
        if (identity == null) {
            return;
        }
        // In Creative mode, BreweryX handles BPlayer.drink(...) and cancels the vanilla event
        // so the player keeps the glass bottle; accept only that creative BreweryX case when cancelled.
        if (event.isCancelled()) {
            boolean isCreativeBrew = player.getGameMode() == org.bukkit.GameMode.CREATIVE
                && identity.canonicalId().startsWith("brewery:");
            if (!isCreativeBrew) {
                return;
            }
        }
        handleTaste(player, identity);
    }

    @EventHandler(priority = EventPriority.HIGH)
    public void onUsePhysicalBrewBook(PlayerInteractEvent event) {
        if (event.getHand() != EquipmentSlot.HAND) {
            return;
        }
        Action action = event.getAction();
        if (action != Action.RIGHT_CLICK_AIR && action != Action.RIGHT_CLICK_BLOCK) {
            return;
        }
        ItemStack item = event.getItem();
        if (item == null || item.getType() != Material.BOOK) {
            return;
        }
        ItemMeta meta = item.getItemMeta();
        if (meta == null) {
            return;
        }
        PersistentDataContainer pdc = meta.getPersistentDataContainer();
        if (!pdc.has(bookTypeKey, PersistentDataType.STRING)) {
            return;
        }
        if ("brewbook".equals(pdc.get(bookTypeKey, PersistentDataType.STRING))) {
            event.setCancelled(true);
            Player player = event.getPlayer();
            if (!player.hasPermission("om.gourmet.use")) {
                player.sendMessage(Component.text("你没有权限打开星野酒馆酒谱。", NamedTextColor.RED));
                return;
            }
            GourmetProgress progress = progressByPlayer.computeIfAbsent(player.getUniqueId(), k -> new GourmetProgress());
            RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.ALL, 0);
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onCakeBite(PlayerInteractEvent event) {
        if (!pluginEnabled || event.getAction() != Action.RIGHT_CLICK_BLOCK) {
            return;
        }
        Block block = event.getClickedBlock();
        if (block == null) {
            return;
        }
        Material mat = block.getType();
        if (mat != Material.CAKE && !mat.name().endsWith("_CANDLE_CAKE")) {
            return;
        }
        Player player = event.getPlayer();
        if (player.getFoodLevel() >= 20 && player.getGameMode() != org.bukkit.GameMode.CREATIVE) {
            return;
        }
        handleTaste(player, new FoodIdentity("vanilla:cake", "Cake", FoodIdentity.CATEGORY_VANILLA));
    }

    @EventHandler(priority = EventPriority.HIGHEST)
    public void onGuiClick(InventoryClickEvent event) {
        if (!(event.getView().getTopInventory().getHolder() instanceof RecipeBookGui.Holder holder)) {
            return;
        }
        event.setCancelled(true);
        if (!(event.getWhoClicked() instanceof Player player)) {
            return;
        }
        int rawSlot = event.getRawSlot();
        if (rawSlot < 45 || rawSlot >= 54) {
            return;
        }
        GourmetProgress progress = progressByPlayer.computeIfAbsent(player.getUniqueId(), k -> new GourmetProgress());

        if (holder.mode() == RecipeBookGui.ViewMode.BREWERY) {
            switch (rawSlot) {
                case 45 -> {
                    if (holder.page() > 0) {
                        RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, holder.category(), holder.page() - 1);
                    }
                }
                case 46 -> RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.ALL, 0);
                case 47 -> RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.PRACTICAL, 0);
                case 48 -> RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.WORLD, 0);
                case 49 -> RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.PARTY, 0);
                case 50 -> RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.CLASSIC, 0);
                case 51 -> RecipeBookGui.openKitchenBook(player, kitchenCatalog);
                case 52 -> openJournalBookDeferred(player, progress);
                case 53 -> RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, holder.category(), holder.page() + 1);
                default -> {}
            }
        } else {
            switch (rawSlot) {
                case 51 -> RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.ALL, 0);
                case 52 -> openJournalBookDeferred(player, progress);
                default -> {}
            }
        }
    }

    @EventHandler(priority = EventPriority.HIGHEST)
    public void onGuiDrag(InventoryDragEvent event) {
        if (event.getView().getTopInventory().getHolder() instanceof RecipeBookGui.Holder) {
            event.setCancelled(true);
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onJoin(PlayerJoinEvent event) {
        pendingConsumes.remove(event.getPlayer().getUniqueId());
        applyHealthBonus(event.getPlayer());
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onRespawn(PlayerRespawnEvent event) {
        Player player = event.getPlayer();
        Bukkit.getScheduler().runTaskLater(this, () -> {
            if (player.isOnline()) {
                applyHealthBonus(player);
            }
        }, 2L);
    }

    private void openJournalBookDeferred(Player player, GourmetProgress progress) {
        player.closeInventory();
        Bukkit.getScheduler().runTask(this, () -> {
            if (player.isOnline()) {
                player.openBook(GourmetBookBuilder.buildBook(
                    player.getName(),
                    progress,
                    rewardsEnabled,
                    foodsPerHeart,
                    maxBonusHearts,
                    breweryCatalog.all().size(),
                    kitchenCatalog.all().size()
                ));
            }
        });
    }

    private void handleTaste(Player player, FoodIdentity identity) {
        GourmetProgress progress = progressByPlayer.computeIfAbsent(player.getUniqueId(), k -> new GourmetProgress());
        GourmetProgress.TasteOutcome outcome = progress.recordTaste(
            identity,
            rewardsEnabled,
            foodsPerHeart,
            maxBonusHearts
        );
        if (!outcome.isNew()) {
            return;
        }

        savePlayerProgress(player.getUniqueId(), progress);

        String nextSuffix = (rewardsEnabled && outcome.foodsUntilNextHeart() > 0)
            ? ("（再尝 " + outcome.foodsUntilNextHeart() + " 种可 +1 ❤）")
            : "";
        player.sendActionBar(
            Component.text(
                "🍽 新美味打卡：「" + identity.displayName() + "」· 已收集 " + outcome.totalUnique() + " 种" + nextSuffix,
                NamedTextColor.GOLD
            )
        );

        if (outcome.unlockedNewHeart()) {
            applyHealthBonus(player);
            player.playSound(player.getLocation(), Sound.UI_TOAST_CHALLENGE_COMPLETE, 0.7f, 1.15f);
            Component milestoneMsg = Component.text(
                "✨ 美食家里程碑！" + player.getName() + " 尝遍第 " + outcome.totalUnique()
                    + " 种美味【" + identity.displayName() + "】，永久生命上限 +"
                    + outcome.currentBonusHearts() + " ❤！",
                NamedTextColor.YELLOW
            );
            if (broadcastMilestones) {
                Bukkit.broadcast(milestoneMsg);
            } else {
                player.sendMessage(milestoneMsg);
            }
        }
    }

    private void applyHealthBonus(Player player) {
        AttributeInstance attr = player.getAttribute(Attribute.MAX_HEALTH);
        if (attr == null) {
            return;
        }
        AttributeModifier existing = attr.getModifier(healthModifierKey);
        if (existing != null) {
            attr.removeModifier(existing);
        }
        if (!pluginEnabled || !rewardsEnabled) {
            return;
        }
        GourmetProgress progress = progressByPlayer.get(player.getUniqueId());
        int bonusHearts = progress == null
            ? 0
            : GourmetProgress.calculateBonusHearts(progress.totalUnique(), true, foodsPerHeart, maxBonusHearts);
        if (bonusHearts > 0) {
            attr.addModifier(
                new AttributeModifier(
                    healthModifierKey,
                    bonusHearts * 2.0,
                    AttributeModifier.Operation.ADD_NUMBER
                )
            );
        }
    }

    private FoodIdentity resolveItemIdentity(ItemStack item) {
        if (item == null || item.getType().isAir()) {
            return null;
        }
        String materialKey = item.getType().getKey().asString();
        String itemModelKey = null;
        String breweryRecipe = null;
        boolean isBrewery = false;
        String customName = null;

        ItemMeta meta = item.getItemMeta();
        if (meta != null) {
            if (meta.hasItemModel()) {
                NamespacedKey model = meta.getItemModel();
                if (model != null) {
                    itemModelKey = model.asString();
                }
            }
            if (meta.hasDisplayName()) {
                Component disp = meta.displayName();
                if (disp != null) {
                    customName = PLAIN.serialize(disp);
                }
            } else if (meta.hasItemName()) {
                customName = PLAIN.serialize(meta.itemName());
            }

            PersistentDataContainer pdc = meta.getPersistentDataContainer();
            for (NamespacedKey key : pdc.getKeys()) {
                String ns = key.getNamespace().toLowerCase(Locale.ROOT);
                String k = key.getKey().toLowerCase(Locale.ROOT);
                if (ns.startsWith("brewery") || k.startsWith("brew")) {
                    isBrewery = true;
                    if (k.contains("recipe") && pdc.has(key, PersistentDataType.STRING)) {
                        String val = pdc.get(key, PersistentDataType.STRING);
                        if (val != null && !val.isBlank()) {
                            breweryRecipe = val;
                        }
                    }
                }
            }
        }

        // Collapse all 3 BreweryX quality tier display names (low / normal / high) onto the
        // single canonical BreweryX recipe id & normal display name so tasting any tier marks
        // the drink once and lights up its badge in /brewbook.
        if (isBrewery && breweryRecipe == null && customName != null && !customName.isBlank()) {
            BreweryRecipeCatalog.BreweryRecipe matched = breweryCatalog.findByVariantName(customName);
            if (matched != null) {
                breweryRecipe = matched.id();
                customName = matched.displayName();
            }
        }

        return FoodIdentity.resolve(
            itemModelKey,
            breweryRecipe,
            isBrewery,
            customName,
            materialKey,
            item.getType().name().toLowerCase(Locale.ROOT)
        );
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        String cmdName = command.getName().toLowerCase(Locale.ROOT);
        if (cmdName.equals("brewbook")) {
            return handleBrewBookCommand(sender, args);
        }
        if (cmdName.equals("kitchenbook")) {
            return handleKitchenBookCommand(sender, args);
        }
        return handleFoodCommand(sender, args);
    }

    private boolean handleFoodCommand(CommandSender sender, String[] args) {
        if (args.length > 0 && args[0].equalsIgnoreCase("reload")) {
            if (!sender.hasPermission("om.gourmet.admin")) {
                sender.sendMessage(Component.text("你没有权限重载美食手账配置。", NamedTextColor.RED));
                return true;
            }
            reloadSettings();
            reloadCatalogs();
            for (Player online : Bukkit.getOnlinePlayers()) {
                applyHealthBonus(online);
            }
            sender.sendMessage(Component.text(
                "om-gourmet-journal 已重载（酒馆配方 " + breweryCatalog.all().size()
                    + " 款，厨具配方 " + kitchenCatalog.all().size() + " 道）。",
                NamedTextColor.GREEN
            ));
            return true;
        }

        if (args.length > 0 && args[0].equalsIgnoreCase("brew")) {
            return handleBrewBookCommand(sender, Arrays.copyOfRange(args, 1, args.length));
        }
        if (args.length > 0 && args[0].equalsIgnoreCase("kitchen")) {
            return handleKitchenBookCommand(sender, Arrays.copyOfRange(args, 1, args.length));
        }

        if (!(sender instanceof Player player)) {
            sender.sendMessage("Usage: /food [text|brew|kitchen|reload] (run as a player to open journal)");
            return true;
        }
        if (!player.hasPermission("om.gourmet.use")) {
            player.sendMessage(Component.text("你没有权限查看美食手账。", NamedTextColor.RED));
            return true;
        }

        GourmetProgress progress = progressByPlayer.computeIfAbsent(player.getUniqueId(), k -> new GourmetProgress());
        if (args.length > 0 && args[0].equalsIgnoreCase("text")) {
            for (String line : GourmetBookBuilder.buildPlainTextSummary(
                player.getName(), progress, rewardsEnabled, foodsPerHeart, maxBonusHearts,
                breweryCatalog.all().size(), kitchenCatalog.all().size()
            )) {
                player.sendMessage(Component.text(line, NamedTextColor.GOLD));
            }
            return true;
        }

        player.openBook(GourmetBookBuilder.buildBook(
            player.getName(), progress, rewardsEnabled, foodsPerHeart, maxBonusHearts,
            breweryCatalog.all().size(), kitchenCatalog.all().size()
        ));
        return true;
    }

    private boolean handleBrewBookCommand(CommandSender sender, String[] args) {
        if (!sender.hasPermission("om.gourmet.use")) {
            sender.sendMessage(Component.text("你没有权限查看星野酒馆酒谱。", NamedTextColor.RED));
            return true;
        }

        if (args.length > 0 && args[0].equalsIgnoreCase("text")) {
            String query = args.length > 1
                ? String.join(" ", Arrays.copyOfRange(args, 1, args.length)).trim()
                : "";
            GourmetProgress progress = (sender instanceof Player p)
                ? progressByPlayer.get(p.getUniqueId())
                : null;
            List<BreweryRecipeCatalog.BreweryRecipe> matches = breweryCatalog.search(query);
            if (matches.isEmpty()) {
                sender.sendMessage(Component.text("未找到包含「" + query + "」的酒馆配方。", NamedTextColor.YELLOW));
                return true;
            }
            sender.sendMessage(Component.text(
                "=== 星野酒馆酒谱" + (query.isEmpty() ? "" : " · 搜索「" + query + "」")
                    + " (共 " + matches.size() + " 款) ===",
                NamedTextColor.GOLD
            ));
            int limit = query.isEmpty() ? Math.min(15, matches.size()) : Math.min(20, matches.size());
            for (int i = 0; i < limit; i++) {
                BreweryRecipeCatalog.BreweryRecipe r = matches.get(i);
                boolean tasted = progress != null && progress.entries().containsKey(r.canonicalFoodId());
                sender.sendMessage(Component.text(BreweryRecipeCatalog.formatCompactTextLine(r, tasted), NamedTextColor.YELLOW));
            }
            if (matches.size() > limit) {
                sender.sendMessage(Component.text(
                    "……还有 " + (matches.size() - limit) + " 款，输入 /brewbook text <关键词> 筛选，或 /brewbook 打开完整图形书。",
                    NamedTextColor.GRAY
                ));
            }
            return true;
        }

        if (!(sender instanceof Player player)) {
            sender.sendMessage("Use '/brewbook text [query]' from console, or '/brewbook' in-game.");
            return true;
        }

        if (args.length > 0 && (args[0].equalsIgnoreCase("give") || args[0].equalsIgnoreCase("givebook"))) {
            ItemStack book = RecipeBookGui.createPhysicalBrewBook(bookTypeKey);
            Map<Integer, ItemStack> overflow = player.getInventory().addItem(book);
            for (ItemStack drop : overflow.values()) {
                player.getWorld().dropItemNaturally(player.getLocation(), drop);
            }
            player.sendMessage(Component.text("已发放实体《星野酒馆酒谱》，手持右键即可随时翻阅！", NamedTextColor.GREEN));
            return true;
        }

        GourmetProgress progress = progressByPlayer.computeIfAbsent(player.getUniqueId(), k -> new GourmetProgress());
        RecipeBookGui.openBreweryBook(player, breweryCatalog, progress, BreweryRecipeCatalog.Category.ALL, 0);
        return true;
    }

    private boolean handleKitchenBookCommand(CommandSender sender, String[] args) {
        if (!sender.hasPermission("om.gourmet.use")) {
            sender.sendMessage(Component.text("你没有权限查看中式厨具食谱。", NamedTextColor.RED));
            return true;
        }

        if (args.length > 0 && args[0].equalsIgnoreCase("text")) {
            List<KitchenRecipeCatalog.KitchenRecipe> list = kitchenCatalog.all();
            sender.sendMessage(Component.text("=== 中式物理厨具食谱 (" + list.size() + " 道) ===", NamedTextColor.GOLD));
            for (KitchenRecipeCatalog.KitchenRecipe r : list) {
                sender.sendMessage(Component.text(KitchenRecipeCatalog.formatCompactTextLine(r), NamedTextColor.YELLOW));
            }
            return true;
        }

        if (!(sender instanceof Player player)) {
            sender.sendMessage("Use '/kitchenbook text' from console, or '/kitchenbook' in-game.");
            return true;
        }
        RecipeBookGui.openKitchenBook(player, kitchenCatalog);
        return true;
    }

    @Override
    public List<String> onTabComplete(CommandSender sender, Command command, String alias, String[] args) {
        String cmdName = command.getName().toLowerCase(Locale.ROOT);
        if (cmdName.equals("food")) {
            if (args.length == 1) {
                if (sender.hasPermission("om.gourmet.admin")) {
                    return List.of("text", "brew", "kitchen", "reload");
                }
                return List.of("text", "brew", "kitchen");
            }
            return List.of();
        }
        if (cmdName.equals("brewbook")) {
            if (args.length == 1) {
                return List.of("open", "give", "givebook", "text");
            }
            return List.of();
        }
        if (cmdName.equals("kitchenbook") && args.length == 1) {
            return List.of("text");
        }
        return List.of();
    }

    private void loadAllProgress() {
        progressByPlayer.clear();
        if (!storageFile.exists()) {
            return;
        }
        YamlConfiguration yaml = YamlConfiguration.loadConfiguration(storageFile);
        ConfigurationSection players = yaml.getConfigurationSection("players");
        if (players == null) {
            return;
        }
        for (String uuidStr : players.getKeys(false)) {
            try {
                UUID uuid = UUID.fromString(uuidStr);
                ConfigurationSection tastedSection = players.getConfigurationSection(uuidStr + ".tasted");
                if (tastedSection == null) {
                    continue;
                }
                GourmetProgress progress = new GourmetProgress();
                for (String key : tastedSection.getKeys(false)) {
                    String canonicalId = tastedSection.getString(key + ".id", key);
                    String name = tastedSection.getString(key + ".name", canonicalId);
                    String category = tastedSection.getString(key + ".category", FoodIdentity.CATEGORY_VANILLA);
                    progress.loadEntry(canonicalId, name, category);
                }
                progressByPlayer.put(uuid, progress);
            } catch (IllegalArgumentException ignored) {
                // Ignore malformed UUID keys
            }
        }
    }

    private void savePlayerProgress(UUID uuid, GourmetProgress progress) {
        YamlConfiguration yaml = storageFile.exists()
            ? YamlConfiguration.loadConfiguration(storageFile)
            : new YamlConfiguration();
        writePlayerSection(yaml, uuid, progress);
        writeYamlSafe(yaml);
    }

    private void saveAllProgress() {
        if (progressByPlayer.isEmpty() && !storageFile.exists()) {
            return;
        }
        YamlConfiguration yaml = new YamlConfiguration();
        for (Map.Entry<UUID, GourmetProgress> entry : progressByPlayer.entrySet()) {
            writePlayerSection(yaml, entry.getKey(), entry.getValue());
        }
        writeYamlSafe(yaml);
    }

    private void writePlayerSection(YamlConfiguration yaml, UUID uuid, GourmetProgress progress) {
        String base = "players." + uuid + ".tasted";
        yaml.set(base, null);
        int idx = 0;
        for (Map.Entry<String, GourmetProgress.TastedEntry> item : progress.entries().entrySet()) {
            String node = base + ".e" + (idx++);
            yaml.set(node + ".id", item.getKey());
            yaml.set(node + ".name", item.getValue().displayName());
            yaml.set(node + ".category", item.getValue().category());
        }
    }

    private void writeYamlSafe(YamlConfiguration yaml) {
        try {
            File parent = storageFile.getParentFile();
            if (parent != null && !parent.exists()) {
                parent.mkdirs();
            }
            yaml.save(storageFile);
        } catch (IOException e) {
            getLogger().warning("Failed to save Gourmet Journal players.yml: " + e.getMessage());
        }
    }
}
