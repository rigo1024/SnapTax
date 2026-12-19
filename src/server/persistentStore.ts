import crypto from "crypto";
import fs from "fs";
import path from "path";
import type {
  BankStatementDoc,
  BankTransaction,
  CheckAmountRule,
  Contractor1099Expense,
  PersistedPhotoMeta,
  PersistedSessionState,
  ReceiptRow,
} from "../types.ts";
import type { VendorCategoryRuleMap } from "../utils/categorizer.ts";

export interface StoredPhotoPayload {
  id: string;
  mimeType: string;
  base64Data: string;
  width?: number;
  height?: number;
  byteSize?: number;
  updatedAt: number;
}

export interface MergeStateInput {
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
}

const MAX_DELETED_HISTORY = 800;

export function getDataDir(): string {
  const envDir = process.env.SNAPTAX_DATA_DIR?.trim();
  return envDir ? path.resolve(envDir) : path.resolve(process.cwd(), "data");
}

function getStateFilePath(): string {
  return path.join(getDataDir(), "snaptax-state.json");
}

function getPhotosDir(): string {
  return path.join(getDataDir(), "photos");
}

function ensureStorageDirs(): void {
  const photosDir = getPhotosDir();
  if (!fs.existsSync(photosDir)) {
    fs.mkdirSync(photosDir, { recursive: true });
  }
}

export function isValidEntityId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 300) return false;
  // Reject control chars and null bytes
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;
  return true;
}

function photoStoragePath(photoId: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(photoId)
    .digest("hex")
    .slice(0, 32);
  return path.join(getPhotosDir(), `${hash}.json`);
}

function emptyState(version = 0): PersistedSessionState {
  return {
    version,
    updatedAt: Date.now(),
    photos: [],
    rows: [],
    vendorRules: {},
    statements: [],
    bankTransactions: [],
    checkAmountRules: [],
    contractor1099Expenses: [],
    deletedPhotoIds: [],
    deletedRowIds: [],
    deletedStatementIds: [],
    deletedBankTxIds: [],
    deletedCheckAmountRuleIds: [],
    deletedContractor1099Ids: [],
  };
}

function atomicWriteJson(targetPath: string, data: unknown): void {
  ensureStorageDirs();
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), "utf8");
  fs.renameSync(tmpPath, targetPath);
}

let writeQueue: Promise<unknown> = Promise.resolve();

function withStoreLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const next = writeQueue.then(() => fn());
  writeQueue = next.catch(() => {});
  return next;
}

