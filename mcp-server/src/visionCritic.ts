import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { loadMcpServerEnv } from './envLoader.js';

export interface VisionCriticDefect {
  severity: 'high' | 'medium' | 'low';
  layerId: string;
  approxCoords: string;
  visualFlaw: string;
  exactSvgFix: string;
}

export interface VisionCriticTileInput {
  label: string;
  region: { x: number; y: number; width: number; height: number };
  dataUrl: string;
}

export interface VisionCritiqueSuccess {
  enabled: true;
  status: 'ok';
  model: string;
  modelUsed: string;
  latencyMs: number;
  verdict: 'PASS' | 'NEEDS_FIXES';
  score: number;
  inspectedTileCount: number;
  comparedAgainstPrevious: boolean;
  literalObservations: string[];
  regressions: string[];
  defects: VisionCriticDefect[];
}

export interface VisionCritiqueFallback {
  enabled: boolean;
  status: 'disabled' | 'timeout' | 'fallback_math_only';
  note: string;
  latencyMs?: number;
}

export type VisionCritiqueResult = VisionCritiqueSuccess | VisionCritiqueFallback;

export interface VisionCriticInput {
  imageDataUrl: string;
  tiles?: VisionCriticTileInput[];
  documentId?: string;
  regionKey?: string;
  artboard: { width: number; height: number };
  inspectedRegion?: { x: number; y: number; width: number; height: number };
  boundingBoxes?: Array<{
    layerId: string;
    name?: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }>;
  seamAuditSummary?: string;
  focus?: string;
}

const FAILOVER_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
] as const;

const TOTAL_BUDGET_MS = 34_000;
const HEDGE_DELAY_MS = 6_000;
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = 'nvidia/nemotron-3.5-super-vl:free';
const OPENROUTER_MODEL_TAG = `openrouter/${OPENROUTER_MODEL}`;
const COOLDOWN_RATE_LIMIT_MS = 60_000;
const COOLDOWN_FORBIDDEN_MS = 5 * 60_000;
const MAX_CACHED_SNAPSHOTS = 40;

interface CachedCriticSnapshot {
  mimeType: string;
  data: string;
  timestamp: number;
}

let roundRobinIndex = 0;
const keyCooldownUntil = new Map<string, number>();
const previousSnapshotCache = new Map<string, CachedCriticSnapshot>();

function makeCacheKey(documentId?: string, regionKey?: string): string {
  return `${(documentId || 'active').trim()}::${(regionKey || 'full').trim()}`;
}

function storeCachedSnapshot(cacheKey: string, snapshot: CachedCriticSnapshot): void {
  if (previousSnapshotCache.has(cacheKey)) {
    previousSnapshotCache.delete(cacheKey);
  }
  previousSnapshotCache.set(cacheKey, snapshot);
  while (previousSnapshotCache.size > MAX_CACHED_SNAPSHOTS) {
    const oldestKey = previousSnapshotCache.keys().next().value;
    if (oldestKey !== undefined) {
      previousSnapshotCache.delete(oldestKey);
    } else {
      break;
    }
  }
}

function getConfiguredApiKeys(): string[] {
  loadMcpServerEnv();
  const raw = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
  return raw
    .split(',')
    .map((k) => k.trim())
    .filter((k) => k.length > 0 && !k.startsWith('your_gemini_key'));
}

function getOpenRouterApiKey(): string | null {
  loadMcpServerEnv();
  const raw = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!raw || raw.startsWith('your_openrouter_key')) return null;
  return raw;
}

export function hasVisionCriticKeys(): boolean {
  return getConfiguredApiKeys().length > 0 || getOpenRouterApiKey() !== null;
}

function getOrderedCandidateKeys(allKeys: string[]): string[] {
  if (allKeys.length === 0) return [];
  const now = Date.now();
  const start = roundRobinIndex % allKeys.length;
  roundRobinIndex = (roundRobinIndex + 1) % allKeys.length;

  const ready: string[] = [];
  const cooling: Array<{ key: string; until: number }> = [];

  for (let offset = 0; offset < allKeys.length; offset++) {
    const key = allKeys[(start + offset) % allKeys.length];
    const until = keyCooldownUntil.get(key) ?? 0;
    if (until <= now) {
      ready.push(key);
    } else {
      cooling.push({ key, until });
    }
  }

  if (ready.length === 0 && cooling.length > 0) {
    cooling.sort((a, b) => a.until - b.until);
    return cooling.map((c) => c.key);
  }
  return ready;
}

function extractHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const anyErr = err as {
    status?: number;
    code?: number;
    statusCode?: number;
    message?: string;
  };
  if (typeof anyErr.status === 'number') return anyErr.status;
  if (typeof anyErr.code === 'number') return anyErr.code;
  if (typeof anyErr.statusCode === 'number') return anyErr.statusCode;
  const msg = String(anyErr.message ?? err);
  const m = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  return m ? Number(m[1]) : null;
}

function maskKey(key: string): string {
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } {
  const mimeMatch = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,/i);
  const mimeType = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/jpeg';
  const data = dataUrl.replace(/^data:image\/[^;]+;base64,/i, '');
  return { mimeType, data };
}

const DEFECT_HUNTER_SYSTEM_INSTRUCTION = `You are a ruthless Adobe Stock / Freepik EPS-10 Print QA Inspector zooming at 400% billboard scale. A 10/10 score is almost NEVER given on a first draft—your sole job is to hunt down every visual flaw a human buyer would spot when zooming in.

COORDINATE RULER & 400% TILE INSPECTION:
- Every image (overview, 2x2 high-res quadrant tiles, and 1280px close-up zooms) includes a dark coordinate tick ruler along the TOP (X artboard coords) and LEFT (Y artboard coords) edges plus faint reference gridlines.
- Ignore the ruler overlay itself when judging artwork quality; read its exact numeric labels to cite precise artboard "(x, y)" coordinates and exact left/right orientation.
- Report ONLY concrete, pixel-verified findings you actually see in the close-up tiles/crop. Never write generic praise or vague summaries.

MANDATORY DESCRIBE-FIRST INSPECTION PROTOCOL (\`literalObservations\` BEFORE \`defects\`):
Before scoring or listing \`defects\`, you MUST populate \`literalObservations\` with factual pixel-level notes examining ALL FOUR areas across every tile/crop:
1. **Z-Order Clipping**: Check every small detail (side mirror, door handle, charging port, badge, limb, flap, fastener) to see if a higher layer (e.g., window glass, body panel, sleeve, frame) slices through or partially hides it.
2. **Abrupt Flat Cutoffs & Broken Continuity**: Check clouds, hills, ground shadows, horizon bands, and light cones for sudden flat straight horizontal/vertical cutoffs, shapes chopped in half to dodge lighting cones, or thin unintended dark slivers underneath.
3. **Contact, Seams & Physical Logic**: Check cables, plugs, ports, holsters, wheels/ground contact, hands, handles, and joints for awkward entry angles, floating/disconnected gaps, misaligned bevels, or physical/logical contradictions (e.g., a charging plug sitting docked in the charger holster while a cable is simultaneously plugged into the car).
4. **Silhouette Completeness & Contrast**: Check rounded objects for boxy/chopped vertical edges (e.g., flat vertical car rear or clipped roof curve), harsh pasted-on crease lines, mismatched corner radii, and dark foreground objects melting into dark backgrounds at thumbnail scale (while NEVER flagging intentional uniform same-material regions like black front/back hair or cohesive garment shading).

If a HIGH-PRIORITY VERIFICATION FOCUS section is provided in the user prompt, you MUST ALSO explicitly answer every specific verification question inside \`literalObservations\` and log any confirmed flaw inside \`defects\`, without skipping the 4-point checklist above.

BEFORE / AFTER REGRESSION CHECK:
- When a BEFORE (Previous Pass) image is provided alongside the CURRENT image(s), compare them closely and populate \`regressions\` with any concrete way the current pass became WORSE than BEFORE (broken material/hair color uniformity, ugly two-tone patches, deformed geometry/hands, worse proportions, newly misaligned seams, or injected artificial dark outline strokes). Return \`regressions: []\` if first pass or nothing regressed.

HARD CONSISTENCY & STRICT EPS-10 RULES (NEVER VIOLATE):
- **NEVER return \`score < 10\` with an empty \`defects: []\` array.** Every single deducted point MUST have a matching concrete defect entry with exact \`(x, y)\` coordinates read from the ruler.
- \`verdict: "PASS"\` is ONLY allowed when \`score >= 9\` AND \`regressions\` is empty AND \`defects\` contains ZERO \`high\` or \`medium\` defects. Otherwise \`verdict\` MUST be \`"NEEDS_FIXES"\`.
- Every \`exactSvgFix\` MUST be 100% EPS-10 compliant:
  - FORBID recommending \`opacity < 1\`, \`fill-opacity < 1\`, \`stroke-opacity < 1\`, \`stop-opacity < 1\`, \`rgba()\`, \`<filter>\`, or \`<clipPath>\`.
  - FORBID recommending artificial dark outline strokes, black keylines, or fake cuff strokes on lineless flat-vector shapes.
  - FORBID demanding unnatural color splits on continuous same-material regions (e.g., front bangs vs. back hair) or forcing intentional composition crops to stretch across the full artboard.
  - Recommend opaque solid \`#RRGGBB\` colors, opaque-stop \`linearGradient\`/\`radialGradient\` (\`stop-opacity="1"\`), Z-order moves, or exact anchor-point path edits.`;

