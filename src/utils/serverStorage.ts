import type {
  RawReceiptFromModel,
  ReceiptRow,
  UploadedPhoto,
  WorkspaceSourceMeta,
} from "../types";
import { authorizedFetch, getAuthUsername, setAuthSession } from "./authSession";
import type { FreeGeminiModel, TokenMeterState } from "./tokenMeter";

export interface PersistedPhotoMeta {
  id: string;
  globalIndex: number;
  name: string;
  displayName: string;
  mimeType: string;
  width?: number;
  height?: number;
  byteSize?: number;
  status: "idle" | "reading" | "done" | "error";
  receiptsCount: number;
  errorText?: string;
  sourceMeta?: WorkspaceSourceMeta;
  storedFileName?: string;
}

export interface PersistedAppStateResponse {
  version: number;
  updatedAt: string;
  photos: PersistedPhotoMeta[];
  rows: ReceiptRow[];
  receiptsByPhotoId: Record<string, RawReceiptFromModel[]>;
  settings: {
    allowAiFallback: boolean;
    preferredModel: FreeGeminiModel;
  };
  tokenMeter: TokenMeterState | null;
}

export interface AuthStatusResponse {
  configured: boolean;
  envManaged: boolean;
  defaultUsername: string;
  authenticated: boolean;
  username: string | null;
  expiresAt: number | null;
}

export async function fetchAuthStatus(): Promise<AuthStatusResponse> {
  const res = await fetch("/api/auth/status", {
    credentials: "include",
    headers: { "X-Requested-With": "SnapTax" },
  });
  if (!res.ok) {
    throw new Error("Could not check server authentication status.");
  }
  return (await res.json()) as AuthStatusResponse;
}

export async function setupAdminAccount(
  username: string,
  password: string
): Promise<{ token: string; username: string }> {
  const res = await fetch("/api/auth/setup", {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "SnapTax",
    },
    body: JSON.stringify({ username, password }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    token?: string;
    username?: string;
    error?: string;
  };
  if (!res.ok || !data.token || !data.username) {
    throw new Error(data.error || "Failed to create admin account.");
  }
  return { token: data.token, username: data.username };
}

export async function loginAdminAccount(
  username: string,
  password: string
): Promise<{ token: string; username: string }> {
  const res = await fetch("/api/auth/login", {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "SnapTax",
    },
    body: JSON.stringify({ username, password }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    token?: string;
    username?: string;
    error?: string;
  };
  if (!res.ok || !data.token || !data.username) {
    throw new Error(data.error || "Invalid username or password.");
  }
  return { token: data.token, username: data.username };
}

export async function pingServerSession(): Promise<boolean> {
  try {
    const res = await authorizedFetch("/api/auth/ping", { method: "POST" });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => ({}))) as {
      token?: string;
    };
    if (data.token) {
      setAuthSession(data.token, getAuthUsername(), true);
    }
    return true;
  } catch {
    return false;
  }
}

export async function logoutServerSession(): Promise<void> {
  try {
    await authorizedFetch("/api/auth/logout", { method: "POST" });
  } catch {
    // ignore logout network errors
  }
}

export async function uploadPhotoToServerStorage(
  photo: UploadedPhoto
): Promise<void> {
  if (!photo.base64Data) return;
  const res = await authorizedFetch("/api/storage/photos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: photo.id,
      globalIndex: photo.globalIndex,
      name: photo.name,
      displayName: photo.displayName,
      mimeType: photo.mimeType || photo.file.type || "image/jpeg",
      width: photo.width,
      height: photo.height,
      byteSize: photo.byteSize,
      status: photo.status,
      receiptsCount: photo.receiptsCount,
      errorText: photo.errorText,
      sourceMeta: photo.sourceMeta,
      base64Data: photo.base64Data,
    }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || "Failed to save receipt file to app storage.");
  }
}