export function readStoredState(): PersistedSessionState {
  try {
    const filePath = getStateFilePath();
    if (!fs.existsSync(filePath)) {
      return emptyState(0);
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedSessionState>;
    return {
      version: typeof parsed.version === "number" ? parsed.version : 0,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      photos: Array.isArray(parsed.photos) ? parsed.photos : [],
      rows: Array.isArray(parsed.rows) ? parsed.rows : [],
      vendorRules:
        parsed.vendorRules && typeof parsed.vendorRules === "object"
          ? (parsed.vendorRules as VendorCategoryRuleMap)
          : {},
      statements: Array.isArray(parsed.statements) ? parsed.statements : [],
      bankTransactions: Array.isArray(parsed.bankTransactions)
        ? parsed.bankTransactions
        : [],
      checkAmountRules: Array.isArray(parsed.checkAmountRules)
        ? parsed.checkAmountRules
        : [],
      contractor1099Expenses: Array.isArray(parsed.contractor1099Expenses)
        ? parsed.contractor1099Expenses
        : [],
      deletedPhotoIds: Array.isArray(parsed.deletedPhotoIds)
        ? parsed.deletedPhotoIds
        : [],
      deletedRowIds: Array.isArray(parsed.deletedRowIds)
        ? parsed.deletedRowIds
        : [],
      deletedStatementIds: Array.isArray(parsed.deletedStatementIds)
        ? parsed.deletedStatementIds
        : [],
      deletedBankTxIds: Array.isArray(parsed.deletedBankTxIds)
        ? parsed.deletedBankTxIds
        : [],
      deletedCheckAmountRuleIds: Array.isArray(parsed.deletedCheckAmountRuleIds)
        ? parsed.deletedCheckAmountRuleIds
        : [],
      deletedContractor1099Ids: Array.isArray(parsed.deletedContractor1099Ids)
        ? parsed.deletedContractor1099Ids
        : [],
    };
  } catch {
    return emptyState(0);
  }
}

export async function mergeAndSaveState(
  input: MergeStateInput
): Promise<PersistedSessionState> {
  return withStoreLock(() => {
    const existing = readStoredState();

    const deletedPhotoSet = new Set<string>(existing.deletedPhotoIds || []);
    const deletedRowSet = new Set<string>(existing.deletedRowIds || []);
    const deletedStatementSet = new Set<string>(existing.deletedStatementIds || []);
    const deletedBankTxSet = new Set<string>(existing.deletedBankTxIds || []);

    if (Array.isArray(input.removePhotoIds)) {
      for (const id of input.removePhotoIds) {
        if (isValidEntityId(id)) {
          deletedPhotoSet.add(id);
          deleteStoredPhotoFileSync(id);
        }
      }
    }

    if (Array.isArray(input.removeRowIds)) {
      for (const id of input.removeRowIds) {
        if (isValidEntityId(id)) {
          deletedRowSet.add(id);
        }
      }
    }

    if (Array.isArray(input.removeStatementIds)) {
      for (const id of input.removeStatementIds) {
        if (isValidEntityId(id)) {
          deletedStatementSet.add(id);
        }
      }
    }

    if (Array.isArray(input.removeBankTxIds)) {
      for (const id of input.removeBankTxIds) {
        if (isValidEntityId(id)) {
          deletedBankTxSet.add(id);
        }
      }
    }

    // Merge photos by ID
    const photoMap = new Map<string, PersistedPhotoMeta>();
    for (const p of existing.photos) {
      if (isValidEntityId(p?.id) && !deletedPhotoSet.has(p.id)) {
        photoMap.set(p.id, p);
      }
    }

    if (Array.isArray(input.photos)) {
      for (const incomingPhoto of input.photos) {
        if (!isValidEntityId(incomingPhoto?.id)) continue;
        if (deletedPhotoSet.has(incomingPhoto.id)) continue;
        const prev = photoMap.get(incomingPhoto.id);
        if (!prev) {
          photoMap.set(incomingPhoto.id, {
            ...incomingPhoto,
            updatedAt: incomingPhoto.updatedAt ?? Date.now(),
          });
          continue;
        }
        const prevTs = prev.updatedAt ?? 0;
        const incTs = incomingPhoto.updatedAt ?? 0;
        const statusUpgrade =
          prev.status !== "done" && incomingPhoto.status === "done";
        if (statusUpgrade || incTs >= prevTs) {
          const mergedUpdatedAt =
            statusUpgrade && incTs <= prevTs
              ? Math.max(prevTs, Date.now())
              : Math.max(prevTs, incTs || Date.now());
          photoMap.set(incomingPhoto.id, {
            ...prev,
            ...incomingPhoto,
            updatedAt: mergedUpdatedAt,
          });
        }
      }
    }

    const mergedPhotos: PersistedPhotoMeta[] = Array.from(photoMap.values())
      .sort((a, b) => (a.globalIndex ?? 999999) - (b.globalIndex ?? 999999))
      .map((p, idx) => ({
        ...p,
        globalIndex: idx + 1,
      }));

    const photoIndexById = new Map<string, number>();
    mergedPhotos.forEach((p) => photoIndexById.set(p.id, p.globalIndex));

    // Merge rows by ID
    const rowMap = new Map<string, ReceiptRow>();
    for (const r of existing.rows) {
      if (!isValidEntityId(r?.id)) continue;
      if (deletedRowSet.has(r.id)) continue;
      if (r.source_photo_id && deletedPhotoSet.has(r.source_photo_id)) continue;
      rowMap.set(r.id, r);
    }

    if (Array.isArray(input.rows)) {
      for (const incRow of input.rows) {
        if (!isValidEntityId(incRow?.id)) continue;
        if (deletedRowSet.has(incRow.id)) continue;
        if (incRow.source_photo_id && deletedPhotoSet.has(incRow.source_photo_id)) {
          continue;
        }
        const prev = rowMap.get(incRow.id);
        if (!prev) {
          rowMap.set(incRow.id, {
            ...incRow,
            updatedAt: incRow.updatedAt ?? Date.now(),
          });
          continue;
        }
        const prevTs = prev.updatedAt ?? 0;
        const incTs = incRow.updatedAt ?? 0;
        if (incTs >= prevTs) {
          // Merge audit histories chronologically by unique ID so no audit event is ever lost
          const auditById = new Map<string, NonNullable<ReceiptRow["audit_history"]>[number]>();
          for (const entry of prev.audit_history || []) {
            if (entry?.id) auditById.set(entry.id, entry);
          }
          for (const entry of incRow.audit_history || []) {
            if (entry?.id) auditById.set(entry.id, entry);
          }
          const mergedAudit = Array.from(auditById.values())
            .sort((a, b) => a.timestamp - b.timestamp)
            .slice(-50);

          rowMap.set(incRow.id, {
            ...prev,
            ...incRow,
            // Explicitly respect incoming boolean/null overrides (never coerce false to prev true)
            verified: incRow.verified !== undefined ? incRow.verified : prev.verified,
            checked: incRow.checked !== undefined ? incRow.checked : prev.checked,
            manual_review_override:
              incRow.manual_review_override !== undefined
                ? incRow.manual_review_override
                : prev.manual_review_override,
            manual_review_reason:
              incRow.manual_review_reason !== undefined
                ? incRow.manual_review_reason
                : prev.manual_review_reason,
            excluded: incRow.excluded !== undefined ? incRow.excluded : prev.excluded,
            duplicate_resolution:
              incRow.duplicate_resolution !== undefined
                ? incRow.duplicate_resolution
                : prev.duplicate_resolution,
            not_duplicate_of_ids:
              incRow.not_duplicate_of_ids !== undefined
                ? incRow.not_duplicate_of_ids
                : prev.not_duplicate_of_ids,
            audit_history: mergedAudit.length > 0 ? mergedAudit : undefined,
            updatedAt: Math.max(prevTs, incTs),
          });
        }
      }
    }

    const mergedRows: ReceiptRow[] = Array.from(rowMap.values())
      .map((r) => ({
        ...r,
        photo_index:
          (r.source_photo_id ? photoIndexById.get(r.source_photo_id) : undefined) ??
          r.photo_index,
      }))
      .sort((a, b) => {
        if (a.photo_index !== b.photo_index) {
          return a.photo_index - b.photo_index;
        }
        const idxA = a.receipt_index_in_photo ?? 0;
        const idxB = b.receipt_index_in_photo ?? 0;
        if (idxA !== idxB) return idxA - idxB;
        return a.row - b.row;
      })
      .map((r, idx) => ({
        ...r,
        row: idx + 1,
      }));

    // Merge vendor rules (newest updatedAt wins)
    const mergedVendorRules: VendorCategoryRuleMap = {
      ...(existing.vendorRules || {}),
    };
    if (input.vendorRules && typeof input.vendorRules === "object") {
      for (const [key, entry] of Object.entries(input.vendorRules)) {
        if (!key || !entry || typeof entry !== "object") continue;
        const prevRule = mergedVendorRules[key];
        if (!prevRule || (entry.updatedAt ?? 0) >= (prevRule.updatedAt ?? 0)) {
          mergedVendorRules[key] = entry;
        }
      }
    }
    if (Array.isArray(input.removeRuleKeys)) {
      for (const key of input.removeRuleKeys) {
        delete mergedVendorRules[key];
      }
    }

    // Merge bank statements by ID (allow re-uploading a previously deleted statement to resurrect it if explicitly sent in input.statements)
    const incomingStatementIds = new Set(
      (input.statements || []).map((s) => s?.id).filter(isValidEntityId)
    );
    for (const id of incomingStatementIds) {
      if (!input.removeStatementIds?.includes(id)) {
        deletedStatementSet.delete(id);
      }
    }
    const stmtMap = new Map<string, BankStatementDoc>();
    for (const s of existing.statements || []) {
      if (isValidEntityId(s?.id) && !deletedStatementSet.has(s.id)) {
        stmtMap.set(s.id, s);
      }
    }
    if (Array.isArray(input.statements)) {
      for (const incStmt of input.statements) {
        if (!isValidEntityId(incStmt?.id) || deletedStatementSet.has(incStmt.id)) continue;
        const prev = stmtMap.get(incStmt.id);
        if (!prev || (incStmt.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          stmtMap.set(incStmt.id, {
            ...prev,
            ...incStmt,
            updatedAt: Math.max(prev?.updatedAt ?? 0, incStmt.updatedAt ?? Date.now()),
          });
        }
      }
    }
    const mergedStatements = Array.from(stmtMap.values()).sort((a, b) =>
      (b.statementStart || "").localeCompare(a.statementStart || "")
    );

    // Merge bank transactions by ID (respect explicit boolean overrides)
    const btxMap = new Map<string, BankTransaction>();
    for (const tx of existing.bankTransactions || []) {
      if (!isValidEntityId(tx?.id)) continue;
      if (deletedBankTxSet.has(tx.id)) continue;
      if (deletedStatementSet.has(tx.statementId)) continue;
      btxMap.set(tx.id, tx);
    }
    if (Array.isArray(input.bankTransactions)) {
      for (const incTx of input.bankTransactions) {
        if (!isValidEntityId(incTx?.id)) continue;
        if (deletedBankTxSet.has(incTx.id)) continue;
        if (deletedStatementSet.has(incTx.statementId)) continue;
        const prev = btxMap.get(incTx.id);
        if (!prev) {
          btxMap.set(incTx.id, {
            ...incTx,
            updatedAt: incTx.updatedAt ?? Date.now(),
          });
          continue;
        }
        const prevTs = prev.updatedAt ?? 0;
        const incTs = incTx.updatedAt ?? 0;
        if (incTs >= prevTs) {
          btxMap.set(incTx.id, {
            ...prev,
            ...incTx,
            includedInScheduleC:
              incTx.includedInScheduleC !== undefined
                ? incTx.includedInScheduleC
                : prev.includedInScheduleC,
            verified:
              incTx.verified !== undefined ? incTx.verified : prev.verified,
            needsReview:
              incTx.needsReview !== undefined ? incTx.needsReview : prev.needsReview,
            updatedAt: Math.max(prevTs, incTs),
          });
        }
      }
    }
    const mergedBankTransactions = Array.from(btxMap.values()).sort((a, b) => {
      const da = a.date || "9999-99-99";
      const db = b.date || "9999-99-99";
      if (da !== db) return da.localeCompare(db);
      return a.pageNumber - b.pageNumber;
    });

    const deletedCheckRuleSet = new Set<string>(existing.deletedCheckAmountRuleIds || []);
    if (Array.isArray(input.removeCheckAmountRuleIds)) {
      for (const id of input.removeCheckAmountRuleIds) {
        if (isValidEntityId(id)) deletedCheckRuleSet.add(id);
      }
    }
    for (const rule of input.checkAmountRules || []) {
      if (isValidEntityId(rule?.id) && !input.removeCheckAmountRuleIds?.includes(rule.id)) {
        deletedCheckRuleSet.delete(rule.id);
      }
    }
    const checkRuleMap = new Map<string, CheckAmountRule>();
    for (const r of existing.checkAmountRules || []) {
      if (isValidEntityId(r?.id) && !deletedCheckRuleSet.has(r.id)) {
        checkRuleMap.set(r.id, r);
      }
    }
    if (Array.isArray(input.checkAmountRules)) {
      for (const incRule of input.checkAmountRules) {
        if (!isValidEntityId(incRule?.id) || deletedCheckRuleSet.has(incRule.id)) continue;
        const prev = checkRuleMap.get(incRule.id);
        if (!prev || (incRule.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          checkRuleMap.set(incRule.id, {
            ...prev,
            ...incRule,
            updatedAt: Math.max(prev?.updatedAt ?? 0, incRule.updatedAt ?? Date.now()),
          });
        }
      }
    }
    const mergedCheckAmountRules = Array.from(checkRuleMap.values()).sort(
      (a, b) => a.amountCents - b.amountCents
    );

    const deletedContractorSet = new Set<string>(existing.deletedContractor1099Ids || []);
    if (Array.isArray(input.removeContractor1099Ids)) {
      for (const id of input.removeContractor1099Ids) {
        if (isValidEntityId(id)) deletedContractorSet.add(id);
      }
    }
    for (const c of input.contractor1099Expenses || []) {
      if (isValidEntityId(c?.id) && !input.removeContractor1099Ids?.includes(c.id)) {
        deletedContractorSet.delete(c.id);
      }
    }
    const contractorMap = new Map<string, Contractor1099Expense>();
    for (const c of existing.contractor1099Expenses || []) {
      if (isValidEntityId(c?.id) && !deletedContractorSet.has(c.id)) {
        contractorMap.set(c.id, c);
      }
    }
    if (Array.isArray(input.contractor1099Expenses)) {
      for (const incC of input.contractor1099Expenses) {
        if (!isValidEntityId(incC?.id) || deletedContractorSet.has(incC.id)) continue;
        const prev = contractorMap.get(incC.id);
        if (!prev || (incC.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          contractorMap.set(incC.id, {
            ...prev,
            ...incC,
            updatedAt: Math.max(prev?.updatedAt ?? 0, incC.updatedAt ?? Date.now()),
          });
        }
      }
    }
    const mergedContractors = Array.from(contractorMap.values()).sort(
      (a, b) => b.year.localeCompare(a.year) || a.contractorName.localeCompare(b.contractorName)
    );

    const nextState: PersistedSessionState = {
      version: existing.version + 1,
      updatedAt: Date.now(),
      photos: mergedPhotos,
      rows: mergedRows,
      vendorRules: mergedVendorRules,
      statements: mergedStatements,
      bankTransactions: mergedBankTransactions,
      checkAmountRules: mergedCheckAmountRules,
      contractor1099Expenses: mergedContractors,
      deletedPhotoIds: Array.from(deletedPhotoSet).slice(-MAX_DELETED_HISTORY),
      deletedRowIds: Array.from(deletedRowSet).slice(-MAX_DELETED_HISTORY),
      deletedStatementIds: Array.from(deletedStatementSet).slice(-MAX_DELETED_HISTORY),
      deletedBankTxIds: Array.from(deletedBankTxSet).slice(-MAX_DELETED_HISTORY),
      deletedCheckAmountRuleIds: Array.from(deletedCheckRuleSet).slice(-MAX_DELETED_HISTORY),
      deletedContractor1099Ids: Array.from(deletedContractorSet).slice(-MAX_DELETED_HISTORY),
    };

    atomicWriteJson(getStateFilePath(), nextState);
    return nextState;
  });
}

export async function saveStoredPhotoFile(params: {
  id: string;
  mimeType: string;
  base64Data: string;
  width?: number;
  height?: number;
  byteSize?: number;
}): Promise<boolean> {
  if (!isValidEntityId(params.id)) return false;
  const cleanBase64 = (params.base64Data || "").trim();
  if (!cleanBase64) return false;

  const target = photoStoragePath(params.id);
  const payload: StoredPhotoPayload = {
    id: params.id,
    mimeType: params.mimeType || "image/jpeg",
    base64Data: cleanBase64,
    width: params.width,
    height: params.height,
    byteSize: params.byteSize,
    updatedAt: Date.now(),
  };

  atomicWriteJson(target, payload);
  return true;
}

export function readStoredPhotoFile(photoId: string): {
  mimeType: string;
  buffer: Buffer;
} | null {
  if (!isValidEntityId(photoId)) return null;
  try {
    const filePath = photoStoragePath(photoId);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredPhotoPayload>;
    if (!parsed.base64Data) return null;
    return {
      mimeType: parsed.mimeType || "image/jpeg",
      buffer: Buffer.from(parsed.base64Data, "base64"),
    };
  } catch {
    return null;
  }
}

export function hasStoredPhotoFile(photoId: string): boolean {
  if (!isValidEntityId(photoId)) return false;
  return fs.existsSync(photoStoragePath(photoId));
}

function deleteStoredPhotoFileSync(photoId: string): void {
  try {
    const target = photoStoragePath(photoId);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  } catch {
    // ignore unlink failure
  }
}

export async function clearAllStoredState(): Promise<PersistedSessionState> {
  return withStoreLock(() => {
    const existing = readStoredState();
    const cleared: PersistedSessionState = {
      version: existing.version + 1,
      updatedAt: Date.now(),
      photos: [],
      rows: [],
      vendorRules: existing.vendorRules || {},
      statements: [],
      bankTransactions: [],
      checkAmountRules: existing.checkAmountRules || [],
      contractor1099Expenses: existing.contractor1099Expenses || [],
      deletedPhotoIds: existing.photos.map((p) => p.id).slice(-MAX_DELETED_HISTORY),
      deletedRowIds: existing.rows.map((r) => r.id).slice(-MAX_DELETED_HISTORY),
      deletedStatementIds: (existing.statements || [])
        .map((s) => s.id)
        .slice(-MAX_DELETED_HISTORY),
      deletedBankTxIds: (existing.bankTransactions || [])
        .map((t) => t.id)
        .slice(-MAX_DELETED_HISTORY),
      deletedCheckAmountRuleIds: existing.deletedCheckAmountRuleIds || [],
      deletedContractor1099Ids: existing.deletedContractor1099Ids || [],
    };
    atomicWriteJson(getStateFilePath(), cleared);

    try {
      const photosDir = getPhotosDir();
      if (fs.existsSync(photosDir)) {
        for (const fname of fs.readdirSync(photosDir)) {
          if (fname.endsWith(".json")) {
            fs.unlinkSync(path.join(photosDir, fname));
          }
        }
      }
    } catch {
      // ignore cleanup error
    }

    return cleared;
  });
}
