<p align="center">
  <picture>
    <source media="(max-width: 620px)" srcset="docs/assets/home/banner-compact.svg">
    <img src="docs/assets/home/banner.svg" width="100%" alt="O-Machine Embodied — Give your agent a body.">
  </picture>
</p>

<p align="center">
  <a href="#get-started"><strong>Get Started</strong></a> ·
  <a href="#choose-a-world">Worlds</a> ·
  <a href="#bring-your-own-world">SDKs</a> ·
  <a href="https://github.com/EricSanchezok/o-machine">O-Machine</a> ·
  <a href="https://arxiv.org/abs/2612.34304">Paper</a>
</p>

<picture>
  <source media="(max-width: 620px)" srcset="docs/assets/home/principles-compact.svg">
  <img src="docs/assets/home/principles.svg" width="100%" alt="See the World — Look through a wrist camera or check what’s inside a chest. Act in Real Time — A fast control loop reacts to changes while your agent plans ahead. Build Your Own — Connect a new environment or bring your own control policy.">
</picture>

## Choose a world

A **Body** connects [O-Machine](https://github.com/EricSanchezok/o-machine) to a world. It defines what your agent can sense and do there.

<p align="center">
  <a href="bodies/minecraft/"><picture>
    <source media="(max-width: 620px)" srcset="docs/assets/home/minecraft.svg" width="100%">
    <img src="docs/assets/home/minecraft.svg" width="48%" align="top" alt="Minecraft — Join a Java server together. Gather wood, craft tools and build a cabin by the river.">
  </picture></a> &nbsp;&nbsp;
  <a href="bodies/libero-kitchen/"><picture>
    <source media="(max-width: 620px)" srcset="docs/assets/home/libero-kitchen.svg" width="100%">
    <img src="docs/assets/home/libero-kitchen.svg" width="48%" align="top" alt="LIBERO Kitchen — Guide a simulated Franka arm using a wrist camera and a view of the counter.">
  </picture></a>
</p>

## “Can you pass me an apple?”

In Minecraft, your agent walks over, checks for obstacles and tosses you an apple.

<p align="center">
  <img src="docs/assets/home/apple.svg" width="100%" alt="A capybara in a green scarf tosses a red apple to a player on a wooden bridge over a river.">
</p>

If you step back, the apple might land on the bridge. **The handoff only counts when you pick it up.**

<details>
<summary>How does the agent know?</summary>

The Minecraft Body checks for a pickup event from the intended player. If it can’t confirm the pickup in time, the [give action](bodies/minecraft/src/action/skills/logistics/inventory_ops.ts#L391-L419) reports `tossed_uncollected`. The agent can then check where the apple went.

</details>

## Get started

Try the [starter Body](bodies/template-python/) with **uv** and **Python 3.10+**. This checks the adapter’s handshake locally, without a model or an O-Machine server.

```sh
git clone https://github.com/EricSanchezok/o-machine-embodied.git
cd o-machine-embodied/bodies/template-python
uv run om-body-check --module template_body.adapter
```

To enter a world, start [O-Machine](https://github.com/EricSanchezok/o-machine#get-started) with the [Embodied extension](https://github.com/EricSanchezok/o-machine/blob/main/deploy/README.md#installing--upgrading-extensions-at-runtime) and follow a setup guide.

- **Minecraft** — [Connect to a server](bodies/minecraft/README.md) or host [Companion SMP](bodies/minecraft/docker/companion-smp/README.md) with the matching [client pack](bodies/minecraft/client-pack/README.md).
- **LIBERO Kitchen** — Start [SmolVLA](cerebellums/smolvla/README.md) and connect the [simulated arm](bodies/libero-kitchen/README.md).

## From words to motion

**“Put the black bowl on the plate.”** In LIBERO Kitchen, three parts of the system work together to turn that request into a sequence of movements.

<picture>
  <source media="(max-width: 620px)" srcset="docs/assets/home/motion-compact.svg">
  <img src="docs/assets/home/motion.svg" width="100%" alt="Brain — Looks at the scene and sets the goal for the arm. Cerebellum — SmolVLA reads both cameras and the arm’s state to predict the next moves. Body — Moves the arm in MuJoCo and sends back fresh images and sensor readings.">
</picture>

The loop continues as the bowl moves. When the simulator signals success, the Brain can check the camera view before moving on.

The [O-Machine paper](https://arxiv.org/abs/2612.34304) describes the asynchronous agent harness behind these interactions.

[How the control loop works](docs/dual-brain-patterns.md) · [Architecture](docs/architecture.md)

## Bring your own world

In the [starter world](bodies/template-python/src/template_body/world.py), your agent can move forward or turn left. Imagine using those two actions to steer a rover through a maze.

<picture>
  <source media="(max-width: 620px)" srcset="docs/assets/home/rover-compact.svg" width="96%">
  <img src="docs/assets/home/rover.svg" width="36%" align="left" alt="A sketch of a small camera rover with a green chassis and an apple flag.">
</picture>

**Give it a new sensor**<br>Expose distance readings in a [Body adapter](docs/guide-new-body.md) using the [Python](sdks/python/) or [TypeScript](sdks/typescript/) SDK.

**Teach it to steer**<br>Use a [custom Cerebellum](docs/guide-new-cerebellum.md) to choose when to turn as the rover approaches a wall.

<br clear="left">

[Body protocol](protocol/om-body-0-beta.md) · [Cerebellum API](protocol/cerebellum-http-v1.md) · [Compatibility](protocol/compatibility.md) · [Catalog](catalog.json)

## Community & license

What world should we visit next? [Share an idea](https://github.com/EricSanchezok/o-machine-embodied/issues) or [contribute an adapter](CONTRIBUTING.md).

[MIT license](LICENSE)&nbsp; · &nbsp;<a href="https://www.sii.edu.cn/"><img src="docs/assets/home/sii.png" width="84" align="absmiddle" alt="上海创智学院 · Shanghai Innovation Institute"></a>
