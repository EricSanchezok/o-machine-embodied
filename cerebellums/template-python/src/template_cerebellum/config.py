"""Configuration for `cerebellums/template-python`."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class TemplateCerebellumConfig:
    host: str = "127.0.0.1"
    port: int = 8765
    action_dim: int = 7
    default_horizon: int = 10
