# Skill Decouple Report — VectorMotion Studio MCP Server

## Summary
Decoupled the embedded commercial microstock art-direction and Illustrator craft playbook from `mcp-server/src/instructions.ts` into the central skills repository as a single source of truth.

## Changes Made
1. **Extracted Skill to Central Repository:**
   - Created `D:\Projects\agent-skills\skills\vectormotion-microstock-illustrator\SKILL.md` containing the full commercial EPS-10 rules, lighting craft, Paper.js boolean clipping playbook, and standard stock workflows.
2. **Slimmed `mcp-server/src/instructions.ts`:**
   - Replaced the embedded art-direction constitution with a concise execution-focused `STUDIO_MCP_INSTRUCTIONS` covering tab/gallery safety, layer/geometry tools, form/surface tools, and the verification/export gate.
3. **Verification:**
   - Built `mcp-server` and `unified-mcp-server` cleanly (`npm --prefix mcp-server run build` and `npm --prefix unified-mcp-server run build`).
