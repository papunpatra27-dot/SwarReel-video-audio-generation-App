import {
  ExportedVideoRecord,
  SavedVoiceProfile,
  VideoProject,
} from '../types';

const VOICE_PROFILES_KEY = 'swarreel_voice_profiles_v1';
const ACTIVE_VOICE_ID_KEY = 'swarreel_active_voice_id_v1';
const CURRENT_PROJECT_KEY = 'swarreel_current_project_v1';

export function loadVoiceProfiles(): SavedVoiceProfile[] {
  try {
    const raw = localStorage.getItem(VOICE_PROFILES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveVoiceProfiles(profiles: SavedVoiceProfile[]): void {
  try {
    localStorage.setItem(VOICE_PROFILES_KEY, JSON.stringify(profiles));
  } catch {
    // ignore quota errors
  }
}

export function loadActiveVoiceProfileId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_VOICE_ID_KEY);
  } catch {
    return null;
  }
}

export function saveActiveVoiceProfileId(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_VOICE_ID_KEY, id);
    else localStorage.removeItem(ACTIVE_VOICE_ID_KEY);
  } catch {
    // ignore
  }
}

export function loadSavedProject(): VideoProject | null {
  try {
    const raw = localStorage.getItem(CURRENT_PROJECT_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as VideoProject;
  } catch {
    return null;
  }
}

export function saveCurrentProject(project: VideoProject): void {
  try {
    // Strip large inline media data URLs before persisting lightweight project structure
    const compact: VideoProject = {
      ...project,
      scenes: project.scenes.map((s) => ({
        ...s,
        mediaDataUrl:
          s.mediaDataUrl && s.mediaDataUrl.length < 150_000
            ? s.mediaDataUrl
            : undefined,
      })),
    };
    localStorage.setItem(CURRENT_PROJECT_KEY, JSON.stringify(compact));
  } catch {
    // ignore quota errors
  }
}

// IndexedDB storage for full rendered video files (works offline on Web & Android)
const DB_NAME = 'swarreel_exports_db';
const STORE_NAME = 'videos';

function openExportsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveExportedVideo(
  record: ExportedVideoRecord
): Promise<void> {
  const db = await openExportsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listExportedVideos(): Promise<ExportedVideoRecord[]> {
  try {
    const db = await openExportsDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const list = (req.result as ExportedVideoRecord[]) || [];
        list.sort((a, b) => b.createdAt - a.createdAt);
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function deleteExportedVideo(id: string): Promise<void> {
  const db = await openExportsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
