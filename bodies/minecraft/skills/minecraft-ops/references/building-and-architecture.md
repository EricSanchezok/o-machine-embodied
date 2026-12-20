# Design for use, then build from a reviewed plan

Use a single placement for a small fix. For connected structures, keep the brief, survey, generator and receipts in one workspace project. Keep the scale proportional to the request. Read the player's latest changes before committing or resuming.

## Design reasoning

1. **Rehearse a day.** Express the request as actions and views. Who arrives, where do they put a load down, who needs to pass them, what should be visible from the seat, where might an extension connect? Keep those acceptance checks separate from your drawing. A design revision cannot silently lower the original goal.
2. **Read the ground.** Approach on foot. Sample a volume spanning the approach, foundation, headroom, neighbouring structures and intended sight lines. Mark the stable contours, water edge, horizon, important trees, paths, private containers and places that must stay intact. An unseen area needs another viewpoint. Decide where small cuts, terraces, supports or a change of orientation best preserve the setting. Compare the cost of moving the building to the cost of moving the terrain.
3. **Resolve the route and the section together.** Start with the route carrying the most traffic. Draw arrival, turns, pauses and the return trip. Leave room at a door for the swing, a second person and a level landing. Trace the walking surface through stairs and adjoining floors. A route that climbs a step then immediately drops, a landing under a beam, a view at standing height blocked by a rail at sitting height and a chest under a full block all deserve a second pass. Reserve usable spaces before placing objects.
4. **Compare massing cheaply.** For a substantial project, try two different relationships between use and site before detailing. Vary the levels, entrance, span, courtyard or orientation. Hold viewpoint, scale and brief fixed. Look for a dominant silhouette, a secondary volume, an interval of open space and a clear entrance. Explain which compromise improves the player's routine. A new material alone rarely changes the spatial idea.
5. **Give construction a reason.** Align supports with loads and openings, choose a repeatable bay, and break rhythm where use changes. Carry an edge detail around a corner. Check the back, underside and roof silhouette from a distant path. Reinforce the existing landscape with a limited palette, a change of depth and texture at transitions. Preview the first bay before repeating expensive details.
6. **Make it lived in.** Arrange furniture into activity groups. Give a tool a nearby surface, storage a loading side, a gathering spot a focal point. Preserve room to operate and room to expand. Place modest pools of light at decisions, thresholds and work surfaces. Check night light independently of daylight. Confirm a real player can use the result.

## Survey and prototype

Work in a project folder under the workspace. Run small Python scripts with exec. Save bulky output to files and print a short summary. Read the script interfaces as needed.

```python
import os, sys

sys.path.insert(
    0, os.path.join(os.environ["OMACHINE_SKILLS_DIR"], "minecraft-ops", "scripts")
)
import mc_toolkit as mc
from mc_toolkit import design

# Define origin, lo and hi from the current survey. hi is exclusive.
site = mc.survey(lo, hi, folder="before")
design.checkpoint(".", "brief", goals=goals, protected=protected, origin=origin)
```

Volumes include states and collision boxes. Areas larger than 65,536 cells are tiled automatically. Wait for loaded terrain, move physically and rescan unknown or conflicting seams. Never interpret an unloaded column as a hole. Include approach paths and potential temporary supports in the survey. For visibility use the eye position of someone on the path or balcony. Check views again in the world.

## Express a design

Write a parameterised generator that emits plan.json. Keep dimensions, palette, bays, entrance, elevation, fixtures and intended clearances editable. X increases east, Z south, Y up. The world origin is fixed. Shapes, layers, and finally individual voxels write relative cells in that order. The last write to a cell wins, including its phase. Space and null in an ASCII layer leave cells alone. An unmapped dot explicitly clears a cell. Check every cleared area against the survey.

- Use `om-call minecraft design_blueprint --schema` for legal shape fields. Use foundation, walls, pitched_roof, arch, opening, staircase, cone, dome, cylinder, ellipse, line, shell or box when their geometry fits. Keep irregular transitions explicit. Check local coordinates after mirroring.
- Use `design.frame(point, origin=..., turns=..., mirror=..., facing=...)` to transform a point and its facing. Use `design.repeat(points,count,step)`, `design.curve(start,control,end)`, `design.footprint(outline_xz)` and `design.surface(site,columns_xz,bottom,top)` to derive a site-specific shape. Unknown surface heights remain None.
- Build toward stable support. Phase 0 precedes 1 through 16. Establish foundations and structural support before attached details. Close containment before placing liquids. Reserve cheap backing and a way down. For a project above 100,000 final cells or 2 MiB of input, divide into independently usable sections. Review the shared interfaces explicitly. Finish a section before replacing the active plan.
- Stairs face uphill. Translate the block state into the direction the user will face. For example, the high side of a bottom stair used as a backrest is behind the sitter. Trace the intended sightline from the low side. A bottom stair can ease ascent. An upside-down stair makes a different walking surface. Door orientation follows placement from outside. Torches, ladders and wall signs face away from support. Allow space for paired blocks. A powered mechanism needs a working activation route.

