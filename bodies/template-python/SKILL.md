# Template Body Operational Guide

1. Inspect availability via `ext_embodied_body__list_bodies` and acquire a write lease via `ext_embodied_body__attach(body_id="template_body")`.
2. Use `ext_embodied_body__set_directive` to let the bound System-1 Cerebellum drive real-time discrete actions (`move_forward`, `turn_left`, `hold`).
3. Call `ext_embodied_b_template_body__inspect_diagnostics` for precise low-frequency state inspection.
4. Always call `ext_embodied_body__stop` and `ext_embodied_body__detach` when finished.
