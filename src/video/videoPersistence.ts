import type {
  VideoCatalogEntry,
  VideoSceneState,
  VideoSettings,
  VideoTabSummary,
} from './types';

export interface PersistedBrowserVideoWorkspace {
  version: number;
  savedAt: string;
  activeTabId: string;
  tabs: VideoTabSummary[];
  scenesByTabId: Record<string, { scene: VideoSceneState | null; settings: VideoSettings }>;
  catalogEntries: VideoCatalogEntry[];
  thumbnailsById?: Record<string, string>;
  customExportsDir: string | null;
  keepAwakeEnabled: boolean;
  followAiLive?: boolean;
}

const DB_NAME = 'vectormotion_video_workspace_v1';
const STORE_NAME = 'workspace';
const WORKSPACE_KEY = 'active_state';
const LS_FALLBACK_KEY = 'vm_video_workspace_fallback_v1';

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveVideoWorkspaceLocal(
  payload: PersistedBrowserVideoWorkspace
): Promise<void> {
  try {
    const db = await openDatabase();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(payload, WORKSPACE_KEY);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      });
    }
  } catch {
    // fallback below
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const compact = JSON.stringify(payload);
      if (compact.length <= 2_500_000) {
        localStorage.setItem(LS_FALLBACK_KEY, compact);
      }
    }
  } catch {
    // ignore storage quota errors
  }
}

export async function loadVideoWorkspaceLocal(): Promise<PersistedBrowserVideoWorkspace | null> {
  try {
    const db = await openDatabase();
    if (db) {
      const result = await new Promise<PersistedBrowserVideoWorkspace | null>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).get(WORKSPACE_KEY);
          req.onsuccess = () => {
            db.close();
            resolve((req.result as PersistedBrowserVideoWorkspace | undefined) ?? null);
          };
          req.onerror = () => {
            db.close();
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      });
      if (result && Array.isArray(result.tabs)) {
        return result;
      }
    }
  } catch {
    // try localStorage fallback
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LS_FALLBACK_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as PersistedBrowserVideoWorkspace;
        if (parsed && Array.isArray(parsed.tabs)) {
          return parsed;
        }
      }
    }
  } catch {
    // ignore corrupt fallback
  }
  return null;
}