const CRITIQUE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    literalObservations: {
      type: Type.ARRAY,
      items: {
        type: Type.STRING,
      },
      description:
        'Describe-first pixel-verified observations inspecting (1) Z-order clipping, (2) abrupt flat cutoffs & broken continuity, (3) contact, seams & physical logic, (4) silhouette completeness & contrast, plus direct answers to any priority focus questions.',
    },
    regressions: {
      type: Type.ARRAY,
      items: {
        type: Type.STRING,
      },
      description:
        'Concrete regressions where the current pass became worse than the BEFORE pass (empty array if first pass or no regressions).',
    },
    defects: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          severity: {
            type: Type.STRING,
            enum: ['high', 'medium', 'low'],
          },
          layerId: {
            type: Type.STRING,
            description: 'Closest matching SVG layer ID from the bounding-box table, or "Scene" if global.',
          },
          approxCoords: {
            type: Type.STRING,
            description: 'Exact artboard coordinate string like "(1840, 920)" read from the coordinate ruler.',
          },
          visualFlaw: {
            type: Type.STRING,
            description: 'Concise factual description of the pixel-verified visual flaw.',
          },
          exactSvgFix: {
            type: Type.STRING,
            description:
              'Concrete EPS-10-safe vector coordinate/path/Z-order/opaque-color fix (NEVER opacity<1, clipPath, or fake dark strokes).',
          },
        },
        required: ['severity', 'layerId', 'approxCoords', 'visualFlaw', 'exactSvgFix'],
      },
    },
    score: {
      type: Type.NUMBER,
      description:
        'Ruthless commercial stock QA score from 1 to 10. NEVER < 10 with empty defects; every deducted point must correspond to a concrete defect.',
    },
    verdict: {
      type: Type.STRING,
      enum: ['PASS', 'NEEDS_FIXES'],
      description:
        'PASS ONLY if score >= 9 AND regressions is empty AND zero high/medium defects exist; otherwise NEEDS_FIXES.',
    },
  },
  required: ['literalObservations', 'regressions', 'defects', 'score', 'verdict'],
};