export async function saveStateToServerStorage(payload: {
  photos: UploadedPhoto[];
  rows: ReceiptRow[];
  receiptsByPhotoId: Map<string, RawReceiptFromModel[]>;
  settings: {
    allowAiFallback: boolean;
    preferredModel: FreeGeminiModel;
  };
  tokenMeter: TokenMeterState;
}): Promise<void> {
  const receiptsRecord: Record<string, RawReceiptFromModel[]> = {};
  payload.receiptsByPhotoId.forEach((list, key) => {
    receiptsRecord[key] = list;
  });

  const cleanPhotos: PersistedPhotoMeta[] = payload.photos.map((p) => ({
    id: p.id,
    globalIndex: p.globalIndex,
    name: p.name,
    displayName: p.displayName,
    mimeType: p.mimeType || p.file.type || "image/jpeg",
    width: p.width,
    height: p.height,
    byteSize: p.byteSize,
    status: p.status,
    receiptsCount: p.receiptsCount,
    errorText: p.errorText,
    sourceMeta: p.sourceMeta,
  }));

  const res = await authorizedFetch("/api/storage/state", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      photos: cleanPhotos,
      rows: payload.rows,
      receiptsByPhotoId: receiptsRecord,
      settings: payload.settings,
      tokenMeter: payload.tokenMeter,
    }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || "Failed to save receipts to app storage.");
  }
}

export async function clearServerStorage(): Promise<void> {
  const res = await authorizedFetch("/api/storage/state", {
    method: "DELETE",
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || "Failed to clear app storage.");
  }
}

export async function loadHydratedStateFromServer(): Promise<{
  photos: UploadedPhoto[];
  rows: ReceiptRow[];
  receiptsByPhotoId: Map<string, RawReceiptFromModel[]>;
  settings: {
    allowAiFallback: boolean;
    preferredModel: FreeGeminiModel;
  };
  tokenMeter: TokenMeterState | null;
}> {
  const res = await authorizedFetch("/api/storage/state");
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || "Failed to load saved receipts from app storage.");
  }
  const data = (await res.json()) as PersistedAppStateResponse;

  const receiptsByPhotoId = new Map<string, RawReceiptFromModel[]>();
  if (data.receiptsByPhotoId && typeof data.receiptsByPhotoId === "object") {
    for (const [k, v] of Object.entries(data.receiptsByPhotoId)) {
      if (Array.isArray(v)) {
        receiptsByPhotoId.set(k, v);
      }
    }
  }

  const photoMetas = Array.isArray(data.photos) ? data.photos : [];
  const hydratedPhotos: UploadedPhoto[] = new Array(photoMetas.length);
  let nextIdx = 0;
  const concurrency = Math.min(4, Math.max(1, photoMetas.length));

  const worker = async () => {
    while (nextIdx < photoMetas.length) {
      const idx = nextIdx++;
      const meta = photoMetas[idx];
      const fileUrl = meta.storedFileName
        ? `/api/storage/files/${encodeURIComponent(meta.id)}`
        : "";
      let objectUrl = fileUrl;
      let file = new File([], meta.name, {
        type: meta.mimeType || "image/jpeg",
      });

      // Only eagerly download raw binary blob if the photo is not done yet (e.g., pending retry)
      if (meta.storedFileName && meta.status !== "done") {
        try {
          const fileRes = await authorizedFetch(fileUrl);
          if (fileRes.ok) {
            const blob = await fileRes.blob();
            const mime = meta.mimeType || blob.type || "image/jpeg";
            file = new File([blob], meta.name, { type: mime });
            objectUrl = URL.createObjectURL(file);
          }
        } catch {
          // keep fileUrl fallback
        }
      }

      hydratedPhotos[idx] = {
        id: meta.id,
        globalIndex: meta.globalIndex,
        file,
        name: meta.name,
        displayName: meta.displayName,
        objectUrl,
        mimeType: meta.mimeType,
        width: meta.width,
        height: meta.height,
        byteSize: meta.byteSize,
        status: meta.status,
        receiptsCount: meta.receiptsCount,
        errorText: meta.errorText,
        sourceMeta: meta.sourceMeta,
      };
    }
  };

  if (photoMetas.length > 0) {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  return {
    photos: hydratedPhotos,
    rows: Array.isArray(data.rows) ? data.rows : [],
    receiptsByPhotoId,
    settings: {
      allowAiFallback:
        typeof data.settings?.allowAiFallback === "boolean"
          ? data.settings.allowAiFallback
          : true,
      preferredModel:
        data.settings?.preferredModel === "gemini-4-hydrogen"
          ? "gemini-4-hydrogen"
          : "gemini-3.1-flash-lite",
    },
    tokenMeter: data.tokenMeter ?? null,
  };
}
