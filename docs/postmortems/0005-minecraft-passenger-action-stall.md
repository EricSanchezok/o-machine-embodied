# A passenger turn held the Minecraft action queue

Artifact-Version: 1

## Executive summary

A passenger could still observe the world but could neither operate a control nor exit the vehicle. A driver wait depended on walking updates that stop during a ride. Mocked turns and successful query responses masked the failure. The regression now exercises actual driver plugins and verifies the next action after interruption.

## Summary

After mounting, the first block interaction exceeded its deadline. Later physical commands queued behind it, including dismount. Stopping execution cleared visible activity. Reconnecting the game retained the blocked queue. A hostile mob killed the avatar before normal control returned.

## Timeline

1. The server confirmed a mounted passenger. The initial click timed out while queries still returned the seat and surroundings.
2. Emergency stop and a new game connection failed to restore physical control.
3. Restarting the Minecraft Body restored a turn. The agent recovered its own grave and checked inventory.
4. Isolated trials on foot and in two kinds of seats separated the rotation dependency from the block type. Waking an abandoned driver wait could release a stale click in the reproduction. There was no proof of such a delayed click on the live server.

## Root cause

Mineflayer 4.39.0 suspends movement updates while mounted. Its ordinary block activation awaits a non-forced turn that can depend on a movement event. The Body marked the click submitted before that wait. Execution cancellation was cooperative and queue ownership ended only when the underlying promise settled. Clearing the active label could therefore give a false impression of recovery.

## Guardrails

[Passenger transport tests](../../bodies/minecraft/tests/passenger_actions.test.ts) run the installed physics and inventory plugins. They require ordered rotation and click, no passenger position injection, observable power state and no delayed click after stop. [Motor queue tests](../../bodies/minecraft/tests/action_interruption.test.ts) hold a driver beyond cancellation, require retirement before handing off, and check that a late return cannot affect a replacement. Keep the direct and translated server check in [the verification contract](../specs/0018-minecraft-placement-ownership.md).
