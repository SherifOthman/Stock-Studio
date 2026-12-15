import { StudioDocument } from '../types';

const DB_NAME = 'VectorMotionStudioDB';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_ASSETS = 'assets';
const blankKey = (id: string) => 'vm_blank_tab_v1:' + id;
const OPEN_TABS_KEY = 'vm_studio_open_tab_ids_v1';
const ACTIVE_TAB_KEY = 'vm_studio_active_tab_id_v1';

export interface GalleryBackupPayload {
  version: 1;
  app: 'VectorMotion Studio';
  exportedAt: string;
  projectCount: number;
  projects: StudioDocument[];
}

export interface GalleryImportResult {
  totalInFile: number;
  addedCount: number;
  updatedCount: number;
  skippedCount: number;
  projects: StudioDocument[];
}

export interface GalleryDiskBackupStatus {
  ok: boolean;
  savedAt?: string;
  projectCount?: number;
  localPath?: string;
  drivePath?: string | null;
  driveSynced?: boolean;
  error?: string;
}

/**
 * Lightweight native IndexedDB Project Gallery persistence layer.
 * Auto-saves every Studio document (full SVG layer tree, <defs>, artboard, title, updatedAt)
 * and keeps projects safely archived even when their editor tab is closed.
 */
class ProjectGalleryStorage {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private memCache = new Map<string, StudioDocument>();
  private pendingBackupChanges = 0;
  private autoBackupTimer: ReturnType<typeof setTimeout> | null = null;
  private hourlyBackupTimer: ReturnType<typeof setInterval> | null = null;
  private lastBackupStatus: GalleryDiskBackupStatus | null = null;

  private ensureHourlyBackupTimer(): void {
    if (this.hourlyBackupTimer || typeof window === 'undefined' || typeof fetch === 'undefined') {
      return;
    }
    this.hourlyBackupTimer = setInterval(() => {
      void this.syncBackupToDisk('hourly-auto');
    }, 60 * 60 * 1000);
    // Node-based DOM tests should exit when the only remaining work is the hourly backup.
    if (typeof this.hourlyBackupTimer === 'object') this.hourlyBackupTimer.unref?.();
  }

  private markBackupDirty(): void {
    if (typeof window === 'undefined' || typeof fetch === 'undefined') return;
    this.ensureHourlyBackupTimer();
    this.pendingBackupChanges += 1;

    if (this.pendingBackupChanges >= 3) {
      this.pendingBackupChanges = 0;
      if (this.autoBackupTimer) {
        clearTimeout(this.autoBackupTimer);
        this.autoBackupTimer = null;
      }
      void this.syncBackupToDisk('auto-3-changes');
      return;
    }

    if (this.autoBackupTimer) {
      clearTimeout(this.autoBackupTimer);
    }
    this.autoBackupTimer = setTimeout(() => {
      this.autoBackupTimer = null;
      this.pendingBackupChanges = 0;
      void this.syncBackupToDisk('auto-idle');
    }, 60_000);
    if (typeof this.autoBackupTimer === "object") this.autoBackupTimer.unref?.();
  }

