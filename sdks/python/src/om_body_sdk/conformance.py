"""Protocol conformance checker (`om-body-check`) for `om-body/0-beta` Body Adapters."""

from __future__ import annotations

import argparse
import importlib
import json
import re
import sys

from om_body_sdk.contract import (
    BODY_PROTOCOL_VERSION,
    MAX_CEREBELLUM_GUIDANCE_BYTES,
    MAX_HANDSHAKE_SCHEMA_BYTES,
    MAX_REMOTE_SKILLS_PER_EXTENSION,
    MAX_SKILL_FILES,
    MAX_SKILL_PATH_LEN,
    MAX_SKILL_TOTAL_BYTES,
    SKILL_ENTRY_FILE,
    ActionMode,
    BodyHandshake,
)
from om_body_sdk.ombf import MediaFrameHeader, MediaKindByte, decode_ombf_frame, encode_ombf_frame

_BODY_ID_RE = re.compile(r"^[a-zA-Z0-9._-]{1,64}$")
_TOOL_NAME_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
_SKILL_NAME_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "con",
        "prn",
        "aux",
        "nul",
        *(f"com{i}" for i in range(1, 10)),
        *(f"lpt{i}" for i in range(1, 10)),
    }
)


def is_valid_skill_file_path(file_path: str) -> bool:
    """Validates a normalized POSIX relative path inside a Body skill directory tree."""
    if (
        not file_path
        or len(file_path.encode("utf-8")) > MAX_SKILL_PATH_LEN
        or file_path.startswith("/")
        or file_path.endswith("/")
        or "\\" in file_path
    ):
        return False
    for segment in file_path.split("/"):
        if (
            not segment
            or segment in (".", "..")
            or segment.endswith(" ")
            or segment.endswith(".")
        ):
            return False
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F or ch in ':*?"<>|' for ch in segment):
            return False
        stem = segment.split(".", 1)[0].lower()
        if stem in _WINDOWS_RESERVED_NAMES:
            return False
    return True


