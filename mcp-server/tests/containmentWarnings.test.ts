import assert from 'node:assert/strict';
import test from 'node:test';
import { STUDIO_MCP_INSTRUCTIONS } from '../src/instructions.js';
import { collectConciseContainmentWarnings } from '../src/tools.js';

test('STUDIO_MCP_INSTRUCTIONS includes explicit mandatory interior clipping and anti-overhang guidance', () => {
  assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('MANDATORY INTERIOR CLIPPING & ANTI-OVERHANG RULE'));
  assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('carve_shaded_region'));
  assert.ok(STUDIO_MCP_INSTRUCTIONS.includes('fit_or_align_to_target(clipToTarget: true, insetForTargetStroke: true)'));
});

test('collectConciseContainmentWarnings flags overflowing inner shapes concisely (capped <= 5) and stays silent on clean layers', () => {
  const dirtySvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="Hero_Rocket">
        <g id="Rocket_Body">
          <rect x="400" y="200" width="200" height="400" rx="60" fill="#FFFFFF" stroke="#111827" stroke-width="12" />
        </g>
        <g id="Stripe_1" data-vm-inside="Rocket_Body"><rect x="370" y="220" width="260" height="30" fill="#1E293B" /></g>
        <g id="Stripe_2" data-vm-inside="Rocket_Body"><rect x="370" y="270" width="260" height="30" fill="#1E293B" /></g>
        <g id="Stripe_3" data-vm-inside="Rocket_Body"><rect x="370" y="320" width="260" height="30" fill="#1E293B" /></g>
        <g id="Stripe_4" data-vm-inside="Rocket_Body"><rect x="370" y="370" width="260" height="30" fill="#1E293B" /></g>
        <g id="Stripe_5" data-vm-inside="Rocket_Body"><rect x="370" y="420" width="260" height="30" fill="#1E293B" /></g>
        <g id="Stripe_6" data-vm-inside="Rocket_Body"><rect x="370" y="470" width="260" height="30" fill="#1E293B" /></g>
      </g>
    </svg>
  `;
  const warnings = collectConciseContainmentWarnings({
    svgString: dirtySvg,
    width: 1000,
    height: 1000,
    touchedLayerIds: ['Rocket_Body', 'Stripe_1', 'Stripe_2', 'Stripe_3', 'Stripe_4', 'Stripe_5', 'Stripe_6'],
    maxWarnings: 5,
  });

  assert.ok(warnings.length > 0, 'Expected at least 1 containment warning for overflowing interior stripes');
  assert.ok(warnings.length <= 5, `Warnings must be capped at 5, got ${warnings.length}`);
  assert.ok(
    warnings.some((w) => w.includes('CONTAINMENT_OVERFLOW') || w.includes('ROUNDED_CORNER_BLEED')),
    `Unexpected warning format: ${warnings[0]}`
  );

  const cleanSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="1000" height="1000">
      <g id="Hero_Card">
        <g id="Card_Bg"><rect x="200" y="200" width="400" height="300" rx="20" fill="#FFFFFF" /></g>
        <g id="Inner_Badge" data-vm-inside="Card_Bg"><rect x="260" y="260" width="280" height="180" fill="#2563EB" /></g>
      </g>
    </svg>
  `;
  const cleanWarnings = collectConciseContainmentWarnings({
    svgString: cleanSvg,
    width: 1000,
    height: 1000,
    touchedLayerIds: ['Hero_Card', 'Card_Bg', 'Inner_Badge'],
    maxWarnings: 5,
  });
  assert.equal(cleanWarnings.length, 0, 'Cleanly contained inner shapes must emit 0 warnings');
});
