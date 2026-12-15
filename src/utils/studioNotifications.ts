export type StudioNotificationKind = 'shots' | 'ai-done' | 'export-done';

const ALERTS_STORAGE_KEY = 'vm_studio_alerts_enabled';
const DEFAULT_DOC_TITLE = 'VectorMotion Studio';
let visibilityListenerBound = false;

export function isStudioAlertsEnabled(): boolean {
  return false;
}

export function setStudioAlertsEnabled(enabled: boolean): boolean {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(ALERTS_STORAGE_KEY, enabled ? 'true' : 'false');
    } catch {
      // ignore storage quota / restricted context
    }
  }
  return enabled;
}

export function getDesktopNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported';
  }
  return Notification.permission;
}

export async function requestDesktopNotificationPermission(): Promise<
  NotificationPermission | 'unsupported'
> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported';
  }
  if (Notification.permission === 'granted' || Notification.permission === 'denied') {
    return Notification.permission;
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

function bindTitleRestoreListener(): void {
  if (visibilityListenerBound || typeof document === 'undefined') return;
  visibilityListenerBound = true;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && document.title !== DEFAULT_DOC_TITLE) {
      document.title = DEFAULT_DOC_TITLE;
    }
  });
}

export function playStudioChime(kind: StudioNotificationKind): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes =
      kind === 'shots'
        ? [
            { freq: 659.25, start: 0, dur: 0.16 }, // E5
            { freq: 880.0, start: 0.12, dur: 0.3 }, // A5
          ]
        : kind === 'export-done'
          ? [
              { freq: 523.25, start: 0, dur: 0.24 }, // C5
              { freq: 783.99, start: 0.14, dur: 0.42 }, // G5
            ]
          : [
              { freq: 587.33, start: 0, dur: 0.16 }, // D5
              { freq: 783.99, start: 0.12, dur: 0.28 }, // G5
            ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(0.13, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 850);
  } catch {
    // Autoplay policy or headless environment — ignore cleanly
  }
}

export function notifyStudioEvent(_opts: {
  kind: StudioNotificationKind;
  title: string;
  body: string;
  tag?: string;
  onFocusClick?: () => void;
}): void {
  // Desktop & audio AI notifications moved to the standalone Gemini browser extension.
}
