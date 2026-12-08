"""System-0 local world / hardware state and safety watchdog for the starter Body."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class TemplateWorldState:
    position_x: float = 0.0
    heading_deg: float = 0.0
    last_action: str = "idle"
    tick_count: int = 0
    stopped: bool = False


class TemplateWorld:
    """Replace this class with your game bridge, simulator, or robot hardware driver."""

    def __init__(self) -> None:
        self.state = TemplateWorldState()

    def apply_discrete_action(self, option_id: str) -> None:
        self.state.stopped = False
        self.state.last_action = option_id
        self.state.tick_count += 1
        if option_id == "move_forward":
            self.state.position_x += 1.0
        elif option_id == "turn_left":
            self.state.heading_deg = (self.state.heading_deg + 45.0) % 360.0

    def emergency_stop(self, reason: str) -> None:
        self.state.stopped = True
        self.state.last_action = f"stopped:{reason}"

    def snapshot_dict(self) -> dict[str, object]:
        return {
            "position_x": self.state.position_x,
            "heading_deg": self.state.heading_deg,
            "last_action": self.state.last_action,
            "tick_count": self.state.tick_count,
            "stopped": self.state.stopped,
        }
