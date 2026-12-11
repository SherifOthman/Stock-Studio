export type StudioNotificationKind = 'shots' | 'ai-done' | 'export-done';

const ALERTS_STORAGE_KEY = 'vm_studio_alerts_enabled';
const DEFAULT_DOC_TITLE = 'VectorMotion Studio';
let visibilityListenerBound = false;

export function isStudioAlertsEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(ALERTS_STORAGE_KEY);
    return raw !== 'false';
  } catch {
    return true;
  }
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

export function notifyStudioEvent(opts: {
  kind: StudioNotificationKind;
  title: string;
  body: string;
  tag?: string;
  onFocusClick?: () => void;
}): void {
  if (!isStudioAlertsEnabled()) return;

  playStudioChime(opts.kind);

  const isHidden = typeof document !== 'undefined' && document.hidden;
  if (isHidden && typeof document !== 'undefined') {
    bindTitleRestoreListener();
    document.title = `🔔 ${opts.title}`;
  }

  if (
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted' &&
    isHidden
  ) {
    try {
      const n = new Notification(opts.title, {
        body: opts.body,
        tag: opts.tag,
        silent: true, // We already played our crisp Web Audio chime
      });
      n.onclick = () => {
        try {
          window.focus();
          opts.onFocusClick?.();
          n.close();
        } catch {
          // ignore
        }
      };
    } catch {
      // Ignore Notification constructor errors in restricted browsers/headless runners
    }
  }
}