def validate_handshake(handshake: BodyHandshake) -> list[str]:
    """Statically validates a `BodyHandshake` against `oms-ext-embodied` server rules.

    Returns a list of human-readable errors (empty list means 100% compliant).
    """
    errors: list[str] = []
    if handshake.protocol_version != BODY_PROTOCOL_VERSION:
        errors.append(
            f"protocol_version must be '{BODY_PROTOCOL_VERSION}', "
            f"got '{handshake.protocol_version}'"
        )
    body_id = handshake.body_id.strip()
    if (
        not _BODY_ID_RE.match(body_id)
        or body_id.lower() == "none"
        or body_id.startswith(".")
        or body_id.endswith(".")
        or ".." in body_id
    ):
        errors.append(f"invalid body_id '{handshake.body_id}'")
    if not handshake.display_name.strip():
        errors.append("display_name must not be empty")
    if handshake.max_rate_hz < 1:
        errors.append(f"max_rate_hz must be >= 1, got {handshake.max_rate_hz}")
    if not handshake.supported_action_modes:
        errors.append("supported_action_modes must contain at least one mode")

    if ActionMode.ACTION_CHUNK in handshake.supported_action_modes:
        if handshake.action_space_spec is None:
            errors.append("action_space_spec is required when supporting action_chunk")
        else:
            spec = handshake.action_space_spec
            if not spec.action_space_id.strip():
                errors.append("action_space_spec.action_space_id must not be empty")
            if spec.dt_ms < 1 or spec.horizon < 1 or not spec.dimensions:
                errors.append("action_space_spec requires dt_ms>=1, horizon>=1, and >=1 dimension")
            for dim in spec.dimensions:
                if dim.min >= dim.max:
                    errors.append(
                        f"dimension '{dim.name}' has invalid bounds min={dim.min} >= max={dim.max}"
                    )

    if handshake.cerebellum_guidance is not None:
        if not handshake.cerebellum_guidance.strip():
            errors.append("cerebellum_guidance must not be blank")
        if len(handshake.cerebellum_guidance.encode("utf-8")) > MAX_CEREBELLUM_GUIDANCE_BYTES:
            errors.append(f"cerebellum_guidance exceeds {MAX_CEREBELLUM_GUIDANCE_BYTES} bytes")

    if handshake.directive_params_schema is not None:
        raw_dir = json.dumps(handshake.directive_params_schema, separators=(",", ":")).encode(
            "utf-8"
        )
        if len(raw_dir) > MAX_HANDSHAKE_SCHEMA_BYTES:
            errors.append(f"directive_params_schema exceeds {MAX_HANDSHAKE_SCHEMA_BYTES} bytes")
    if handshake.observation_schema is not None:
        raw_obs = json.dumps(handshake.observation_schema, separators=(",", ":")).encode("utf-8")
        if len(raw_obs) > MAX_HANDSHAKE_SCHEMA_BYTES:
            errors.append(f"observation_schema exceeds {MAX_HANDSHAKE_SCHEMA_BYTES} bytes")

    seen_group_reqs: set[str] = set()
    requires_workspace_exec = False
    for req in handshake.requires:
        if req.interface in seen_group_reqs:
            errors.append(f"requires lists duplicate interface requirement '{req.interface}'")
        seen_group_reqs.add(req.interface)
        if (
            handshake.domain_interface
            and req.interface.split("@")[0] == handshake.domain_interface.split("@")[0]
        ):
            errors.append(
                f"requires cannot self-depend on domain_interface '{handshake.domain_interface}'"
            )
        seen_ops: set[str] = set()
        for op in req.operations:
            if not _TOOL_NAME_RE.match(op):
                errors.append(f"requires '{req.interface}' has invalid op '{op}'")
            if op in seen_ops:
                errors.append(f"requires '{req.interface}' duplicates op '{op}'")
            seen_ops.add(op)
        if req.interface.startswith("workspace@1.") and "exec" in req.operations:
            requires_workspace_exec = True

    seen_tools: set[str] = set()
    for tool in handshake.domain_tools:
        if not _TOOL_NAME_RE.match(tool.name):
            errors.append(f"invalid domain_tool name '{tool.name}'")
        if tool.name in seen_tools:
            errors.append(f"duplicate domain_tool name '{tool.name}'")
        seen_tools.add(tool.name)
        if tool.surface == "cli_only" and not requires_workspace_exec:
            errors.append(
                f"domain_tool '{tool.name}' with surface 'cli_only' requires "
                "body.handshake.requires to include 'workspace@1.0' with operation 'exec'"
            )
        if tool.params_schema.get("additionalProperties") is not False:
            errors.append(
                f"domain_tool '{tool.name}' params_schema must declare "
                "'additionalProperties': false"
            )
        raw_schema = json.dumps(tool.params_schema, separators=(",", ":")).encode("utf-8")
        if len(raw_schema) > MAX_HANDSHAKE_SCHEMA_BYTES:
            errors.append(
                f"domain_tool '{tool.name}' params_schema exceeds "
                f"{MAX_HANDSHAKE_SCHEMA_BYTES} bytes"
            )

    seen_non_actuating: set[str] = set()
    for tool_name in handshake.non_actuating_tools:
        if tool_name not in seen_tools:
            errors.append(f"non_actuating_tools references unknown domain_tool '{tool_name}'")
        if tool_name in seen_non_actuating:
            errors.append(f"duplicate non_actuating_tools entry '{tool_name}'")
        seen_non_actuating.add(tool_name)

    if handshake.default_activity is not None and not handshake.default_activity.strip():
        errors.append("default_activity must not be blank when supplied")

    seen_blob_inputs: set[tuple[str, str]] = set()
    for spec in handshake.tool_blob_inputs:
        matching_tool = next((t for t in handshake.domain_tools if t.name == spec.tool_name), None)
        if matching_tool is None:
            errors.append(f"tool_blob_inputs references unknown domain_tool '{spec.tool_name}'")
            continue
        pair = (spec.tool_name, spec.arg_name)
        if pair in seen_blob_inputs:
            errors.append(
                f"duplicate tool_blob_inputs binding for '{spec.tool_name}.{spec.arg_name}'"
            )
        seen_blob_inputs.add(pair)
        props = matching_tool.params_schema.get("properties")
        prop = props.get(spec.arg_name) if isinstance(props, dict) else None
        prop_type = prop.get("type") if isinstance(prop, dict) else None
        is_string_type = prop_type == "string" or (
            isinstance(prop_type, list)
            and "string" in prop_type
            and all(item in ("string", "null") for item in prop_type)
        )
        if not is_string_type:
            errors.append(
                f"tool_blob_inputs '{spec.tool_name}.{spec.arg_name}' must match a string property"
            )

    if len(handshake.skills) > MAX_REMOTE_SKILLS_PER_EXTENSION:
        errors.append(
            f"skills declares {len(handshake.skills)} skills exceeding limit "
            f"({MAX_REMOTE_SKILLS_PER_EXTENSION})"
        )
    seen_skills: set[str] = set()
    for skill in handshake.skills:
        if not _SKILL_NAME_RE.match(skill.name) or len(skill.name) > 64:
            errors.append(
                f"invalid skill name '{skill.name}' (expected lowercase kebab-case [a-z0-9-])"
            )
        if skill.name in seen_skills:
            errors.append(f"duplicate skill name '{skill.name}'")
        seen_skills.add(skill.name)
        if len(skill.description) > 1024:
            errors.append(f"skill '{skill.name}' description exceeds 1024 chars")
        has_top_content = bool(skill.content.strip())
        seen_paths: set[str] = set()
        total_files = 1 if has_top_content else 0
        total_bytes = len(skill.content.encode("utf-8")) if has_top_content else 0
        has_entry_in_files = False
        for file_spec in skill.files:
            if not is_valid_skill_file_path(file_spec.path):
                errors.append(f"invalid skill '{skill.name}' file path '{file_spec.path}'")
            if file_spec.path in seen_paths:
                errors.append(
                    f"skill '{skill.name}' declares duplicate file path '{file_spec.path}'"
                )
            seen_paths.add(file_spec.path)
            if file_spec.path == SKILL_ENTRY_FILE:
                if has_top_content:
                    errors.append(
                        f"skill '{skill.name}' must not provide both top-level content and "
                        f"files['{SKILL_ENTRY_FILE}']"
                    )
                if not file_spec.content.strip():
                    errors.append(
                        f"skill '{skill.name}' entry file '{SKILL_ENTRY_FILE}' must not be empty"
                    )
                has_entry_in_files = True
            total_files += 1
            total_bytes += len(file_spec.content.encode("utf-8"))
        if not has_top_content and not has_entry_in_files:
            errors.append(
                f"skill '{skill.name}' must provide non-empty content or "
                f"files['{SKILL_ENTRY_FILE}']"
            )
        if total_files > MAX_SKILL_FILES:
            errors.append(
                f"skill '{skill.name}' declares {total_files} files exceeding limit "
                f"({MAX_SKILL_FILES})"
            )
        if total_bytes > MAX_SKILL_TOTAL_BYTES:
            errors.append(
                f"skill '{skill.name}' total size {total_bytes} bytes exceeds limit "
                f"({MAX_SKILL_TOTAL_BYTES})"
            )
        seen_ifaces: set[str] = set()
        for req in skill.requires:
            if req.interface in seen_ifaces:
                errors.append(
                    f"skill '{skill.name}' lists duplicate interface requirement '{req.interface}'"
                )
            seen_ifaces.add(req.interface)
            seen_ops: set[str] = set()
            for op in req.operations:
                if not _TOOL_NAME_RE.match(op):
                    errors.append(
                        f"skill '{skill.name}' requirement '{req.interface}' has invalid op '{op}'"
                    )
                if op in seen_ops:
                    errors.append(
                        f"skill '{skill.name}' requirement '{req.interface}' duplicates op '{op}'"
                    )
                seen_ops.add(op)

    seen_axes: set[str] = set()
    for axis in handshake.decision_axes:
        if not axis.name.strip():
            errors.append("decision_axis name must not be empty")
        if axis.name in seen_axes:
            errors.append(f"duplicate decision_axis name '{axis.name}'")
        seen_axes.add(axis.name)
        if not axis.choices:
            errors.append(f"decision_axis '{axis.name}' must declare at least one choice")

    seen_streams: set[str] = set()
    for stream in handshake.media_streams:
        if stream.stream_id in seen_streams:
            errors.append(f"duplicate media stream_id '{stream.stream_id}'")
        seen_streams.add(stream.stream_id)

    return errors


