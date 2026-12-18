(() => {
  const DEFAULT_SETTINGS = {
    soundEnabled: true,
    desktopNotifEnabled: true,
    onlyWhenBackground: false,
  };

  const SETTLE_DELAY_MS = 950;
  const MIN_STREAM_MS = 350;
  const MANUAL_STOP_IGNORE_MS = 2500;

  let settings = { ...DEFAULT_SETTINGS };
  let sharedAudioCtx = null;

  let isCurrentlyGenerating = false;
  let generatingStartedAt = 0;
  let sawModelResponseActivity = false;
  let baselineSignature = '';
  let manualStopAt = 0;
  let settleTimer = null;
  let lastNotifiedSignature = '';

  function loadSettings() {
    try {
      chrome.storage.local.get(DEFAULT_SETTINGS, (res) => {
        if (chrome.runtime.lastError) return;
        settings = { ...DEFAULT_SETTINGS, ...res };
      });
    } catch {
      // ignore outside extension context
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      for (const key of Object.keys(changes)) {
        if (key in DEFAULT_SETTINGS) {
          settings[key] = changes[key].newValue;
        }
      }
    });
  } catch {
    // ignore
  }

  function unlockAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!sharedAudioCtx) {
        sharedAudioCtx = new AudioCtx();
      }
      if (sharedAudioCtx.state === 'suspended') {
        void sharedAudioCtx.resume().catch(() => {});
      }
    } catch {
      // ignore
    }
  }

  function playChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = sharedAudioCtx && sharedAudioCtx.state !== 'closed' ? sharedAudioCtx : new AudioCtx();
      sharedAudioCtx = ctx;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }

      const now = ctx.currentTime;
      const notes = [
        { freq: 659.25, start: 0.0, dur: 0.16 },   // E5
        { freq: 880.0, start: 0.13, dur: 0.28 },   // A5
        { freq: 1046.5, start: 0.27, dur: 0.36 },  // C6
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
    } catch {
      // Ignore if AudioContext cannot start cleanly
    }
  }

  function isStopResponseVisible() {
    return Boolean(
      document.querySelector(
        [
          'input-area-v2 [data-test-id="send-button-container"] gem-icon-button.stop',
          'input-area-v2 [data-test-id="send-button-container"] button[aria-label="Stop response"]',
          'input-area-v2 [data-test-id="send-button-container"] mat-icon[data-mat-icon-name="stop"]',
        ].join(', ')
      )
    );
  }

  function hasModelResponseActivity() {
    return Boolean(
      document.querySelector(
        [
          'model-response [aria-busy="true"]',
          'model-response thinking-dots-animation',
        ].join(', ')
      )
    );
  }

  function isGeneratingNow() {
    return isStopResponseVisible() || hasModelResponseActivity();
  }

  function getLatestResponseInfo() {
    const responses = document.querySelectorAll('model-response');
    const latest = responses.length > 0 ? responses[responses.length - 1] : null;
    const rawTitle = (document.title || 'Google Gemini').replace(/\s*-\s*Google Gemini$/i, '').trim();
    const chatTitle = rawTitle && rawTitle.toLowerCase() !== 'google gemini' ? rawTitle : '';

    let preview = '';
    let turnSignature = `${location.pathname}|${responses.length}`;

    if (latest) {
      const turnEl = latest.closest('.conversation-container');
      if (turnEl?.id) {
        turnSignature = `${location.pathname}|${turnEl.id}`;
      }
      const md = latest.querySelector('message-content div.markdown.markdown-main-panel');
      const text = (md?.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) {
        preview = text.length > 130 ? `${text.slice(0, 127)}...` : text;
      }
    }

    return {
      hasResponse: Boolean(latest),
      hasActions: Boolean(latest?.querySelector('message-actions copy-button, message-actions thumb-up-button')),
      chatTitle,
      preview,
      turnSignature,
    };
  }

  function clearSettleTimer() {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  }

  function notifyCompleted() {
    if (Date.now() - manualStopAt < MANUAL_STOP_IGNORE_MS) return;

    const info = getLatestResponseInfo();
    if (!info.hasResponse) return;
    if (!sawModelResponseActivity && info.turnSignature === baselineSignature) return;
    if (!sawModelResponseActivity && info.turnSignature === lastNotifiedSignature) return;

    const isBackground = document.hidden || !document.hasFocus();
    if (settings.onlyWhenBackground && !isBackground) return;

    lastNotifiedSignature = info.turnSignature;

    if (settings.soundEnabled) {
      playChime();
    }

    if (settings.desktopNotifEnabled) {
      try {
        chrome.runtime.sendMessage({
          type: 'GEMINI_RESPONSE_DONE',
          chatTitle: info.chatTitle,
          preview: info.preview,
        });
      } catch {
        // Ignore if extension context invalidated after reload
      }
    }
  }

  function evaluateState() {
    const active = isGeneratingNow();

    if (active) {
      clearSettleTimer();
      if (hasModelResponseActivity()) {
        sawModelResponseActivity = true;
      }
      if (!isCurrentlyGenerating) {
        isCurrentlyGenerating = true;
        generatingStartedAt = Date.now();
        sawModelResponseActivity = hasModelResponseActivity();
        baselineSignature = getLatestResponseInfo().turnSignature;
      }
      return;
    }

    if (!isCurrentlyGenerating) return;

    const elapsed = Date.now() - generatingStartedAt;
    clearSettleTimer();

    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (isGeneratingNow()) return;

      isCurrentlyGenerating = false;
      if (elapsed >= MIN_STREAM_MS) {
        notifyCompleted();
      }
      sawModelResponseActivity = false;
    }, SETTLE_DELAY_MS);
  }

  // Track user interaction so WebAudio stays unlocked & ignore manual Stop response button clicks
  window.addEventListener(
    'pointerdown',
    (ev) => {
      unlockAudio();
      const target = ev.target instanceof Element ? ev.target : null;
      if (
        target?.closest(
          '[data-test-id="send-button-container"] gem-icon-button.stop, [data-test-id="send-button-container"] button[aria-label="Stop response"]'
        )
      ) {
        manualStopAt = Date.now();
      }
    },
    true
  );

  window.addEventListener('keydown', () => unlockAudio(), true);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'PLAY_CHIME') {
      unlockAudio();
      playChime();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'GET_STATUS') {
      sendResponse({ generating: isGeneratingNow() });
      return false;
    }
    return false;
  });

  loadSettings();

  let evalScheduled = false;
  const scheduleEval = () => {
    if (evalScheduled) return;
    evalScheduled = true;
    setTimeout(() => {
      evalScheduled = false;
      evaluateState();
    }, 120);
  };

  const observer = new MutationObserver(scheduleEval);
  if (document.body) {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-busy', 'aria-label', 'class'],
    });
  }

  // Periodic safety poll in case an attribute update settled quietly
  setInterval(evaluateState, 1500);
})();
