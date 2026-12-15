const DEFAULT_SETTINGS = {
  soundEnabled: true,
  desktopNotifEnabled: true,
  onlyWhenBackground: false,
};

const keys = ['soundEnabled', 'desktopNotifEnabled', 'onlyWhenBackground'];
const statusEl = document.getElementById('status');

function setStatus(text) {
  statusEl.textContent = text;
  setTimeout(() => {
    if (statusEl.textContent === text) statusEl.textContent = '';
  }, 2500);
}

chrome.storage.local.get(DEFAULT_SETTINGS, (res) => {
  for (const key of keys) {
    const el = document.getElementById(key);
    if (el) {
      el.checked = Boolean(res[key]);
      el.addEventListener('change', () => {
        chrome.storage.local.set({ [key]: el.checked }, () => {
          setStatus('Saved');
        });
      });
    }
  }
});

function playLocalTestChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [
      { freq: 659.25, start: 0.0, dur: 0.16 },
      { freq: 880.0, start: 0.13, dur: 0.28 },
      { freq: 1046.5, start: 0.27, dur: 0.36 },
    ];
    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, now + note.start);
      gain.gain.setValueAtTime(0.0001, now + note.start);
      gain.gain.exponentialRampToValueAtTime(0.16, now + note.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.start + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.start);
      osc.stop(now + note.start + note.dur + 0.02);
    }
    setTimeout(() => void ctx.close().catch(() => {}), 900);
  } catch {
    // ignore
  }
}

document.getElementById('testBtn')?.addEventListener('click', () => {
  playLocalTestChime();
  chrome.runtime.sendMessage({ type: 'TEST_NOTIFICATION' }, () => {
    setStatus('Test notification sent!');
  });
});