  getLastBackupStatus(): GalleryDiskBackupStatus | null {
    return this.lastBackupStatus;
  }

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
        const migrationKey = 'vm_svg_legacy_exported_v1';
        const needsLegacyExportMark =
          typeof window !== 'undefined' &&
          rows.length > 0 &&
          !window.localStorage.getItem(migrationKey);
        if (needsLegacyExportMark) {
          let migratedCount = 0;
          for (let i = 0; i < rows.length; i++) {
            const doc = rows[i];
            if (!doc.exportedAt) {
              const patched: StudioDocument = { ...doc, exportedAt: doc.updatedAt || Date.now() };
              rows[i] = patched;
              this.memCache.set(patched.id, patched);
              migratedCount++;
              try {
                await this.runTx('readwrite', (s) => s.put(patched));
              } catch { /* ignore */ }
            }
          }
          try { window.localStorage.setItem(migrationKey, '1'); } catch { /* ignore */ }
          if (migratedCount > 0) this.markBackupDirty();
        }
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
      this.forgetBlankTab(normalized.id);
    } catch {
      // Keep in-memory copy when IndexedDB quota or private mode denies writes
    }
    this.markBackupDirty();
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
    this.markBackupDirty();
  }

  rememberBlankTab(doc: StudioDocument): void {
    try {
      window.sessionStorage.setItem(blankKey(doc.id), JSON.stringify(doc));
    } catch { /* Session storage may be unavailable. */ }
  }

  restoreBlankTab(id: string): StudioDocument | null {
    try {
      const doc = JSON.parse(window.sessionStorage.getItem(blankKey(id)) ?? 'null');
      return doc?.id === id && typeof doc.svgString === 'string' && typeof doc.name === 'string'
        ? doc : null;
    } catch {
      return null;
    }
  }

  private forgetBlankTab(id: string): void {
    try {
      window.sessionStorage.removeItem(blankKey(id));
    } catch { /* Storage is optional. */ }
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
      const open = new Set(tabIds);
      for (const id of this.loadOpenTabSession().tabIds ?? []) {
        if (!open.has(id)) this.forgetBlankTab(id);
      }
      window.localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(tabIds));
      window.localStorage.setItem(ACTIVE_TAB_KEY, activeTabId);
    } catch {
      // Ignore storage access errors
    }
  }

  async exportBackupPayload(): Promise<GalleryBackupPayload> {
    const projects = await this.listProjects();
    return {
      version: 1,
      app: 'VectorMotion Studio',
      exportedAt: new Date().toISOString(),
      projectCount: projects.length,
      projects,
    };
  }

  async importBackupPayload(rawJson: string): Promise<GalleryImportResult> {
    const parsed = JSON.parse(rawJson) as unknown;
    const rawList: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { projects?: unknown }).projects)
        ? ((parsed as { projects: unknown[] }).projects)
        : [];

    if (rawList.length === 0) {
      throw new Error('No projects found in backup JSON file.');
    }

    const existing = await this.listProjects();
    const existingById = new Map(existing.map((p) => [p.id, p]));

    let addedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    for (const item of rawList) {
      if (!item || typeof item !== 'object') {
        skippedCount++;
        continue;
      }
      const doc = item as Partial<StudioDocument>;
      if (
        typeof doc.id !== 'string' ||
        !doc.id.trim() ||
        typeof doc.svgString !== 'string' ||
        !doc.svgString.includes('<svg') ||
        !doc.artboard ||
        typeof doc.artboard.width !== 'number' ||
        typeof doc.artboard.height !== 'number'
      ) {
        skippedCount++;
        continue;
      }

      const normalized: StudioDocument = {
        id: doc.id.trim(),
        name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'Imported Project',
        artboard: {
          preset: doc.artboard.preset || 'custom',
          width: doc.artboard.width,
          height: doc.artboard.height,
          backgroundMode: doc.artboard.backgroundMode || 'solid',
          backgroundColor: doc.artboard.backgroundColor || '#0D1220',
          isPattern: Boolean(doc.artboard.isPattern),
        },
        svgString: doc.svgString,
        motions: doc.motions && typeof doc.motions === 'object' ? doc.motions : {},
        lockedLayers: doc.lockedLayers && typeof doc.lockedLayers === 'object' ? doc.lockedLayers : {},
        ...(doc.backdropGenerator ? { backdropGenerator: doc.backdropGenerator } : {}),
        updatedAt: typeof doc.updatedAt === 'number' && Number.isFinite(doc.updatedAt) ? doc.updatedAt : Date.now(),
      };

      const prev = existingById.get(normalized.id);
      if (!prev) {
        await this.saveProject(normalized);
        existingById.set(normalized.id, normalized);
        addedCount++;
      } else if ((normalized.updatedAt || 0) >= (prev.updatedAt || 0)) {
        await this.saveProject(normalized);
        existingById.set(normalized.id, normalized);
        updatedCount++;
      } else {
        skippedCount++;
      }
    }

    const projects = await this.listProjects();
    return {
      totalInFile: rawList.length,
      addedCount,
      updatedCount,
      skippedCount,
      projects,
    };
  }

  async syncBackupToDisk(reason = 'manual'): Promise<GalleryDiskBackupStatus> {
    if (typeof fetch === 'undefined') {
      return { ok: false, error: 'Fetch unavailable' };
    }
    try {
      const payload = await this.exportBackupPayload();
      const res = await fetch('/api/gallery-backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, reason }),
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      const result = (await res.json()) as GalleryDiskBackupStatus;
      this.lastBackupStatus = result;
      return result;
    } catch (err) {
      const fail: GalleryDiskBackupStatus = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      return fail;
    }
  }

  async fetchDiskBackupStatus(): Promise<GalleryDiskBackupStatus> {
    if (typeof fetch === 'undefined') {
      return { ok: false, error: 'Fetch unavailable' };
    }
    try {
      const res = await fetch('/api/gallery-backup/status');
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const status = (await res.json()) as GalleryDiskBackupStatus;
      if (status.ok) this.lastBackupStatus = status;
      return status;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async fetchLatestDiskBackupJson(): Promise<string> {
    const res = await fetch('/api/gallery-backup/latest');
    if (!res.ok) {
      throw new Error(`No disk backup found (HTTP ${res.status})`);
    }
    return await res.text();
  }
}

export const projectGallery = new ProjectGalleryStorage();
