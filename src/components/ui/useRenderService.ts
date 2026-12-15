import { useEffect, useState } from 'react';
import { defaultVideoBridgeAdapter } from '../../video/videoBridgeAdapter';
import { defaultImageBridgeAdapter } from '../../image/imageBridgeAdapter';
import { useVideoStudioStore } from '../../video/useVideoStudioStore';
import { useImageStudioStore } from '../../image/useImageStudioStore';

type Studio = 'image' | 'video';
function base(studio: Studio) {
  return (studio === 'video' ? defaultVideoBridgeAdapter : defaultImageBridgeAdapter).getHttpBaseUrl();
}

export async function retryExport(studio: Studio, jobId: string) {
  const res = await fetch(base(studio) + '/render/retry', {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify({jobId}), signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw Error('Could not retry this export. Check the local render service.');
}

// Losing the editor WebSocket does not necessarily mean the HTTP renderer is down.
// Never export a stale server copy or replace unsynced edits with a polled snapshot.
export function useRenderService(studio: Studio, open: boolean, live: boolean,
  tabId: string, code: string | undefined, settings: object) {
  const [verified, setVerified] = useState<{tabId: string; code: string; settings: object}>();
  useEffect(() => {
    setVerified(undefined);
    if (!open || live) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const url = base(studio) + '/state?tabId=' + encodeURIComponent(tabId);
        const response = await fetch(url, {cache:'no-store',signal:AbortSignal.timeout(3000)});
        const {snapshot} = await response.json();
        if (disposed) return;
        if (!response.ok || !snapshot) throw Error('No render state');
        if (Array.isArray(snapshot.exportQueue)) {
          if (studio === 'video') useVideoStudioStore.setState({exportQueue:snapshot.exportQueue});
          else useImageStudioStore.setState({exportQueue:snapshot.exportQueue});
        }
        const matches = code && snapshot.scene?.code === code &&
          Object.entries(settings).every(([key,value]) => snapshot.settings?.[key] === value);
        setVerified(matches && code ? {tabId,code,settings} : undefined);
      } catch {
        if (!disposed) setVerified(undefined);
      } finally {
        if (!disposed) timer = setTimeout(poll, 2500);
      }
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [studio, open, live, tabId, code, settings]);
  return live || Boolean(verified && verified.tabId === tabId && verified.code === code && verified.settings === settings);
}
