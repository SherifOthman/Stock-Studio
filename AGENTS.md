# Stock Studio — Agent Entry Index

Authoritative runtime rules live in code (do not duplicate or contradict them):
- **SVG MCP instructions:** [mcp-server/src/instructions.ts](mcp-server/src/instructions.ts)
- **Unified Hub corridor routing:** [unified-mcp-server/src/hubClient.ts](unified-mcp-server/src/hubClient.ts) & [unified-mcp-server/src/tools.ts](unified-mcp-server/src/tools.ts)
- **EPS-10 stock audit gate (source of truth):** [src/core/audit/stockAudit.ts](src/core/audit/stockAudit.ts)
- **Shared lighting/shadow color engine:** [mcp-server/src/colorCompositingEngine.ts](mcp-server/src/colorCompositingEngine.ts) & [mcp-server/src/lightingEngine.ts](mcp-server/src/lightingEngine.ts)
- **Illustrator CC EPS-10 exporter:** [scripts/illustrator-svg-to-eps10.jsx](scripts/illustrator-svg-to-eps10.jsx)

## Lighting, Shadow & Geometry Tool Routing
- **`apply_lighting`** (`svg_apply_lighting` on Hub): Canonical tool for lights, radial glows, multi-light compositing, and baked opaque surface lighting over **known** receiver layers (`receiverLayerId` / `receiverLayerIds`). Preview with `apply: false` (default) before committing atomically with `apply: true`. Recomputes from preserved original receiver geometry/paint (`base -> lights[] -> shadows[]`). Hard-rejects unknown/transparent backgrounds and unsupported features rather than faking transparency.
- **`project_shadow`** (`svg_project_shadow` on Hub): Canonical tool for directional cast shadows and elliptical contact AO shadows. Requires an explicit known opaque receiving background (`surfaceColor` or resolvable `receiverLayerId` / `clipToLayerId`). Pass `receiverLayerId` / `receiverLayerIds` to bake seamlessly onto lit/gradient/tiled receivers without merging disconnected shapes.
- **`carve_shaded_region`**: Pure Paper.js geometric boolean overlay clipping (`intersect` / `subtract`) inside a closed host silhouette — **not** a light-physics or color-compositing tool. Keep using it for geometric trims, bands, and authored silhouettes.
- **`create_water_reflection`**: Specialized shoreline wave-warped reflection generator with `fadeGradient` and `shadowZones`.