def verify_ombf_self_test() -> list[str]:
    """Runs an OMBF v1 encode/decode self-test."""
    sample_hdr = MediaFrameHeader(
        frame_id="self_test_1",
        stream_id="agentview",
        sequence=1,
        timestamp_ms=1_796_746_000_000,
        mime="image/jpeg",
        width=256,
        height=256,
    )
    payload = b"\xff\xd8\xff\xe0test\xff\xd9"
    encoded = encode_ombf_frame(MediaKindByte.IMAGE, sample_hdr, payload)
    decoded = decode_ombf_frame(encoded)
    if decoded.header != sample_hdr or decoded.payload != payload:
        return ["OMBF self-test round-trip mismatch"]
    return []


def cli_main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="om-body-check",
        description="Validate an O-Machine Body Adapter handshake against om-body/0-beta rules.",
    )
    parser.add_argument(
        "--module",
        required=True,
        help=(
            "Python module exposing a zero-arg `build_handshake()` function returning BodyHandshake"
        ),
    )
    args = parser.parse_args(argv)

    mod = importlib.import_module(args.module)
    builder = getattr(mod, "build_handshake", None)
    if builder is None:
        print(f"FAIL: module '{args.module}' does not expose build_handshake()", file=sys.stderr)
        sys.exit(1)

    handshake = builder()
    errors = validate_handshake(handshake) + verify_ombf_self_test()
    if errors:
        print(f"FAIL: {len(errors)} conformance violation(s):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        sys.exit(1)
    print(
        f"PASS: '{handshake.body_id}' ({handshake.protocol_version}) is 100% compliant "
        f"({len(handshake.domain_tools)} domain tools, {len(handshake.skills)} skills, "
        f"{len(handshake.media_streams)} media streams)."
    )
