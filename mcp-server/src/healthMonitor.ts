export interface BridgeHealthStatusPayload {
  wsConnected: boolean;
  tunnelActive: boolean;
  tunnelUrl: string | null;
  lastMcpRequestAt: number | null;
}

export interface NgrokTunnelCheckResult {
  tunnelActive: boolean;
  tunnelUrl: string | null;
}

interface NgrokTunnelEntry {
  public_url?: string;
  proto?: string;
  config?: {
    addr?: string;
  };
}

/**
 * Pure parser for ngrok's local inspection API (`http://127.0.0.1:4040/api/tunnels`).
 * Verifies an active public HTTPS tunnel is forwarding to the specified local MCP port.
 */
export function parseNgrokTunnelsResponse(
  payload: unknown,
  targetPort: number
): NgrokTunnelCheckResult {
  if (!payload || typeof payload !== 'object') {
    return { tunnelActive: false, tunnelUrl: null };
  }
  const tunnels = (payload as { tunnels?: unknown }).tunnels;
  if (!Array.isArray(tunnels)) {
    return { tunnelActive: false, tunnelUrl: null };
  }

  const portStr = String(targetPort);
  const matchesTargetPort = (addr?: string): boolean => {
    if (!addr || typeof addr !== 'string') return false;
    const trimmed = addr.trim().toLowerCase();
    if (trimmed === portStr) return true;
    // Matches http://localhost:4110, http://127.0.0.1:4110, localhost:4110, [::1]:4110, etc.
    const portSuffix = new RegExp(`(?::|/|^)${portStr}(?:/|$)`);
    return portSuffix.test(trimmed);
  };

  let fallbackHttpsUrl: string | null = null;

  for (const raw of tunnels) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as NgrokTunnelEntry;
    const url = typeof entry.public_url === 'string' ? entry.public_url.trim() : '';
    const isHttps = url.startsWith('https://') || entry.proto === 'https';
    if (!url || !isHttps) continue;

    if (matchesTargetPort(entry.config?.addr)) {
      return { tunnelActive: true, tunnelUrl: url };
    }
    if (!fallbackHttpsUrl && !entry.config?.addr) {
      fallbackHttpsUrl = url;
    }
  }

  if (fallbackHttpsUrl) {
    return { tunnelActive: true, tunnelUrl: fallbackHttpsUrl };
  }

  return { tunnelActive: false, tunnelUrl: null };
}

/**
 * Queries ngrok's local inspection API once with a hard 2s timeout.
 * Never throws — returns `{ tunnelActive: false, tunnelUrl: null }` if ngrok is stopped or unreachable.
 */
export async function checkNgrokTunnelOnce(
  targetPort: number,
  options?: { apiUrl?: string; timeoutMs?: number }
): Promise<NgrokTunnelCheckResult> {
  const apiUrl = options?.apiUrl ?? 'http://127.0.0.1:4040/api/tunnels';
  const timeoutMs = options?.timeoutMs ?? 2_000;
  try {
    const res = await fetch(apiUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { tunnelActive: false, tunnelUrl: null };
    }
    const json: unknown = await res.json();
    const ngrokResult = parseNgrokTunnelsResponse(json, targetPort);
    if (ngrokResult.tunnelActive) return ngrokResult;
  } catch {
    // ngrok not running; fall through to Tailscale Funnel check if configured
  }

  const tsDomain = (process.env.TAILSCALE_DOMAIN || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (tsDomain) {
    try {
      const tsUrl = `https://${tsDomain}`;
      const res = await fetch(`${tsUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        return { tunnelActive: true, tunnelUrl: tsUrl };
      }
    } catch {
      // Tailscale Funnel unreachable
    }
  }

  return { tunnelActive: false, tunnelUrl: null };
}

/**
 * Starts a lightweight periodic ngrok tunnel health poller (default every 10s, 2s timeout).
 */
export function startNgrokTunnelMonitor(params: {
  port: number;
  intervalMs?: number;
  timeoutMs?: number;
  apiUrl?: string;
  onUpdate: (result: NgrokTunnelCheckResult) => void;
}): () => void {
  const intervalMs = params.intervalMs ?? 10_000;
  let stopped = false;

  const poll = async () => {
    if (stopped) return;
    const result = await checkNgrokTunnelOnce(params.port, {
      apiUrl: params.apiUrl,
      timeoutMs: params.timeoutMs ?? 2_000,
    });
    if (!stopped) {
      params.onUpdate(result);
    }
  };

  void poll();
  const timer = setInterval(() => {
    void poll();
  }, intervalMs);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