function buildCoordinatePrompt(
  input: VisionCriticInput,
  hasPreviousImage: boolean,
  tileLabels: string[]
): string {
  const reg = input.inspectedRegion ?? {
    x: 0,
    y: 0,
    width: input.artboard.width,
    height: input.artboard.height,
  };
  const isZoomed =
    reg.x !== 0 ||
    reg.y !== 0 ||
    reg.width !== input.artboard.width ||
    reg.height !== input.artboard.height;

  const visibleBoxes = (input.boundingBoxes ?? [])
    .filter((b) => b.width > 0 && b.height > 0)
    .slice(0, 75)
    .map(
      (b) =>
        `- ${b.layerId}: x=${Math.round(b.x)}, y=${Math.round(b.y)}, w=${Math.round(b.width)}, h=${Math.round(b.height)} (center ${Math.round(b.x + b.width / 2)}, ${Math.round(b.y + b.height / 2)})`
    );

  const lines: string[] = [
    `ARTBOARD: ${input.artboard.width} x ${input.artboard.height} px`,
    `INSPECTED VIEWPORT (${isZoomed ? 'SINGLE-OBJECT / REGION CLOSE-UP' : 'FULL ARTBOARD'} — coordinate tick ruler stamped on top & left edges):`,
    `- Top-left artboard coordinate: (${Math.round(reg.x)}, ${Math.round(reg.y)})`,
    `- Bottom-right artboard coordinate: (${Math.round(reg.x + reg.width)}, ${Math.round(reg.y + reg.height)})`,
    `- Center artboard coordinate: (${Math.round(reg.x + reg.width / 2)}, ${Math.round(reg.y + reg.height / 2)})`,
  ];

  if (tileLabels.length > 0) {
    lines.push(
      '',
      `HIGH-RES 2×2 DETAIL TILES INCLUDED (${tileLabels.length} overlapping quadrants — inspect EVERY tile at 400% scale):`,
      ...tileLabels.map((lbl) => `- ${lbl}`)
    );
  }

  if (hasPreviousImage) {
    lines.push(
      '',
      'BEFORE / AFTER COMPARISON MODE:',
      '- Compare the BEFORE overview against the CURRENT overview/tiles.',
      '- Populate `regressions` if any edit worsened colors, uniformity, hands/anatomy, proportions, alignment, or added artificial dark strokes.'
    );
  }

  if (visibleBoxes.length > 0) {
    lines.push('', 'LAYER BOUNDING BOXES (artboard coords):', ...visibleBoxes);
  }
  if (input.seamAuditSummary) {
    lines.push('', `OBJECTIVE GEOMETRY & Z-ORDER AUDIT CONTEXT: ${input.seamAuditSummary}`);
  }
  if (input.focus && input.focus.trim()) {
    lines.push(
      '',
      '=== HIGH-PRIORITY VERIFICATION FOCUS (ANSWER DIRECTLY IN literalObservations & defects — DO NOT SKIP THE 4-POINT CHECKLIST) ===',
      input.focus.trim(),
      '=== END HIGH-PRIORITY FOCUS ==='
    );
  }

  lines.push(
    '',
    'Inspect every close-up pixel ruthlessly at 400% EPS print scale. Fill literalObservations FIRST, then regressions, defects (every deducted point MUST have a concrete defect with exact ruler coordinates), score, and verdict. Return ONLY strict JSON.'
  );

  return lines.join('\n');
}

function extractJsonObjectString(rawText: string): string {
  const withoutThink = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fencedMatch = withoutThink.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = (fencedMatch ? fencedMatch[1] : withoutThink).trim();
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return candidate.slice(firstBrace, lastBrace + 1);
  }
  return candidate;
}

function parseCritiqueJson(rawText: string): {
  literalObservations: string[];
  verdict: 'PASS' | 'NEEDS_FIXES';
  score: number;
  regressions: string[];
  defects: VisionCriticDefect[];
} {
  const cleaned = extractJsonObjectString(rawText);

  const parsed = JSON.parse(cleaned) as {
    literalObservations?: unknown[];
    verdict?: string;
    score?: number;
    regressions?: unknown[];
    defects?: Array<Partial<VisionCriticDefect>>;
  };

  const literalObservations: string[] = Array.isArray(parsed.literalObservations)
    ? parsed.literalObservations
        .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
        .map((o) => o.trim())
    : [];

  const regressions: string[] = Array.isArray(parsed.regressions)
    ? parsed.regressions
        .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
        .map((r) => r.trim())
    : [];

  const defects: VisionCriticDefect[] = Array.isArray(parsed.defects)
    ? parsed.defects
        .filter((d) => d && typeof d.visualFlaw === 'string' && d.visualFlaw.trim().length > 0)
        .map((d) => ({
          severity:
            d.severity === 'high' || d.severity === 'medium' || d.severity === 'low'
              ? d.severity
              : 'medium',
          layerId: typeof d.layerId === 'string' && d.layerId.trim() ? d.layerId.trim() : 'Scene',
          approxCoords:
            typeof d.approxCoords === 'string' && d.approxCoords.trim()
              ? d.approxCoords.trim()
              : '(0, 0)',
          visualFlaw: String(d.visualFlaw).trim(),
          exactSvgFix:
            typeof d.exactSvgFix === 'string' && d.exactSvgFix.trim()
              ? d.exactSvgFix.trim()
              : 'Adjust offending anchor point(s), Z-order, or opaque fill contrast to resolve the flaw.',
        }))
    : [];

  const rawScore =
    typeof parsed.score === 'number' && Number.isFinite(parsed.score)
      ? parsed.score
      : defects.length === 0 && regressions.length === 0
        ? 10
        : 6;
  const score = Math.max(1, Math.min(10, Math.round(rawScore * 10) / 10));

  const hasMajorDefects =
    regressions.length > 0 || defects.some((d) => d.severity === 'high' || d.severity === 'medium');
  const verdict: 'PASS' | 'NEEDS_FIXES' =
    parsed.verdict === 'PASS' && score >= 9 && !hasMajorDefects ? 'PASS' : 'NEEDS_FIXES';

  return { literalObservations, verdict, score, regressions, defects };
}

