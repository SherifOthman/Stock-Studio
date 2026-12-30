import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  classifyErrorKind,
  createDiagnosticId,
  emitDiagnostic,
  getDiagnosticContext,
  isDiagnosticsEnabled,
  summarizeMcpContent,
  utf8ByteLength,
} from '../../shared/mcpDiagnostics.mjs';

export type StudioDomain = 'svg' | 'video' | 'image';

export interface StudioEndpointConfig {
  studio: StudioDomain;
  label: string;
  mcpUrl: string;
  healthUrl: string;
}

export function getDefaultStudioEndpoints(ports?: Partial<Record<StudioDomain, number>>): Record<StudioDomain, StudioEndpointConfig> {
  const svgPort = ports?.svg ?? Number(process.env.MCP_HTTP_PORT || 4110);
  const vidPort = ports?.video ?? Number(process.env.VIDEO_MCP_HTTP_PORT || 4120);
  const imgPort = ports?.image ?? Number(process.env.IMAGE_MCP_HTTP_PORT || 4130);
  return {
    svg: {
      studio: 'svg',
      label: 'VectorMotion SVG Studio (EPS-10 Vector Illustrations)',
      mcpUrl: `http://127.0.0.1:${svgPort}/mcp`,
      healthUrl: `http://127.0.0.1:${svgPort}/health`,
    },
    video: {
      studio: 'video',
      label: 'VectorMotion Video Studio (4K 3D WebGL & 2D Motion)',
      mcpUrl: `http://127.0.0.1:${vidPort}/mcp`,
      healthUrl: `http://127.0.0.1:${vidPort}/health`,
    },
    image: {
      studio: 'image',
      label: 'VectorMotion Image Studio (6K-10K Stills & Transparent PNG)',
      mcpUrl: `http://127.0.0.1:${imgPort}/mcp`,
      healthUrl: `http://127.0.0.1:${imgPort}/health`,
    },
  };
}

export class HubBackendRouter {
  private hubKey: string;
  private endpoints: Record<StudioDomain, StudioEndpointConfig>;
  private uiBaseUrl: string;
  private activeStudio: StudioDomain | null = null;

