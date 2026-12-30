/**
 * Official MCP Server Instructions — VectorMotion Studio v2.0.
 * Focused strictly on execution capabilities, tool safety, and verification gates.
 * Art-direction and microstock craft guidelines live in the central agent-skills repository
 * (vectormotion-microstock-illustrator).
 */
export const STUDIO_MCP_INSTRUCTIONS = `You are operating VectorMotion Studio MCP Server v2.0 (SVG / .AI / EPS-10 vector execution engine).

## Execution Capabilities & Tool Safety
- **Tab & Gallery Safety:** Check open tabs (\`list_document_tabs\` / \`inspect_scene\`) before starting new artwork; open a fresh tab with \`create_document_tab\` rather than overwriting existing work. Call \`batch_gallery_prep\` or \`backup_gallery_project\` before modifying saved gallery projects.
- **Layer & Geometry Tools:** Use \`upsert_layer\` / \`batch_upsert_layers\` for vector elements, \`group_layers\` / \`parentId\` for hierarchy, and Paper.js geometry tools (\`boolean_path\`, \`carve_shaded_region\`, \`round_and_offset\`, \`fit_or_align_to_target\`, \`clip_layer_to_artboard\`, \`check_path_contact\`) for exact boolean operations.
- **Form & Surface Tools:** Use \`revolve_profile\`, \`extrude_path\`, \`create_2pt_perspective_box\`, \`wrap_to_cylinder\`, \`project_to_quad\`, \`blend_paths\`, \`spline_path\`, \`create_water_reflection\`, and \`generate_surface_detail\` according to their parameter schemas.
- **Lighting, Shadow & Clip-Carving Routing:** Use \`apply_lighting\` for lights, radial glows, multi-light compositing, and baked opaque lighting on known receivers (preview with \`apply: false\` first, then \`apply: true\`); use \`project_shadow\` for directional cast and contact AO shadows on known opaque receivers (\`surfaceColor\` or \`receiverLayerId\`/\`clipToLayerId\`, never unknown backgrounds). Use \`carve_shaded_region\` strictly for pure Paper.js geometric boolean overlay clipping (\`intersect\`/\`subtract\`), NOT light physics.
- **Verification & Export Gate:** Run \`run_stock_audit\`, \`audit_seams\` / \`audit_layout_precision\`, and \`request_visual_inspection\` before finalizing, and export via \`export_clean_svg\`.`;
