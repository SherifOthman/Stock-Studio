# Stock Studio — Agent Entry Index

Authoritative runtime rules live in code (do not duplicate or contradict them):
- **SVG MCP instructions:** [mcp-server/src/instructions.ts](mcp-server/src/instructions.ts)
- **Unified Hub corridor routing:** [unified-mcp-server/src/hubClient.ts](unified-mcp-server/src/hubClient.ts) & [unified-mcp-server/src/tools.ts](unified-mcp-server/src/tools.ts)
- **EPS-10 stock audit gate (source of truth):** [src/core/audit/stockAudit.ts](src/core/audit/stockAudit.ts)
- **Shared lighting/shadow color engine:** [mcp-server/src/colorCompositingEngine.ts](mcp-server/src/colorCompositingEngine.ts) & [mcp-server/src/lightingEngine.ts](mcp-server/src/lightingEngine.ts)
- **Illustrator CC EPS-10 exporter:** [scripts/illustrator-svg-to-eps10.jsx](scripts/illustrator-svg-to-eps10.jsx)

## Lighting, Shadow & Geometry Tool Routing
- **apply_lighting**: native opaque circular/elliptical gradient on each original solid shape. One overlapping light per shape; preserve geometry, grouping and strokes. Unsupported mixed/complex effects fail without mutation.
- **project_shadow**: separate editable Paper.js cast/contact shadow layer against a validated solid receiver or explicit matching solid surface color, never bake or fragment the receiver.
- **`carve_shaded_region`**: Pure Paper.js geometric boolean overlay clipping (`intersect` / `subtract`) inside a closed host silhouette — **not** a light-physics or color-compositing tool. Keep using it for geometric trims, bands, and authored silhouettes.
- **`create_water_reflection`**: Specialized shoreline wave-warped reflection generator with `fadeGradient` and `shadowZones`.
