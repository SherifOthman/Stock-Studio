import type {
  ImageCatalogEntry,
  ImageSceneState,
  ImageSettings,
  ImageTabSummary,
} from './types';

export interface PersistedBrowserImageWorkspace {
  version: number;
  savedAt: string;
  activeTabId: string;
  tabs: ImageTabSummary[];
  scenesByTabId: Record<string, { scene: ImageSceneState | null; settings: ImageSettings }>;
  catalogEntries: ImageCatalogEntry[];
  thumbnailsById?: Record<string, string>;
  customExportsDir: string | null;
  keepAwakeEnabled: boolean;
  followAiLive?: boolean;
}

const DB_NAME = 'vectormotion_image_workspace_v1';
const STORE_NAME = 'workspace';
const WORKSPACE_KEY = 'active_state';
const LS_FALLBACK_KEY = 'vm_image_workspace_fallback_v1';

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveImageWorkspaceLocal(payload: PersistedBrowserImageWorkspace): Promise<void> {
  try {
    const db = await openDatabase();
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(payload, WORKSPACE_KEY);
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); resolve(); };
        } catch {
          db.close();
          resolve();
        }
      });
      return;
    }
  } catch { /* fallback */ }
  try {
    localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(payload));
  } catch { /* ignore */ }
}

export async function loadImageWorkspaceLocal(): Promise<PersistedBrowserImageWorkspace | null> {
  try {
    const db = await openDatabase();
    if (db) {
      const result = await new Promise<PersistedBrowserImageWorkspace | null>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).get(WORKSPACE_KEY);
          req.onsuccess = () => { db.close(); resolve((req.result as PersistedBrowserImageWorkspace) ?? null); };
          req.onerror = () => { db.close(); resolve(null); };
        } catch {
          db.close();
          resolve(null);
        }
      });
      if (result) return result;
    }
  } catch { /* fallback */ }
  try {
    const raw = localStorage.getItem(LS_FALLBACK_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as PersistedBrowserImageWorkspace;
  } catch {
    return null;
  }
}
