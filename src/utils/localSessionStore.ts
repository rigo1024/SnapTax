import type {
  BankStatementDoc,
  BankTransaction,
  CheckAmountRule,
  Contractor1099Expense,
  PersistedPhotoMeta,
  PersistedSessionState,
  ReceiptRow,
  UploadedPhoto,
} from "../types";
import type { VendorCategoryRuleMap } from "./categorizer";
import { stripFileExtension } from "./imageProcessor";

const DB_NAME = "snaptax_local_db_v1";
const DB_VERSION = 1;
const META_STORE = "session_meta";
const PHOTOS_STORE = "photo_files";
const META_KEY = "workspace_v1";
const FALLBACK_LS_KEY = "snaptax_workspace_snapshot_v1";

interface LocalSnapshotRecord {
  version: number;
  updatedAt: number;
  photos: PersistedPhotoMeta[];
  rows: ReceiptRow[];
  vendorRules: VendorCategoryRuleMap;
  statements?: BankStatementDoc[];
  bankTransactions?: BankTransaction[];
  checkAmountRules?: CheckAmountRule[];
  contractor1099Expenses?: Contractor1099Expense[];
  deletedPhotoIds: string[];
  deletedRowIds: string[];
  deletedStatementIds?: string[];
  deletedBankTxIds?: string[];
  deletedCheckAmountRuleIds?: string[];
  deletedContractor1099Ids?: string[];
}

interface LocalPhotoBlobRecord {
  id: string;
  mimeType: string;
  base64Data: string;
  updatedAt: number;
}

