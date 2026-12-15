const DEFAULT_SETTINGS = {
  soundEnabled: true,
  desktopNotifEnabled: true,
  onlyWhenBackground: false,
};

const notifTabMap = new Map();

async function getSettings() {
  try {
    const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
    return { ...DEFAULT_SETTINGS, ...stored };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function showGeminiNotification({ title, message, tabId, windowId }) {
  const notifId = `gemini-done-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  if (typeof tabId === 'number' && typeof windowId === 'number') {
    notifTabMap.set(notifId, { tabId, windowId });
  }

  chrome.notifications.create(notifId, {
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: title || 'Gemini finished responding',
    message: message || 'Your Gemini response is ready.',
    priority: 2,
    silent: true,
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await getSettings();
  await chrome.storage.local.set(current);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'GEMINI_RESPONSE_DONE') {
    (async () => {
      const settings = await getSettings();
      if (settings.desktopNotifEnabled) {
        showGeminiNotification({
          title: msg.chatTitle ? `Gemini Ready — ${msg.chatTitle}` : 'Gemini Ready',
          message: msg.preview || 'Gemini finished generating its response.',
          tabId: sender?.tab?.id,
          windowId: sender?.tab?.windowId,
        });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === 'TEST_NOTIFICATION') {
    showGeminiNotification({
      title: 'Gemini Response Notifier',
      message: 'Test alert — sound & desktop notifications are active!',
      tabId: sender?.tab?.id,
      windowId: sender?.tab?.windowId,
    });
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

chrome.notifications.onClicked.addListener(async (notifId) => {
  const target = notifTabMap.get(notifId);
  notifTabMap.delete(notifId);
  try {
    chrome.notifications.clear(notifId);
  } catch {
    // ignore
  }

  if (target) {
    try {
      await chrome.windows.update(target.windowId, { focused: true });
      await chrome.tabs.update(target.tabId, { active: true });
    } catch {
      // Tab or window may have been closed
    }
  }
});

chrome.notifications.onClosed.addListener((notifId) => {
  notifTabMap.delete(notifId);
});
