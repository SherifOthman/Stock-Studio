import { StudioDocument } from '../types';

const DB_NAME = 'VectorMotionStudioDB';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_ASSETS = 'assets';
const OPEN_TABS_KEY = 'vm_studio_open_tab_ids_v1';
const ACTIVE_TAB_KEY = 'vm_studio_active_tab_id_v1';

/**
 * Lightweight native IndexedDB Project Gallery persistence layer.
 * Auto-saves every Studio document (full SVG layer tree, <defs>, artboard, title, updatedAt)
 * and keeps projects safely archived even when their editor tab is closed.
 */
class ProjectGalleryStorage {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memCache = new Map<string, StudioDocument>();

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }

    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
            db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_ASSETS)) {
            db.createObjectStore(STORE_ASSETS, { keyPath: 'id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });

    return this.dbPromise;
  }

  private async runTx<T>(
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T | null> {
    const db = await this.openDb();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, mode);
      const store = tx.objectStore(STORE_PROJECTS);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async listProjects(): Promise<StudioDocument[]> {
    try {
      const rows = await this.runTx<StudioDocument[]>('readonly', (s) => s.getAll());
      if (rows) {
        for (const doc of rows) {
          this.memCache.set(doc.id, doc);
        }
        return rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      }
    } catch {
      // Fallback to in-memory cache if IndexedDB is blocked in private mode
    }
    return Array.from(this.memCache.values()).sort(
      (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
    );
  }

  async getProject(id: string): Promise<StudioDocument | null> {
    try {
      const row = await this.runTx<StudioDocument | undefined>('readonly', (s) => s.get(id));
      if (row) {
        this.memCache.set(row.id, row);
        return row;
      }
    } catch {
      // Fallback to memory cache
    }
    return this.memCache.get(id) ?? null;
  }

  async saveProject(doc: StudioDocument): Promise<void> {
    const normalized: StudioDocument = {
      ...doc,
      updatedAt: doc.updatedAt || Date.now(),
    };
    this.memCache.set(normalized.id, normalized);
    try {
      await this.runTx('readwrite', (s) => s.put(normalized));
    } catch {
      // Keep in-memory copy when IndexedDB quota or private mode denies writes
    }
  }

  async duplicateProject(id: string): Promise<StudioDocument | null> {
    const source = await this.getProject(id);
    if (!source) return null;

    const copyId = `doc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const copyName = source.name.endsWith('(Copy)')
      ? `${source.name} 2`
      : `${source.name} (Copy)`;

    const cloned: StudioDocument = {
      ...source,
      id: copyId,
      name: copyName,
      artboard: { ...source.artboard },
      motions: { ...source.motions },
      lockedLayers: { ...source.lockedLayers },
      ...(source.backdropGenerator
        ? {
            backdropGenerator: {
              ...source.backdropGenerator,
              palette: { ...source.backdropGenerator.palette },
            },
          }
        : {}),
      updatedAt: Date.now(),
    };

    await this.saveProject(cloned);
    return cloned;
  }

  async deleteProject(id: string): Promise<void> {
    this.memCache.delete(id);
    try {
      await this.runTx('readwrite', (s) => s.delete(id));
    } catch {
      // Ignore storage deletion errors
    }
  }

  loadOpenTabSession(): { tabIds: string[] | null; activeTabId: string | null } {
    if (typeof window === 'undefined') return { tabIds: null, activeTabId: null };
    try {
      const rawTabs = window.localStorage.getItem(OPEN_TABS_KEY);
      const activeTabId = window.localStorage.getItem(ACTIVE_TAB_KEY);
      if (!rawTabs) return { tabIds: null, activeTabId };
      const parsed = JSON.parse(rawTabs);
      if (Array.isArray(parsed)) {
        const cleanIds = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
        return { tabIds: cleanIds, activeTabId };
      }
    } catch {
      // Ignore storage access errors
    }
    return { tabIds: null, activeTabId: null };
  }

  saveOpenTabSession(tabIds: string[], activeTabId: string): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(tabIds));
      window.localStorage.setItem(ACTIVE_TAB_KEY, activeTabId);
    } catch {
      // Ignore storage access errors
    }
  }
}

export const projectGallery = new ProjectGalleryStorage();
