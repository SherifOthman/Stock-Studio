export interface VideoBridgeHealthPayload {
  wsConnected: boolean;
  tunnelActive: boolean;
  tunnelUrl: string | null;
  lastMcpRequestAt: number | null;
}

export interface TunnelCheckResult {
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

export function parseNgrokTunnelsForPort(payload: unknown, targetPort: number): TunnelCheckResult {
  if (!payload || typeof payload !== 'object') {
    return { tunnelActive: false, tunnelUrl: null };
  }
  const tunnels = (payload as { tunnels?: unknown }).tunnels;
  if (!Array.isArray(tunnels)) {
    return { tunnelActive: false, tunnelUrl: null };
  }

  const portStr = String(targetPort);
  const portSuffix = new RegExp(`(?::|/|^)${portStr}(?:/|$)`);

  for (const raw of tunnels) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as NgrokTunnelEntry;
    const url = typeof entry.public_url === 'string' ? entry.public_url.trim() : '';
    const isHttps = url.startsWith('https://') || entry.proto === 'https';
    if (!url || !isHttps) continue;
    const addr = typeof entry.config?.addr === 'string' ? entry.config.addr.trim().toLowerCase() : '';
    if (addr === portStr || portSuffix.test(addr)) {
      return { tunnelActive: true, tunnelUrl: url };
    }
  }

  return { tunnelActive: false, tunnelUrl: null };
}

export async function checkVideoTunnelOnce(
  targetPort: number,
  options?: { apiUrl?: string; timeoutMs?: number }
): Promise<TunnelCheckResult> {
  const apiUrl = options?.apiUrl ?? 'http://127.0.0.1:4040/api/tunnels';
  const timeoutMs = options?.timeoutMs ?? 2_000;

  try {
    const res = await fetch(apiUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const json: unknown = await res.json();
      const matched = parseNgrokTunnelsForPort(json, targetPort);
      if (matched.tunnelActive) return matched;
    }
  } catch {
    // ngrok local API unavailable; fall through to Tailscale check
  }

  const tsDomain = (process.env.TAILSCALE_VIDEO_DOMAIN || process.env.TAILSCALE_DOMAIN || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (tsDomain) {
    const candidates = [`https://${tsDomain}/video`, `https://${tsDomain}`];
    for (const candidateBase of candidates) {
      try {
        const res = await fetch(`${candidateBase}/health`, {
          method: 'GET',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          const data = (await res.json()) as { service?: string };
          if (data?.service === 'vectormotion-video') {
            return { tunnelActive: true, tunnelUrl: candidateBase };
          }
        }
      } catch {
        // try next candidate
      }
    }
  }

  return { tunnelActive: false, tunnelUrl: null };
}

export function startVideoTunnelMonitor(params: {
  port: number;
  intervalMs?: number;
  timeoutMs?: number;
  apiUrl?: string;
  onUpdate: (result: TunnelCheckResult) => void;
}): () => void {
  const intervalMs = params.intervalMs ?? 10_000;
  let stopped = false;

  const poll = async () => {
    if (stopped) return;
    const result = await checkVideoTunnelOnce(params.port, {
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
