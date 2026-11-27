import { LibraryAsset, StudioDocument } from '../core/types';

export interface StudioBackupPayload {
  version: 1;
  exportedAt: number;
  projects: StudioDocument[];
  assets: LibraryAsset[];
}

export interface StudioStorageAdapter {
  readonly kind: 'indexeddb' | 'disk';
  listProjects(): Promise<StudioDocument[]>;
  loadProject(id: string): Promise<StudioDocument | null>;
  saveProject(doc: StudioDocument): Promise<void>;
  deleteProject(id: string): Promise<void>;
  listAssets(): Promise<LibraryAsset[]>;
  saveAsset(asset: LibraryAsset): Promise<void>;
  deleteAsset(id: string): Promise<void>;
  exportBackupJson(): Promise<string>;
  importBackupJson(json: string): Promise<{ projectsImported: number; assetsImported: number }>;
}

const DB_NAME = 'VectorMotionStudioDB';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_ASSETS = 'assets';

export class IndexedDBStorageAdapter implements StudioStorageAdapter {
  readonly kind = 'indexeddb' as const;
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memProjects = new Map<string, StudioDocument>();
  private memAssets = new Map<string, LibraryAsset>();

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
    storeName: string,
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T | null> {
    const db = await this.openDb();
    if (!db) return null;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async listProjects(): Promise<StudioDocument[]> {
    const res = await this.runTx<StudioDocument[]>(STORE_PROJECTS, 'readonly', (s) => s.getAll());
    if (res) {
      return res.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    return Array.from(this.memProjects.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async loadProject(id: string): Promise<StudioDocument | null> {
    const res = await this.runTx<StudioDocument | undefined>(STORE_PROJECTS, 'readonly', (s) =>
      s.get(id)
    );
    if (res !== null) return res ?? null;
    return this.memProjects.get(id) ?? null;
  }

  async saveProject(doc: StudioDocument): Promise<void> {
    this.memProjects.set(doc.id, doc);
    await this.runTx(STORE_PROJECTS, 'readwrite', (s) => s.put(doc));
  }

  async deleteProject(id: string): Promise<void> {
    this.memProjects.delete(id);
    await this.runTx(STORE_PROJECTS, 'readwrite', (s) => s.delete(id));
  }

  async listAssets(): Promise<LibraryAsset[]> {
    const res = await this.runTx<LibraryAsset[]>(STORE_ASSETS, 'readonly', (s) => s.getAll());
    if (res) {
      return res.sort((a, b) => b.createdAt - a.createdAt);
    }
    return Array.from(this.memAssets.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  async saveAsset(asset: LibraryAsset): Promise<void> {
    this.memAssets.set(asset.id, asset);
    await this.runTx(STORE_ASSETS, 'readwrite', (s) => s.put(asset));
  }

  async deleteAsset(id: string): Promise<void> {
    this.memAssets.delete(id);
    await this.runTx(STORE_ASSETS, 'readwrite', (s) => s.delete(id));
  }

  async exportBackupJson(): Promise<string> {
    const [projects, assets] = await Promise.all([this.listProjects(), this.listAssets()]);
    const payload: StudioBackupPayload = {
      version: 1,
      exportedAt: Date.now(),
      projects,
      assets,
    };
    return JSON.stringify(payload, null, 2);
  }

  async importBackupJson(
    json: string
  ): Promise<{ projectsImported: number; assetsImported: number }> {
    const parsed = JSON.parse(json) as Partial<StudioBackupPayload>;
    let projectsImported = 0;
    let assetsImported = 0;

    if (Array.isArray(parsed.projects)) {
      for (const proj of parsed.projects) {
        if (proj && typeof proj.id === 'string' && typeof proj.svgString === 'string') {
          await this.saveProject(proj);
          projectsImported++;
        }
      }
    }

    if (Array.isArray(parsed.assets)) {
      for (const asset of parsed.assets) {
        if (asset && typeof asset.id === 'string' && typeof asset.svg === 'string') {
          await this.saveAsset(asset);
          assetsImported++;
        }
      }
    }

    return { projectsImported, assetsImported };
  }
}

export const defaultStorageAdapter = new IndexedDBStorageAdapter();
