package dev.omachine.race;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class RaceDefaultsPluginTest {
    public static final class FakeHeat {
        private Boolean pushToPass = Boolean.FALSE;

        public Boolean getPushToPass() {
            return pushToPass;
        }

        public void setPushToPass(Boolean value) {
            this.pushToPass = value;
        }
    }

    public static final class FakeCommandRace {
        public static FakeHeat heat;
    }

    @BeforeEach
    void resetFake() {
        FakeCommandRace.heat = null;
    }

    @Test
    void matchesRaceCreateCommandVariantsOnly() {
        assertTrue(RaceDefaultsPlugin.isRaceCreateCommand("/race create East 3 0"));
        assertTrue(RaceDefaultsPlugin.isRaceCreateCommand("  /RACE   CREATE  Club "));
        assertTrue(RaceDefaultsPlugin.isRaceCreateCommand("/timingsystem:race create GP 5 1"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand("/race join"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand("/race start"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand("/race leave"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand("/race end"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand("/race"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand("/racer create East"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand("race create East"));
        assertFalse(RaceDefaultsPlugin.isRaceCreateCommand(null));
    }

    @Test
    void enablesPushToPassOnlyOnNewlyCreatedHeat() throws Exception {
        // Failed /race create leaving heat null
        assertFalse(RaceDefaultsPlugin.enablePushToPassOnNewHeat(FakeCommandRace.class, null));

        // Fresh heat created by /race create
        FakeHeat firstHeat = new FakeHeat();
        FakeCommandRace.heat = firstHeat;
        assertTrue(RaceDefaultsPlugin.enablePushToPassOnNewHeat(FakeCommandRace.class, null));
        assertEquals(Boolean.TRUE, firstHeat.getPushToPass());

        // Host manually turns nitro off and another /race create fails (same heat reference)
        firstHeat.setPushToPass(Boolean.FALSE);
        assertFalse(
                RaceDefaultsPlugin.enablePushToPassOnNewHeat(FakeCommandRace.class, firstHeat));
        assertEquals(Boolean.FALSE, firstHeat.getPushToPass());

        // Subsequent new race replaces heat reference -> nitro auto-enabled again
        FakeHeat secondHeat = new FakeHeat();
        FakeCommandRace.heat = secondHeat;
        assertTrue(
                RaceDefaultsPlugin.enablePushToPassOnNewHeat(FakeCommandRace.class, firstHeat));
        assertEquals(Boolean.TRUE, secondHeat.getPushToPass());
    }
}