  constructor(options: {
    hubKey: string;
    ports?: Partial<Record<StudioDomain, number>>;
    uiBaseUrl?: string;
  }) {
    this.hubKey = options.hubKey;
    this.endpoints = getDefaultStudioEndpoints(options.ports);
    this.uiBaseUrl = (options.uiBaseUrl ?? process.env.VM_UI_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
  }

  getActiveStudio(): StudioDomain | null {
    return this.activeStudio;
  }

  setActiveStudio(studio: StudioDomain): void {
    this.activeStudio = studio;
  }

  private async withStudioClient<T>(
    studio: StudioDomain,
    fn: (client: Client) => Promise<T>,
    diagMeta?: { requestId?: string; parentId?: string; internalReason?: string }
  ): Promise<T> {
    const cfg = this.endpoints[studio];
    const headers: Record<string, string> = { 'x-vm-hub-key': this.hubKey };
    if (isDiagnosticsEnabled()) {
      const ctx = getDiagnosticContext();
      const parentId = diagMeta?.parentId ?? ctx?.requestId;
      const reqId = diagMeta?.requestId ?? createDiagnosticId('hprx');
      headers['x-vm-request-id'] = reqId;
      if (parentId) headers['x-vm-parent-id'] = parentId;
      headers['x-vm-origin'] = 'hub_internal';
      const internalReason = diagMeta?.internalReason ?? ctx?.internalReason;
      if (internalReason) headers['x-vm-internal-reason'] = internalReason;
    }
    const transport = new StreamableHTTPClientTransport(new URL(cfg.mcpUrl), {
      requestInit: {
        headers,
      },
    });
    const client = new Client({ name: 'vectormotion-hub-proxy', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      return await fn(client);
    } finally {
      await transport.close().catch(() => {});
      await client.close().catch(() => {});
    }
  }

  async notifyUiSwitch(studio: StudioDomain): Promise<boolean> {
    try {
      const res = await fetch(`${this.uiBaseUrl}/api/hub-workspace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studio }),
        signal: AbortSignal.timeout(1200),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async checkStudioHealth(studio: StudioDomain): Promise<{ online: boolean; bridgeConnected?: boolean }> {
    try {
      const res = await fetch(this.endpoints[studio].healthUrl, { signal: AbortSignal.timeout(1200) });
      if (!res.ok) return { online: false };
      const json = (await res.json()) as { ok?: boolean; bridgeConnected?: boolean };
      return { online: Boolean(json.ok), bridgeConnected: Boolean(json.bridgeConnected) };
    } catch {
      return { online: false };
    }
  }

  async checkAllHealth(): Promise<Record<StudioDomain, { online: boolean; bridgeConnected?: boolean }>> {
    const [svg, video, image] = await Promise.all([
      this.checkStudioHealth('svg'),
      this.checkStudioHealth('video'),
      this.checkStudioHealth('image'),
    ]);
    return { svg, video, image };
  }

  async waitForBridgeConnected(
    studio: StudioDomain,
    timeoutMs = 2500,
    pollIntervalMs = 150
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      const health = await this.checkStudioHealth(studio);
      if (health.bridgeConnected) return true;
      if (!health.online || Date.now() >= deadline) return false;
      const remaining = deadline - Date.now();
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(10, remaining))));
    }
  }

  async getToolSchemas(studio: StudioDomain, names?: string[]) {
    return this.withStudioClient(studio, async (client) => {
      const { tools } = await client.listTools();
      return tools.filter(tool => !names || names.includes(tool.name))
        .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    });
  }

  async enterStudioCorridor(studio: StudioDomain): Promise<{
    ok: boolean;
    studio: StudioDomain;
    label: string;
    bridgeConnected: boolean;
    instructions: string;
    tools: Array<{ name: string; description: string; params: string[]; required: string[] }>;
    initialStateText?: string;
  }> {
    this.activeStudio = studio;
    await this.notifyUiSwitch(studio);
    const bridgeConnected = await this.waitForBridgeConnected(studio, 2500, 150);

    return this.withStudioClient(studio, async (client) => {
      const instructions = [
        "Use typed shortcuts when they cover all parameters. Otherwise use studio_call with the native name or studio_batch for related steps. Do not pass shortcut names to studio_call.",
        "Use get_tool_schema with toolNames to get full native types. Copy the exact tab id returned by create, verify against list if missing, and retry without duplicating tabs.",
        "Check get_render_health before heavy tasks and get_quality_report before visual review. Technical pass is not visual approval.",
        studio === 'svg' ? "Keep independent shapes in separate semantic layers. Sibling paths may be interpreted as shading on the first path." : "",
        studio === 'svg' ? "Lighting/shadow routing: use `apply_lighting` (`svg_apply_lighting`) for native gradients on original solid shapes (one overlapping light per shape, no strips) (preview `apply: false`, commit `apply: true`), `project_shadow` (`svg_project_shadow`) for independent cast/contact shadows on solid known receivers with distinct targetLayerId; never bake into the receiver, `carve_shaded_region` strictly for geometric boolean overlay clipping (not light physics), and `create_water_reflection` for shoreline wave reflections." : "",
        client.getInstructions() || ''
      ].filter(Boolean).join('\n');
      const listed = await client.listTools();
      const tools = (listed.tools ?? []).map((t) => {
        const props =
          t.inputSchema && typeof t.inputSchema === 'object' && 'properties' in t.inputSchema
            ? Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})
            : [];
        return {
          name: t.name,
          description: (t.description || '').slice(0, 520),
          params: props,
          required: t.inputSchema.required ?? [],
        };
      });

      const statusTool = studio === 'svg' ? 'list_document_tabs' : studio === 'video' ? 'list_video_tabs' : 'list_image_tabs';
      let initialStateText: string | undefined;
      const probeStart = Date.now();
      try {
        const res = await client.callTool({ name: statusTool, arguments: {} });
        const firstText = Array.isArray(res.content) ? res.content.find((c) => c.type === 'text') : undefined;
        if (firstText && 'text' in firstText) initialStateText = firstText.text;
        if (isDiagnosticsEnabled()) {
          emitDiagnostic({
            service: 'hub',
            kind: 'internal_call',
            origin: 'internal',
            internalReason: 'select_studio_probe',
            parentId: getDiagnosticContext()?.requestId,
            studio,
            toolName: statusTool,
            status: res.isError ? 'error' : 'ok',
            durationMs: Date.now() - probeStart,
            reqBytes: utf8ByteLength({ name: statusTool, arguments: {} }),
            resBytes: utf8ByteLength(res),
            contentSummary: summarizeMcpContent(res.content),
          });
        }
      } catch (err) {
        if (isDiagnosticsEnabled()) {
          const msg = err instanceof Error ? err.message : String(err);
          const errorKind = classifyErrorKind(msg, 'transport_error');
          emitDiagnostic({
            service: 'hub',
            kind: 'internal_call',
            origin: 'internal',
            internalReason: 'select_studio_probe',
            parentId: getDiagnosticContext()?.requestId,
            studio,
            toolName: statusTool,
            status: errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error',
            durationMs: Date.now() - probeStart,
            reqBytes: utf8ByteLength({ name: statusTool, arguments: {} }),
            errorKind,
            error: msg,
          });
        }
        /* ignore if bridge not connected yet */
      }

      return {
        ok: true,
        studio,
        label: this.endpoints[studio].label,
        bridgeConnected,
        instructions,
        tools,
        initialStateText,
      };
    });
  }

  async callStudioTool(
    studio: StudioDomain,
    toolName: string,
    args: Record<string, unknown>,
    diagMeta?: { requestId?: string; parentId?: string; internalReason?: string; skipProxyLog?: boolean }
  ): Promise<{ isError?: boolean; content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> }> {
    this.activeStudio = studio;
    void this.notifyUiSwitch(studio);
    const diagEnabled = isDiagnosticsEnabled();
    const startedAt = Date.now();
    const parentId = diagMeta?.parentId ?? getDiagnosticContext()?.requestId;
    const proxyRequestId = diagMeta?.requestId ?? (diagEnabled ? createDiagnosticId('hprx') : undefined);
    const reqBytes = diagEnabled ? utf8ByteLength({ name: toolName, arguments: args }) : 0;
    try {
      const outcome = await this.withStudioClient(studio, async (client) => {
        const result = await client.callTool({ name: toolName, arguments: args });
        const items: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];
        if (Array.isArray(result.content)) {
          for (const item of result.content) {
            if (item && typeof item === 'object' && item.type === 'text' && 'text' in item) {
              items.push({ type: 'text', text: String(item.text) });
            } else if (item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string') {
              items.push({ type: 'image', data: item.data, mimeType: item.mimeType });
            }
          }
        }
        if (items.length === 0) {
          items.push({ type: 'text', text: JSON.stringify(result) });
        }
        return {
          isError: Boolean(result.isError),
          content: items,
        };
      }, { requestId: proxyRequestId, parentId, internalReason: diagMeta?.internalReason });

      if (diagEnabled && !diagMeta?.skipProxyLog) {
        const firstErrText = outcome.isError
          ? outcome.content.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text
          : undefined;
        const errorKind = outcome.isError ? classifyErrorKind(firstErrText, 'tool_error') : undefined;
        emitDiagnostic({
          service: 'hub',
          kind: diagMeta?.internalReason ? 'internal_call' : 'mcp_proxy',
          origin: 'internal',
          ...(diagMeta?.internalReason ? { internalReason: diagMeta.internalReason } : {}),
          requestId: proxyRequestId,
          parentId,
          studio,
          toolName,
          status: outcome.isError
            ? (errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error')
            : 'ok',
          durationMs: Date.now() - startedAt,
          reqBytes,
          resBytes: utf8ByteLength(outcome),
          contentSummary: summarizeMcpContent(outcome.content),
          ...(errorKind ? { errorKind } : {}),
          ...(firstErrText ? { error: firstErrText } : {}),
        });
      }
      return outcome;
    } catch (err) {
      if (diagEnabled && !diagMeta?.skipProxyLog) {
        const msg = err instanceof Error ? err.message : String(err);
        const errorKind = classifyErrorKind(msg, 'transport_error');
        emitDiagnostic({
          service: 'hub',
          kind: diagMeta?.internalReason ? 'internal_call' : 'mcp_proxy',
          origin: 'internal',
          ...(diagMeta?.internalReason ? { internalReason: diagMeta.internalReason } : {}),
          requestId: proxyRequestId,
          parentId,
          studio,
          toolName,
          status: errorKind === 'timeout' ? 'timeout' : errorKind === 'disconnect' ? 'disconnected' : 'error',
          durationMs: Date.now() - startedAt,
          reqBytes,
          resBytes: 0,
          errorKind,
          error: msg,
        });
      }
      throw err;
    }
  }
}
