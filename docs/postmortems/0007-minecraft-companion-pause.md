# A stationary companion triggered repeated climbs and returns

Artifact-Version: 1

## Executive summary

After a fight the Body kept jumping up and down next to a stationary player. An idle observation selected a valid standing place that would break contact. Following correctly pulled the Body back, which immediately made the observation eligible again. Tests had covered standing places and reunion separately. Optional steps now check the journey's contact rule before leaving.

## Summary

One replay with an unchanged follow command and a stationary partner covered 37.66 blocks in 21.5 seconds. The Body climbed back to the same level seven times. Continuous execution looked healthy in the session trace.

## Timeline

- A separate observer recorded repeated elevation changes after the last enemy disappeared. The selected action remained follow.
- Recreating the block layout and logging the intended displacement exposed transitions from interest to reunion during takeoff.
- An isolated replay from four starting poses reproduced the loop. With the contact check, both elevated starts descended once and both lower starts stayed on their level.

## Root cause

The candidate scorer checked local support and distance. The follow controller also needed a usable corridor to the partner. The optional step could invoke the route planner even when the leader had not moved. Its cancellation cleared the interest without applying the ordinary pacing interval.

## Guardrails

- [Companion pause tests](../../bodies/minecraft/tests/companion_pause.test.ts) cover changed height, separation, a blocked return, an obstruction beyond the first stride, interruption, rain and a new departure.
- [Ambient presence tests](../../bodies/minecraft/tests/ambient.test.ts) protect reachable glances, movement, weather and cancellation.
- [Decision on optional movement](../decisions/0052-minecraft-companion-pauses.md) records which actions can initiate navigation.