class VisionTimeoutError extends Error {
  readonly isTimeout = true;
  constructor(model: string, timeoutMs: number) {
    super(`Vision Critic (${model}) timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'VisionTimeoutError';
  }
}

async function callSingleModelWithAbortTimeout(
  apiKey: string,
  model: (typeof FAILOVER_MODELS)[number],
  overview: { mimeType: string; data: string },
  tiles: Array<{ label: string; mimeType: string; data: string }>,
  promptText: string,
  timeoutMs: number,
  controller: AbortController,
  previousSnapshot?: CachedCriticSnapshot
): Promise<string> {
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const isHydrogen = model === 'gemini-4-hydrogen';
  const isFlash38 = model === 'gemini-3.8-flash';
  const effectiveTimeoutMs = Math.max(100, timeoutMs);

  const parts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  > = [];

  if (previousSnapshot) {
    parts.push(
      { text: 'BEFORE (Previous Pass Overview):' },
      {
        inlineData: {
          mimeType: previousSnapshot.mimeType,
          data: previousSnapshot.data,
        },
      }
    );
  }

  parts.push(
    {
      text:
        tiles.length > 0
          ? 'CURRENT OVERVIEW (Full frame with artboard coordinate ruler):'
          : 'CURRENT CLOSE-UP RENDER (High-resolution object crop with artboard coordinate ruler):',
    },
    {
      inlineData: {
        mimeType: overview.mimeType,
        data: overview.data,
      },
    }
  );

  for (const tile of tiles) {
    parts.push(
      { text: `${tile.label} — 400% close-up detail quadrant with exact artboard coordinate ruler:` },
      {
        inlineData: {
          mimeType: tile.mimeType,
          data: tile.data,
        },
      }
    );
  }

  parts.push({ text: promptText });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new VisionTimeoutError(model, effectiveTimeoutMs));
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      reject(new VisionTimeoutError(model, effectiveTimeoutMs));
    }, effectiveTimeoutMs);
  });

  const thinkingConfig = isHydrogen
    ? { thinkingLevel: ThinkingLevel.LOW }
    : isFlash38
      ? { thinkingLevel: ThinkingLevel.MINIMAL }
      : undefined;

  const requestPromise = ai.models.generateContent({
    model,
    contents: { parts },
    config: {
      abortSignal: controller.signal,
      systemInstruction: DEFECT_HUNTER_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: CRITIQUE_RESPONSE_SCHEMA,
      // On gemini-4-hydrogen use ThinkingLevel.LOW; on gemini-3.8-flash use ThinkingLevel.MINIMAL; NEVER pass temperature/topP/topK/thinkingBudget
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  });
  // Prevent Node unhandledRejection if SDK rejects after abort/timeout already settled the race
  requestPromise.catch(() => undefined);

  try {
    const response = await Promise.race([requestPromise, timeoutPromise]);
    const text = response.text;
    if (!text || !text.trim()) {
      throw new Error(`Empty response from ${model}`);
    }
    return text;
  } catch (err) {
    if (controller.signal.aborted && !(err instanceof VisionTimeoutError)) {
      throw new VisionTimeoutError(model, effectiveTimeoutMs);
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
}

async function callOpenRouterFallbackWithTimeout(
  apiKey: string,
  overview: { mimeType: string; data: string },
  promptText: string,
  timeoutMs: number,
  controller: AbortController
): Promise<string> {
  const effectiveTimeoutMs = Math.max(100, timeoutMs);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new VisionTimeoutError(OPENROUTER_MODEL_TAG, effectiveTimeoutMs));
    if (controller.signal.aborted) {
      onAbort();
      return;
    }
    controller.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      reject(new VisionTimeoutError(OPENROUTER_MODEL_TAG, effectiveTimeoutMs));
    }, effectiveTimeoutMs);
  });

  const systemPrompt = `${DEFECT_HUNTER_SYSTEM_INSTRUCTION}

STRICT JSON OUTPUT FORMAT:
Return ONLY a single raw JSON object (no markdown fences, no commentary) with EXACT keys:
{
  "literalObservations": string[],
  "regressions": string[],
  "defects": [
    {
      "severity": "high" | "medium" | "low",
      "layerId": string,
      "approxCoords": string,
      "visualFlaw": string,
      "exactSvgFix": string
    }
  ],
  "score": number,
  "verdict": "PASS" | "NEEDS_FIXES"
}`;

  const fetchPromise = (async () => {
    const response = await fetch(OPENROUTER_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'http://localhost:3000',
        'X-Title': 'VectorMotion Studio MCP',
      },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        max_tokens: 4096,
        messages: [
          {
            role: 'system',
            content: systemPrompt,
          },
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: {
                  url: `data:${overview.mimeType};base64,${overview.data}`,
                },
              },
              {
                type: 'text',
                text: promptText,
              },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      const err = new Error(
        `OpenRouter HTTP ${response.status}: ${errBody.slice(0, 140) || response.statusText}`
      ) as Error & { status?: number };
      err.status = response.status;
      throw err;
    }

    const json = (await response.json()) as {
      choices?: Array<{
        message?: {
          content?: string | Array<{ type?: string; text?: string }>;
        };
      }>;
    };

    const rawContent = json.choices?.[0]?.message?.content;
    let text = '';
    if (typeof rawContent === 'string') {
      text = rawContent;
    } else if (Array.isArray(rawContent)) {
      text = rawContent
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('\n');
    }

    if (!text.trim()) {
      throw new Error(`Empty response from ${OPENROUTER_MODEL_TAG}`);
    }
    return text;
  })();
  // Prevent Node unhandledRejection if fetch rejects after abort/timeout already settled the race
  fetchPromise.catch(() => undefined);

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } catch (err) {
    if (controller.signal.aborted && !(err instanceof VisionTimeoutError)) {
      throw new VisionTimeoutError(OPENROUTER_MODEL_TAG, effectiveTimeoutMs);
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Vision Critic v1.3 Parallel Hedged Race (Strict 34s Wall-Clock Budget):
 * - Enforces a hard TOTAL_BUDGET_MS = 34s global deadline safely under Gemini Web's ~45s timeout.
 * - Starts `gemini-4-hydrogen` (`ThinkingLevel.LOW`) immediately at t = 0.
 * - Hedged Parallel Launch: If `gemini-4-hydrogen` fails (503/error) OR has not resolved within 6000ms,
 *   launches BOTH `gemini-3.8-flash` (different Gemini API key if available, `ThinkingLevel.MINIMAL`)
 *   AND OpenRouter (`nvidia/nemotron-3.5-super-vl:free`, `max_tokens: 4096`) in parallel while keeping
 *   `gemini-4-hydrogen` alive if it has not failed.
 * - First Valid Winner: The first provider returning a valid parsed JSON critique wins immediately and
 *   aborts all other in-flight AbortControllers. If all fail or 34s expires, resolves cleanly with `{ status: 'timeout' }`.
 */
export async function runVisionCritic(input: VisionCriticInput): Promise<VisionCritiqueResult> {
  const startedAt = Date.now();
  const deadlineAt = startedAt + TOTAL_BUDGET_MS;
  const getRemainingBudgetMs = () => Math.max(0, deadlineAt - Date.now());

  const keys = getConfiguredApiKeys();
  const openRouterKey = getOpenRouterApiKey();

  if (keys.length === 0 && !openRouterKey) {
    return {
      enabled: false,
      status: 'disabled',
      note: 'Neither GEMINI_API_KEYS nor OPENROUTER_API_KEY is configured in mcp-server/.env; relying on deterministic objective geometry & stock audit.',
    };
  }

  if (!input.imageDataUrl) {
    return {
      enabled: true,
      status: 'fallback_math_only',
      note: 'No snapshot image available for visual review; relying on objective geometry & stock audit.',
      latencyMs: Date.now() - startedAt,
    };
  }

  const overview = parseDataUrl(input.imageDataUrl);
  const parsedTiles = (input.tiles ?? [])
    .filter((t) => typeof t.dataUrl === 'string' && t.dataUrl.length > 0)
    .map((t) => {
      const parsed = parseDataUrl(t.dataUrl);
      return {
        label: t.label,
        mimeType: parsed.mimeType,
        data: parsed.data,
      };
    });

  const cacheKey = makeCacheKey(input.documentId, input.regionKey);
  const previousSnapshot = previousSnapshotCache.get(cacheKey);
  const hasPreviousImage = Boolean(previousSnapshot && previousSnapshot.data.length > 0);
  const promptText = buildCoordinatePrompt(
    input,
    hasPreviousImage,
    parsedTiles.map((t) => t.label)
  );
  const openRouterPrompt = buildCoordinatePrompt(input, false, []);

  const persistCurrentSnapshot = () => {
    storeCachedSnapshot(cacheKey, {
      mimeType: overview.mimeType,
      data: overview.data,
      timestamp: Date.now(),
    });
  };

  const orderedKeys = getOrderedCandidateKeys(keys);
  const hydrogenKey = orderedKeys[0];
  const flashKey = orderedKeys.length > 1 ? orderedKeys[1] : orderedKeys[0];

  return new Promise<VisionCritiqueResult>((resolve) => {
    let settled = false;
    let hedgesLaunched = false;
    let activeCount = 0;
    const controllers = new Set<AbortController>();
    const failureNotes: string[] = [];
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    let globalTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (winnerController?: AbortController) => {
      if (hedgeTimer !== undefined) {
        clearTimeout(hedgeTimer);
        hedgeTimer = undefined;
      }
      if (globalTimer !== undefined) {
        clearTimeout(globalTimer);
        globalTimer = undefined;
      }
      for (const ctrl of controllers) {
        if (ctrl !== winnerController && !ctrl.signal.aborted) {
          ctrl.abort();
        }
      }
      controllers.clear();
    };

    const resolveWinner = (result: VisionCritiqueSuccess, winnerController: AbortController) => {
      if (settled) return;
      settled = true;
      cleanup(winnerController);
      persistCurrentSnapshot();
      resolve(result);
    };

    const resolveTimeout = (reason?: string) => {
      if (settled) return;
      settled = true;
      if (reason) failureNotes.push(reason);
      cleanup();
      persistCurrentSnapshot();
      const latencyMs = Date.now() - startedAt;
      resolve({
        enabled: true,
        status: 'timeout',
        note: `Vision Critic hedged race did not complete within ${TOTAL_BUDGET_MS / 1000}s (${failureNotes.slice(-4).join(' | ') || 'no provider succeeded'}). Returning clean inspect_scene payload without blocking.`,
        latencyMs,
      });
    };

    const checkAllDone = () => {
      if (settled) return;
      if (hedgesLaunched && activeCount === 0) {
        resolveTimeout();
      }
    };

    const launchGeminiRacer = (
      model: 'gemini-4-hydrogen' | 'gemini-3.8-flash',
      apiKey: string,
      isPrimaryHydrogen: boolean
    ) => {
      if (settled) return;
      const rem = getRemainingBudgetMs();
      if (rem < 500) {
        if (isPrimaryHydrogen && !hedgesLaunched) launchHedges();
        checkAllDone();
        return;
      }

      const controller = new AbortController();
      controllers.add(controller);
      activeCount++;

      void (async () => {
        try {
          const rawText = await callSingleModelWithAbortTimeout(
            apiKey,
            model,
            overview,
            parsedTiles,
            promptText,
            rem,
            controller,
            previousSnapshot
          );
          if (settled) return;

          const parsed = parseCritiqueJson(rawText);
          const latencyMs = Date.now() - startedAt;
          console.error(
            `[VisionCritic] Winner ${model} (${maskKey(apiKey)}, ${parsedTiles.length} tile(s)) -> ${parsed.verdict} ${parsed.score}/10, ${parsed.defects.length} defect(s), ${parsed.regressions.length} regression(s) (${latencyMs}ms)`
          );
          resolveWinner(
            {
              enabled: true,
              status: 'ok',
              model,
              modelUsed: model,
              latencyMs,
              verdict: parsed.verdict,
              score: parsed.score,
              inspectedTileCount: parsedTiles.length,
              comparedAgainstPrevious: hasPreviousImage,
              literalObservations: parsed.literalObservations,
              regressions: parsed.regressions,
              defects: parsed.defects,
            },
            controller
          );
        } catch (err) {
          if (settled) return;
          const status = extractHttpStatus(err);
          const msg = err instanceof Error ? err.message : String(err);
          const isTimeout = err instanceof VisionTimeoutError || /timed out|aborted/i.test(msg);

          if (status === 429 || status === 503) {
            keyCooldownUntil.set(apiKey, Date.now() + COOLDOWN_RATE_LIMIT_MS);
          } else if (status === 403 || status === 401) {
            keyCooldownUntil.set(apiKey, Date.now() + COOLDOWN_FORBIDDEN_MS);
          }

          const shortErr = `${model}@${maskKey(apiKey)}: ${status ?? (isTimeout ? 'TIMEOUT' : 'ERR')} ${msg.slice(0, 90)}`;
          failureNotes.push(shortErr);
          console.error(`[VisionCritic] Racer failed (${shortErr})`);

          // If primary hydrogen fails early, immediately launch hedged Flash + OpenRouter race
          if (isPrimaryHydrogen && !hedgesLaunched) {
            launchHedges();
          }
        } finally {
          controllers.delete(controller);
          activeCount = Math.max(0, activeCount - 1);
          checkAllDone();
        }
      })();
    };

    const launchOpenRouterRacer = (apiKey: string) => {
      if (settled) return;
      const rem = getRemainingBudgetMs();
      if (rem < 500) {
        checkAllDone();
        return;
      }

      const controller = new AbortController();
      controllers.add(controller);
      activeCount++;

      void (async () => {
        try {
          const rawText = await callOpenRouterFallbackWithTimeout(
            apiKey,
            overview,
            openRouterPrompt,
            rem,
            controller
          );
          if (settled) return;

          const parsed = parseCritiqueJson(rawText);
          const latencyMs = Date.now() - startedAt;
          console.error(
            `[VisionCritic] Winner ${OPENROUTER_MODEL_TAG} -> ${parsed.verdict} ${parsed.score}/10, ${parsed.defects.length} defect(s) (${latencyMs}ms)`
          );
          resolveWinner(
            {
              enabled: true,
              status: 'ok',
              model: OPENROUTER_MODEL_TAG,
              modelUsed: OPENROUTER_MODEL_TAG,
              latencyMs,
              verdict: parsed.verdict,
              score: parsed.score,
              inspectedTileCount: 0,
              comparedAgainstPrevious: false,
              literalObservations: parsed.literalObservations,
              regressions: parsed.regressions,
              defects: parsed.defects,
            },
            controller
          );
        } catch (err) {
          if (settled) return;
          const status = extractHttpStatus(err);
          const msg = err instanceof Error ? err.message : String(err);
          const isTimeout = err instanceof VisionTimeoutError || /timed out|aborted/i.test(msg);
          const shortErr = `${OPENROUTER_MODEL_TAG}: ${status ?? (isTimeout ? 'TIMEOUT' : 'ERR')} ${msg.slice(0, 90)}`;
          failureNotes.push(shortErr);
          console.error(`[VisionCritic] Racer failed (${shortErr})`);
        } finally {
          controllers.delete(controller);
          activeCount = Math.max(0, activeCount - 1);
          checkAllDone();
        }
      })();
    };

    const launchHedges = () => {
      if (settled || hedgesLaunched) return;
      hedgesLaunched = true;
      if (hedgeTimer !== undefined) {
        clearTimeout(hedgeTimer);
        hedgeTimer = undefined;
      }

      const elapsedMs = Date.now() - startedAt;
      const launchedTargets: string[] = [];
      if (flashKey) {
        launchedTargets.push(`gemini-3.8-flash@${maskKey(flashKey)}`);
        launchGeminiRacer('gemini-3.8-flash', flashKey, false);
      }
      if (openRouterKey) {
        launchedTargets.push(OPENROUTER_MODEL_TAG);
        launchOpenRouterRacer(openRouterKey);
      }

      if (launchedTargets.length > 0) {
        console.error(
          `[VisionCritic] Hedged parallel launch at t=${elapsedMs}ms: ${launchedTargets.join(' + ')} (${Math.round(getRemainingBudgetMs() / 1000)}s left)`
        );
      }
      checkAllDone();
    };

    // Strict 34s global wall-clock deadline guarantees clean resolution under Gemini Web's ~45s limit
    globalTimer = setTimeout(() => {
      resolveTimeout(`global ${TOTAL_BUDGET_MS / 1000}s budget expired`);
    }, TOTAL_BUDGET_MS);

    if (hydrogenKey) {
      // Launch gemini-4-hydrogen (ThinkingLevel.LOW) immediately at t = 0
      launchGeminiRacer('gemini-4-hydrogen', hydrogenKey, true);
      // If hydrogen hasn't resolved within 6000ms (and hasn't already failed), launch hedges in parallel
      hedgeTimer = setTimeout(() => {
        launchHedges();
      }, HEDGE_DELAY_MS);
    } else if (openRouterKey) {
      // No Gemini keys configured: start OpenRouter immediately at t = 0 with full 34s budget
      launchHedges();
    } else {
      resolveTimeout('no configured providers');
    }
  });
}
