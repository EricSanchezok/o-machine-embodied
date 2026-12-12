# Minecraft companion guidance

Artifact-Version: 1
Status: Implemented

## Intent

Keep player messages, observations and tool descriptions useful to a companion with a limited set of actions.

## Contract

Preserve speaker, channel, scene, urgency and the effect on ongoing movement. Describe the situation without instructing the recipient to invoke other tools. Keep safety, exact action selection, outcome verification and communication guidance in the skill and the applicable operation descriptions. Preserve the Body protocol, game actions and player privacy.

## Plan

Revise the skill, handshake descriptions and chat and notice summaries together.

## Verification

Exercise a player message and a server notice, check that both retain their source and that neither supplies a list of commands. Check the handshake and run the existing adapter suite.

## Evidence

[Chat, server notices and action tests](../../bodies/minecraft/tests/minecraft.test.ts) cover source separation and preservation of ongoing movement. [Handshake](../../bodies/minecraft/src/interface/handshake.ts) publishes the guidance.
