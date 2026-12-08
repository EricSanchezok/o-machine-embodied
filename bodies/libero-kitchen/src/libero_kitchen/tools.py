"""System-2 domain tools dynamically mounted as `ext_embodied_b_libero_kitchen__*`."""

from __future__ import annotations

from typing import Any

from om_body_sdk import BodyToolPart, CapabilitySpec, InterruptPolicy

from libero_kitchen.world import SUPPORTED_SUITES, LiberoKitchenWorld


def domain_tool_specs() -> list[CapabilitySpec]:
    return [
        CapabilitySpec(
            name="list_tasks",
            description=(
                "List available LIBERO household kitchen/study tasks in a suite, including each "
                "task_id and exact canonical_instruction for SmolVLA."
            ),
            params_schema={
                "type": "object",
                "properties": {
                    "suite": {
                        "type": "string",
                        "enum": list(SUPPORTED_SUITES),
                        "description": "LIBERO suite name (default 'libero_spatial')",
                    }
                },
                "additionalProperties": False,
            },
            interrupt_policy=InterruptPolicy.CANCEL,
        ),
        CapabilitySpec(
            name="load_task",
            description=(
                "Load and settle a specific LIBERO household 3D scene and start a fresh MP4 "
                "recording for it. Returns the exact canonical_instruction to pass to set_directive."
            ),
            params_schema={
                "type": "object",
                "properties": {
                    "suite": {
                        "type": "string",
                        "enum": list(SUPPORTED_SUITES),
                    },
                    "task_id": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 9,
                    },
                    "recording_name": {
                        "type": "string",
                        "description": "Optional filename stem for the MP4 recording",
                    },
                },
                "required": ["suite", "task_id"],
                "additionalProperties": False,
            },
            interrupt_policy=InterruptPolicy.ATOMIC,
        ),
        CapabilitySpec(
            name="reset_task",
            description="Reset the currently loaded LIBERO household scene to its initial state.",
            params_schema={
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
            interrupt_policy=InterruptPolicy.ATOMIC,
        ),
        CapabilitySpec(
            name="get_task_status",
            description=(
                "Query exact simulation step count, end-effector pose, gripper state, video path, "
                "and whether check_success() reports task completion."
            ),
            params_schema={
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
            interrupt_policy=InterruptPolicy.CANCEL,
        ),
    ]


def handle_domain_tool(
    world: LiberoKitchenWorld,
    tool_name: str,
    args: dict[str, Any],
) -> tuple[list[BodyToolPart], bool]:
    if tool_name == "list_tasks":
        suite = str(args.get("suite") or "libero_spatial")
        tasks = world.list_tasks(suite)
        rows = [
            {
                "suite": t.suite,
                "task_id": t.task_id,
                "name": t.name,
                "canonical_instruction": t.canonical_instruction,
            }
            for t in tasks
        ]
        return [BodyToolPart.json_part({"suite": suite, "tasks": rows})], False

    if tool_name == "load_task":
        suite = str(args["suite"])
        task_id = int(args["task_id"])
        rec_name = args.get("recording_name")
        desc = world.load_task(suite, task_id, recording_name=rec_name)
        return [
            BodyToolPart.json_part(
                {
                    "loaded": True,
                    "suite": desc.suite,
                    "task_id": desc.task_id,
                    "name": desc.name,
                    "canonical_instruction": desc.canonical_instruction,
                    "status": world.status_dict(),
                }
            )
        ], False

    if tool_name == "reset_task":
        desc = world.reset_task()
        return [
            BodyToolPart.json_part(
                {
                    "reset": True,
                    "canonical_instruction": desc.canonical_instruction,
                    "status": world.status_dict(),
                }
            )
        ], False

    if tool_name == "get_task_status":
        return [BodyToolPart.json_part(world.status_dict())], False

    return [BodyToolPart.text_part(f"unknown domain tool '{tool_name}'")], True
