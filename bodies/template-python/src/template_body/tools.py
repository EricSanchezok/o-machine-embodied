"""Low-frequency System-2 domain tools exposed dynamically as `ext_embodied_b_template_body__*`."""

from __future__ import annotations

from typing import Any

from om_body_sdk import BodyToolPart, CapabilitySpec, InterruptPolicy

from template_body.world import TemplateWorld


def domain_tool_specs() -> list[CapabilitySpec]:
    return [
        CapabilitySpec(
            name="inspect_diagnostics",
            description="Return exact low-frequency diagnostics for the template Body.",
            params_schema={
                "type": "object",
                "properties": {
                    "include_history": {
                        "type": "boolean",
                        "description": "Include action counter details",
                    }
                },
                "additionalProperties": False,
            },
            interrupt_policy=InterruptPolicy.CANCEL,
        )
    ]


def handle_domain_tool(
    world: TemplateWorld,
    tool_name: str,
    args: dict[str, Any],
) -> tuple[list[BodyToolPart], bool]:
    if tool_name == "inspect_diagnostics":
        data = world.snapshot_dict()
        if not args.get("include_history", True):
            data.pop("tick_count", None)
        return [BodyToolPart.json_part(data)], False
    return [BodyToolPart.text_part(f"unknown tool '{tool_name}'")], True