## Review one authoritative draft

```python
r = mc.review("plan.json", name, origin, folder="draft", site_radius=12)
plan, info = r["blob_data"], r["data"]
print(info["lint"]["errors"], info["lint"]["warnings"], info["missing"])
print(design.section(plan, "y", floor_y))
print(design.section(plan, "x", stair_x))
print(mc.check_walkability(plan, [entry], destinations, site=site, fixtures=fixtures))
```

Entry, destinations and fixtures here are relative cells. Use standing cells for routes, actual block coordinates for fixtures. Compare sections with the same bounds. For a text-only view, focus on the route, silhouette, clearance, occlusion and reported problems. If image inspection is available, look at the two isometrics, elevation, cutaway and floor plans. Keep alternatives in separate folders. A surface preview samples ±8 blocks vertically. Unknown columns and hidden spaces still need measurement.

Budget the whole design from the supplies the player actually offered. Compare `lint.materials.remaining_needed` with carried and accessible stock. The recipe outputs depend on acquiring `raw_shortage` first. A known chest may be distant, reserved or already empty. Check how many blocks a stack yields and how much the roof, interior and temporary work consume together. When resources are tight, compare a smaller footprint, a lighter roof or a substitute material before starting. Check the effect on the original uses and views.

The compiled JSON contains every resolved cell, including clearance. Keep the exact bytes of compiled.json with review.json. To make changes edit the source recipe and review again. The short reply contains a sample. A preview is a prediction. Check lint, material shortages and the route both ways before saving. Fix a problem in the generator, then preview again. If construction is still changing the site, pause that work before reviewing an edit. On changing site or revision, repeat the survey and review. To amend an active plan pass edit_revision to review, retaining its name and origin. To remove a prior cell explicitly clear it. Keep the original generator for renovations after archival.

## Build and hand over

1. Call `saved = mc.save_review("plan.json", "draft")` from the project folder. Use `saved["revision"]` as build_revision in set_directive with until.built=true. Do not guess the revision. Use materials for remaining costs. Check actual stock, take supplies in batches from agreed containers and craft missing items. Protect other people's work. Use server-authorised player capabilities and real inventory.
2. Keep a stable directive while work progresses. When movement stalls, check `feet_cell`, `blocks_below_feet` (one to four cells down, null when unknown), nearby exits, headroom and tracked supports. Confirm who owns a support and where you would land before removing it. Independent observation can continue. On a blocker inspect actual discrepancies, access, supports, inventory and the current stage. If missing information prevents progress, get a fresh measurement. Record any change of goal before resuming. Avoid reissuing identical calls without new evidence.
3. On completion, use inspect_blueprint with recheck=true for fresh evidence. Survey again and run `mc.diff_blueprint_vs_volume(plan, origin, after, before=site, protected=protected, temporary=temporary)`. Supply world coordinates for these lists. Compare signs, light and supports. With both surveys, `unattributed_sample` flags changed block types inside the plan bounds without asserting ownership. Check these against the work record and the player’s changes. Remove only verified temporary work. Supply `owned` for known work outside the design too. Compare actual paths with `mc.check_walkability(after, [world_entry], world_destinations, fixtures=world_fixtures)`.
4. Walk each important route both ways, operate fixtures and view the build from the approach and from inside. Check the original use cases. State what you actually did. Standing on a step proves access but does not prove a sitting interaction. After a manual fix compare the final survey with the saved plan, record the changed cells and explain any difference. Separate measured facts, unfinished work and uncertain results in your report. Retain the verified revision, findings and next step with design.checkpoint.

## Repair after a change

Read `server_status.project.terrain`. Use `terrain_offset` with `next_offset` for additional pages. Compare the complete affected area with the recorded originals, including attachments and nearby supports. Check the current surroundings before touching anything that may have been changed or occupied since. Secure permission for the repair. Restore supports before dependent blocks, then resurvey the whole area and recheck circulation, material, facing, open states and fixtures. Report substitutions, shortages and gaps in evidence explicitly. A sealed opening can still need work. Without a before record, ask what belongs there.
