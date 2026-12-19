package dev.omachine.packupdater.fabric;

import com.terraformersmc.modmenu.api.ConfigScreenFactory;
import com.terraformersmc.modmenu.api.ModMenuApi;

/**
 * Optional ModMenu integration allowing players to open the O-Machine update modal anytime from
 * the Mods list (compile-only dependency; never required at runtime).
 */
public final class ModMenuIntegration implements ModMenuApi {
    @Override
    public ConfigScreenFactory<?> getModConfigScreenFactory() {
        return UpdateModalScreen::new;
    }
}
