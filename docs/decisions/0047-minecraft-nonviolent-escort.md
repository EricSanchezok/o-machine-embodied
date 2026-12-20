# Separate permission to attack from the choice to protect

## Status

Accepted
Class: architecture

## Context and Problem Statement

A companion asked to avoid all retaliation selected a follow-only directive. It correctly excluded attacks, but also excluded assistance. The only immediate defences left were personal. During a ranged encounter the pair separated by over nineteen blocks. Seven damage events reached the companion. A later reunion could not undo those hits.

## Decision Drivers

Keep existing restrictions exact. Make the cost of leaving visible. Let the policy choose when to risk shielding another player. Do not infer success from an animation.

## Considered Options

- Add implicit rescue actions to every narrow allowlist.
- Turn nearby danger into an automatic dash to a companion.
- Separate the attack restriction from the job and offer a bounded defensive action.

## Decision Outcome

Choose the third option. `allow_attacks=false` can take authority away and can never expand an allowlist. A strict follow-only agreement remains strict. A shield action uses current exposure, a clear local step and the equipped shield. The same locomotion and offhand controls serve ordinary combat. The reflex still protects the avatar from a directly incoming impact. The companion, shooter and current owner of the controls must remain valid. Actual server evidence of a block and the companion's injuries stay separate.

## Pros and Cons of the Options

Expanding the allowlist would silently change old instructions. Automatic movement can cross a hazard, abandon a post or crowd the person trying to leave. Explicit shielding occupies the hand and risks drawing fire. Offering it only with local physical evidence limits the situations it covers, but preserves the need to decide whether and how to intervene.

## Links

- [Activity and observed effects](../specs/0019-minecraft-shared-activity-and-evidence.md)
- [Target identity and combat evidence](0045-minecraft-target-evidence.md)