function openLocalDb(): Promise<IDBDatabase | null> {
  if (typeof window === "undefined" || !("indexedDB" in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE);
        }
        if (!db.objectStoreNames.contains(PHOTOS_STORE)) {
          db.createObjectStore(PHOTOS_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function photoToPersistedMeta(p: UploadedPhoto): PersistedPhotoMeta {
  return {
    id: p.id,
    globalIndex: p.globalIndex,
    name: p.name,
    displayName: p.displayName || stripFileExtension(p.name),
    rotation: p.rotation ?? 0,
    mimeType: p.mimeType || "image/jpeg",
    width: p.width,
    height: p.height,
    byteSize: p.byteSize,
    status: p.status,
    receiptsCount: p.receiptsCount,
    errorText: p.errorText,
    sourceMeta: p.sourceMeta,
    likelySideways: p.likelySideways,
    updatedAt: p.updatedAt ?? Date.now(),
  };
}

export function base64ToBlobUrl(base64Data: string, mimeType: string): string {
  try {
    const clean = base64Data.includes(",")
      ? base64Data.split(",")[1] || base64Data
      : base64Data;
    const binary = atob(clean);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType || "image/jpeg" });
    return URL.createObjectURL(blob);
  } catch {
    return "";
  }
}

export function buildServerPhotoUrl(photoId: string, updatedAt?: number): string {
  const ver = updatedAt ? `?v=${updatedAt}` : "";
  return `/api/store/photo-file/${encodeURIComponent(photoId)}${ver}`;
}

export function hydratePhotoFromPersistedMeta(
  meta: PersistedPhotoMeta,
  base64Data?: string
): UploadedPhoto {
  const mime = meta.mimeType || "image/jpeg";
  const serverUrl = buildServerPhotoUrl(meta.id, meta.updatedAt);
  const objectUrl = base64Data
    ? base64ToBlobUrl(base64Data, mime) || serverUrl
    : serverUrl;

  const placeholderFile = new File([], meta.name || "receipt.jpg", {
    type: mime,
  });

  return {
    id: meta.id,
    globalIndex: meta.globalIndex,
    file: placeholderFile,
    name: meta.name,
    displayName: meta.displayName || stripFileExtension(meta.name),
    objectUrl,
    base64Data,
    rotation: meta.rotation ?? 0,
    mimeType: mime,
    width: meta.width,
    height: meta.height,
    byteSize: meta.byteSize,
    status: meta.status === "reading" ? "idle" : meta.status,
    receiptsCount: meta.receiptsCount ?? 0,
    errorText: meta.errorText,
    sourceMeta: meta.sourceMeta,
    likelySideways: meta.likelySideways,
    updatedAt: meta.updatedAt,
  };
}

export async function loadLocalSessionSnapshot(): Promise<{
  version: number;
  updatedAt: number;
  photos: UploadedPhoto[];
  rows: ReceiptRow[];
  vendorRules: VendorCategoryRuleMap;
  statements: BankStatementDoc[];
  bankTransactions: BankTransaction[];
  checkAmountRules: CheckAmountRule[];
  contractor1099Expenses: Contractor1099Expense[];
  deletedPhotoIds: string[];
  deletedRowIds: string[];
  deletedStatementIds: string[];
  deletedBankTxIds: string[];
  deletedCheckAmountRuleIds: string[];
  deletedContractor1099Ids: string[];
} | null> {
  try {
    const db = await openLocalDb();
    let record: LocalSnapshotRecord | null = null;
    const blobMap = new Map<string, LocalPhotoBlobRecord>();

    if (db) {
      record = await new Promise<LocalSnapshotRecord | null>((resolve) => {
        try {
          const tx = db.transaction(META_STORE, "readonly");
          const metaReq = tx.objectStore(META_STORE).get(META_KEY);
          let resolvedMeta: LocalSnapshotRecord | null = null;
          metaReq.onsuccess = () => {
            resolvedMeta = (metaReq.result as LocalSnapshotRecord) ?? null;
          };
          tx.oncomplete = () => resolve(resolvedMeta);
          tx.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }

    if (!record && typeof window !== "undefined") {
      try {
        const raw = window.localStorage.getItem(FALLBACK_LS_KEY);
        if (raw) {
          record = JSON.parse(raw) as LocalSnapshotRecord;
        }
      } catch {
        // ignore storage parse failure
      }
    }

    if (!record) return null;

    if (db && Array.isArray(record.photos) && record.photos.length > 0) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(PHOTOS_STORE, "readonly");
          const photosReq = tx.objectStore(PHOTOS_STORE).getAll();
          photosReq.onsuccess = () => {
            const list = (photosReq.result as LocalPhotoBlobRecord[]) || [];
            for (const item of list) {
              if (item?.id && item.base64Data) {
                blobMap.set(item.id, item);
              }
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    }

    const photos = (record.photos || []).map((meta) => {
      const localBlob = blobMap.get(meta.id);
      return hydratePhotoFromPersistedMeta(meta, localBlob?.base64Data);
    });

    return {
      version: record.version ?? 0,
      updatedAt: record.updatedAt ?? 0,
      photos,
      rows: Array.isArray(record.rows) ? record.rows : [],
      vendorRules: record.vendorRules || {},
      statements: Array.isArray(record.statements) ? record.statements : [],
      bankTransactions: Array.isArray(record.bankTransactions)
        ? record.bankTransactions
        : [],
      checkAmountRules: Array.isArray(record.checkAmountRules)
        ? record.checkAmountRules
        : [],
      contractor1099Expenses: Array.isArray(record.contractor1099Expenses)
        ? record.contractor1099Expenses
        : [],
      deletedPhotoIds: Array.isArray(record.deletedPhotoIds)
        ? record.deletedPhotoIds
        : [],
      deletedRowIds: Array.isArray(record.deletedRowIds)
        ? record.deletedRowIds
        : [],
      deletedStatementIds: Array.isArray(record.deletedStatementIds)
        ? record.deletedStatementIds
        : [],
      deletedBankTxIds: Array.isArray(record.deletedBankTxIds)
        ? record.deletedBankTxIds
        : [],
      deletedCheckAmountRuleIds: Array.isArray(record.deletedCheckAmountRuleIds)
        ? record.deletedCheckAmountRuleIds
        : [],
      deletedContractor1099Ids: Array.isArray(record.deletedContractor1099Ids)
        ? record.deletedContractor1099Ids
        : [],
    };
  } catch {
    return null;
  }
}

export async function saveLocalSessionSnapshot(snapshot: {
  version: number;
  photos: PersistedPhotoMeta[];
  rows: ReceiptRow[];
  vendorRules: VendorCategoryRuleMap;
  statements?: BankStatementDoc[];
  bankTransactions?: BankTransaction[];
  checkAmountRules?: CheckAmountRule[];
  contractor1099Expenses?: Contractor1099Expense[];
  deletedPhotoIds?: string[];
  deletedRowIds?: string[];
  deletedStatementIds?: string[];
  deletedBankTxIds?: string[];
  deletedCheckAmountRuleIds?: string[];
  deletedContractor1099Ids?: string[];
}): Promise<void> {
  const record: LocalSnapshotRecord = {
    version: snapshot.version,
    updatedAt: Date.now(),
    photos: snapshot.photos,
    rows: snapshot.rows,
    vendorRules: snapshot.vendorRules,
    statements: snapshot.statements || [],
    bankTransactions: snapshot.bankTransactions || [],
    checkAmountRules: snapshot.checkAmountRules || [],
    contractor1099Expenses: snapshot.contractor1099Expenses || [],
    deletedPhotoIds: snapshot.deletedPhotoIds || [],
    deletedRowIds: snapshot.deletedRowIds || [],
    deletedStatementIds: snapshot.deletedStatementIds || [],
    deletedBankTxIds: snapshot.deletedBankTxIds || [],
    deletedCheckAmountRuleIds: snapshot.deletedCheckAmountRuleIds || [],
    deletedContractor1099Ids: snapshot.deletedContractor1099Ids || [],
  };

  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(FALLBACK_LS_KEY, JSON.stringify(record));
    } catch {
      // ignore localStorage quota overflow; IndexedDB stores larger sets
    }
  }

  const db = await openLocalDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(META_STORE, "readwrite");
      tx.objectStore(META_STORE).put(record, META_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function saveLocalPhotoBlob(
  id: string,
  mimeType: string,
  base64Data: string
): Promise<void> {
  if (!id || !base64Data) return;
  const db = await openLocalDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(PHOTOS_STORE, "readwrite");
      tx.objectStore(PHOTOS_STORE).put({
        id,
        mimeType: mimeType || "image/jpeg",
        base64Data,
        updatedAt: Date.now(),
      } satisfies LocalPhotoBlobRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deleteLocalPhotoBlob(id: string): Promise<void> {
  if (!id) return;
  const db = await openLocalDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(PHOTOS_STORE, "readwrite");
      tx.objectStore(PHOTOS_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearLocalSessionStorage(): Promise<void> {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(FALLBACK_LS_KEY);
    } catch {
      // ignore
    }
  }
  const db = await openLocalDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([META_STORE, PHOTOS_STORE], "readwrite");
      tx.objectStore(META_STORE).delete(META_KEY);
      tx.objectStore(PHOTOS_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function fetchServerSessionState(
  sinceVersion?: number
): Promise<
  | ({ unchanged: true; version: number; updatedAt: number } & Partial<PersistedSessionState>)
  | (PersistedSessionState & { unchanged?: false })
  | null
> {
  try {
    const qs =
      typeof sinceVersion === "number" && Number.isFinite(sinceVersion)
        ? `?sinceVersion=${sinceVersion}`
        : "";
    const res = await fetch(`/api/store/state${qs}`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function pushServerSessionState(payload: {
  photos?: PersistedPhotoMeta[];
  rows?: ReceiptRow[];
  vendorRules?: VendorCategoryRuleMap;
  statements?: BankStatementDoc[];
  bankTransactions?: BankTransaction[];
  checkAmountRules?: CheckAmountRule[];
  contractor1099Expenses?: Contractor1099Expense[];
  removePhotoIds?: string[];
  removeRowIds?: string[];
  removeRuleKeys?: string[];
  removeStatementIds?: string[];
  removeBankTxIds?: string[];
  removeCheckAmountRuleIds?: string[];
  removeContractor1099Ids?: string[];
}): Promise<PersistedSessionState | null> {
  try {
    const res = await fetch("/api/store/state", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return (await res.json()) as PersistedSessionState;
  } catch {
    return null;
  }
}

export async function uploadPhotoPayloadToServer(
  photo: UploadedPhoto
): Promise<boolean> {
  if (!photo.base64Data) return false;
  try {
    const res = await fetch("/api/store/photos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: photo.id,
        mimeType: photo.mimeType || "image/jpeg",
        base64Data: photo.base64Data,
        width: photo.width,
        height: photo.height,
        byteSize: photo.byteSize,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function clearServerSessionState(): Promise<PersistedSessionState | null> {
  try {
    const res = await fetch("/api/store/clear", {
      method: "POST",
    });
    if (!res.ok) return null;
    return (await res.json()) as PersistedSessionState;
  } catch {
    return null;
  }
}
