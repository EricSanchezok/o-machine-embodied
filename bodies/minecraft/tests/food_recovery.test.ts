import { expect, it } from "vitest";
import { readSelf } from "../src/observation/read/self.js";
import { projectBrainView } from "../src/projection/brain_view.js";
import { projectPerceptionFrame } from "../src/projection/perception_frame.js";
import { SecretRedactor } from "../src/shared/redaction.js";
import { encounter } from "./fixtures/encounter.js";

function recovery() {
  const { bot, store, sense } = encounter();
  Object.assign(bot, { health: 10.3, food: 17, foodSaturation: 0 });
  const observe = () => {
    const input = {
      snapshot: sense({}), controlRevision: 3, blueprintProgress: null, activeExecution: null,
      redactor: new SecretRedactor(),
    };
    const local = projectPerceptionFrame(input);
    const brain = projectBrainView(input, store.lastDeath);
    return { local, brain, self: readSelf(bot, store) };
  };
  return { bot, observe };
}

it("keeps the same food shortfall after combat, even with no accessible food", () => {
  const { bot, observe } = recovery();
  for (const distance of [3, 120]) {
    bot.entities[4]!.position = bot.entity.position.offset(distance, 0, 0);
    const { local, brain, self } = observe();
    const cost = { minimum_food: 18, shortfall: 1, fast_requirements_met: false };
    expect(local.state).toHaveProperty("self.food_regen", cost);
    expect(brain.state).toHaveProperty("food_regen", cost);
    expect(self).toHaveProperty("food_regen", cost);
    expect(local.summary_text).toContain("food regen needs 18");
    expect(local.state).not.toHaveProperty("tactical_footing.regen_active");
  }
});

it.each([
  [0, 0, 18, false], [18, 0, 0, false], [19, 2, 0, false],
  [20, 0, 0, false], [20, 1, 0, true], [20, null, 0, null], [null, null, null, null],
])("shows requirements with food=%s, saturation=%s without claiming healing", (food, saturation, deficit, fast) => {
  const { bot, observe } = recovery();
  Object.assign(bot, { food, foodSaturation: saturation });
  expect(observe().brain.state).toHaveProperty("food_regen", {
    minimum_food: 18, shortfall: deficit, fast_requirements_met: fast,
  });
});

it.each([0, 20, null])("omits an inapplicable food estimate at health=%s", health => {
  const { bot, observe } = recovery();
  Object.assign(bot, { health });
  const { local, brain, self } = observe();
  expect(local.state).not.toHaveProperty("self.food_regen");
  expect(brain.state).not.toHaveProperty("food_regen");
  expect(self).not.toHaveProperty("food_regen");
});
