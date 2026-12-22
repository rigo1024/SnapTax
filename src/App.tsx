import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LandingView, type ReadingPhase } from "./components/LandingView";
import { usePrefersReducedMotion } from "./components/MotionPrimitives";
import { ResultsView } from "./components/ResultsView";
import { WorkspaceSyncModal } from "./components/WorkspaceSyncModal";
import type {
  AuditHistoryEntry,
  BankStatementDoc,
  BankTransaction,
  CheckAmountRule,
  Contractor1099Expense,
  FailedBatchInfo,
  PersistedSessionState,
  RawReceiptFromModel,
  ReceiptCategory,
  ReceiptRow,
  UploadedPhoto,
  WorkspaceSourceMeta,
} from "./types";
import {
  applyCheckAmountRules,
  isCheckBankTx,
  isGenericCheckMerchantLabel,
  matchBankTransactionsToReceipts,
  matchesBankMerchant,
  repairMiscategorizedBankTransactions,
} from "./utils/bankStatementUtils";
import {
  deleteFirestoreDoc,
  deleteStatementsCascadeInFirestore,
  loadBankDataFromFirestore,
  syncBankDataToFirestore,
  testFirestoreConnection,
} from "./utils/firestoreBankStore";
import type { DbSyncStatus } from "./components/BankStatementsView";
import {
  buildServerPhotoUrl,
  clearLocalSessionStorage,
  clearServerSessionState,
  deleteLocalPhotoBlob,
  fetchServerSessionState,
  hydratePhotoFromPersistedMeta,
  loadLocalSessionSnapshot,
  photoToPersistedMeta,
  pushServerSessionState,
  saveLocalPhotoBlob,
  saveLocalSessionSnapshot,
  uploadPhotoPayloadToServer,
} from "./utils/localSessionStore";
import {
  appendAuditEntry,
  applyCodeVerifiedDuplicates,
  computeShoeboxEngine,
  isBoxValid,
} from "./utils/engine";
import type { DuplicateReviewAction } from "./components/DuplicateReviewModal";
import {
  findLearnedVendorRule,
  inferScheduleCLine,
  isValidScheduleCLine,
  loadVendorCategoryRules,
  normalizeVendorKey,
  persistVendorCategoryRules,
  removeVendorCategoryRule,
  resolveReceiptCategory,
  resolveScheduleCLine,
  syncCategoryFromScheduleCLine,
  upsertVendorCategoryRule,
  type VendorCategoryRuleEntry,
  type VendorCategoryRuleMap,
} from "./utils/categorizer";
import {
  bakePhotoRotationUpright,
  buildPhotoBatches,
  cropAndRotatePhoto,
  isSupportedImageFile,
  processPhotoInBrowser,
  processPhotosConcurrently,
  remapBoxAfterCrop,
  rotateBox2dCW,
  stripFileExtension,
} from "./utils/imageProcessor";
import {
  type FreeGeminiModel,
  type TokenMeterState,
  type TokenUsageDelta,
  getPreferredGeminiModel,
  getTokenMeterState,
  recordTokenUsage,
  resetTokenMeter,
  savePreferredGeminiModel,
} from "./utils/tokenMeter";
import {
  type IngestedWorkspaceFile,
  getSavedWorkspaceSession,
  initAuth,
  signInSimpleGoogle,
  subscribeFirebaseUser,
} from "./utils/workspaceLiveSync";

const MAX_PARALLEL_BATCHES = 3;

function receiptRowToRaw(r: ReceiptRow): RawReceiptFromModel {
  return {
    photo_index: r.photo_index,
    box_2d: r.box_2d,
    merchant: r.merchant,
    date: r.date,
    time: r.time,
    item_count: r.item_count,
    printed_total: r.printed_total,
    handwritten_tip: r.handwritten_tip,
    final_total: r.final_total,
    currency: r.currency,
    tax: r.tax,
    tax_label: r.tax_label,
    tax_id_or_vat: r.tax_id_or_vat,
    is_tax_invoice: r.is_tax_invoice,
    category: r.category,
    schedule_c_line: r.schedule_c_line ?? null,
    card_last4: r.card_last4,
    confidence: r.confidence,
    flags: r.flags,
    parse_method: r.parse_method,
  };
}

function rebuildReceiptsByPhotoIdMap(
  loadedRows: ReceiptRow[],
  targetMap: Map<string, RawReceiptFromModel[]>
): void {
  targetMap.clear();
  for (const r of loadedRows) {
    if (!r.source_photo_id) continue;
    const list = targetMap.get(r.source_photo_id) || [];
    list.push(receiptRowToRaw(r));
    targetMap.set(r.source_photo_id, list);
  }
}

function mergeVendorRuleMaps(
  base: VendorCategoryRuleMap,
  incoming: VendorCategoryRuleMap
): VendorCategoryRuleMap {
  const merged: VendorCategoryRuleMap = { ...base };
  for (const [k, entry] of Object.entries(incoming)) {
    if (!k || !entry) continue;
    const prev = merged[k];
    if (!prev || (entry.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      merged[k] = entry;
    }
  }
  return merged;
}

function nextRowTimestamp(prev?: { updatedAt?: number }): number {
  return Math.max((prev?.updatedAt ?? 0) + 1, Date.now());
}

function computeSyncStateDigest(
  photos: UploadedPhoto[],
  rows: ReceiptRow[],
  vendorRules: VendorCategoryRuleMap,
  statements: BankStatementDoc[] = [],
  bankTransactions: BankTransaction[] = [],
  checkAmountRules: CheckAmountRule[] = [],
  contractor1099Expenses: Contractor1099Expense[] = []
): string {
  const photoSig = photos
    .map(
      (p) =>
        `${p.id}|${p.globalIndex}|${p.rotation ?? 0}|${p.width ?? 0}|${p.height ?? 0}|${p.byteSize ?? 0}|${p.status}|${p.receiptsCount}|${p.updatedAt ?? 0}`
    )
    .join(";");
  const rowSig = rows
    .map(
      (r) =>
        `${r.id}|${r.row}|${r.photo_index}|${r.updatedAt ?? 0}|${r.excluded ?? false}|${r.checked ?? false}|${r.verified ?? ""}|${r.manual_review_override ?? false}|${r.manual_review_reason ?? ""}|${r.duplicate_resolution ?? ""}|${(r.not_duplicate_of_ids || []).join(",")}|${r.receipt_number ?? ""}|${r.printed_total ?? ""}|${r.final_total ?? ""}|${r.handwritten_tip ?? ""}|${r.merchant ?? ""}|${r.date ?? ""}|${r.category}|${r.schedule_c_line ?? ""}|${r.audit_history?.length ?? 0}`
    )
    .join(";");
  const ruleSig = Object.keys(vendorRules)
    .sort()
    .map((k) => {
      const v = vendorRules[k];
      return `${k}|${v?.category ?? ""}|${v?.scheduleCLine ?? ""}|${v?.updatedAt ?? 0}`;
    })
    .join(";");
  const stmtSig = statements
    .map((s) => `${s.id}|${s.txCount}|${s.updatedAt ?? 0}`)
    .join(";");
  const btxSig = bankTransactions
    .map(
      (t) =>
        `${t.id}|${t.direction}|${t.kind}|${t.merchant}|${t.category}|${t.scheduleCLine}|${t.includedInScheduleC}|${t.verified}|${t.needsReview}|${t.note}|${t.matchedReceiptRowId ?? ""}|${t.updatedAt ?? 0}`
    )
    .join(";");
  const chkRuleSig = checkAmountRules
    .map((r) => `${r.id}|${r.amountCents}|${r.label}|${r.scheduleCLine}|${r.updatedAt ?? 0}`)
    .join(";");
  const c1099Sig = contractor1099Expenses
    .map((c) => `${c.id}|${c.year}|${c.amount}|${c.scheduleCLine}|${c.includedInScheduleC}|${c.updatedAt ?? 0}`)
    .join(";");
  return `${photoSig}#${rowSig}#${ruleSig}#${stmtSig}#${btxSig}#${chkRuleSig}#${c1099Sig}`;
}

export interface LearnedVendorNotice {
  vendorKey: string;
  vendorName: string;
  category: ReceiptCategory;
  scheduleCLine?: number;
  updatedCount: number;
  previousCategoriesByRowId: Record<string, ReceiptCategory>;
  previousSectionsByRowId: Record<string, number | null | undefined>;
  previousRuleEntry?: VendorCategoryRuleEntry;
}

function sanitizeRawReceipt(
  raw: RawReceiptFromModel,
  rowNumber: number,
  fallbackPhotoIndex: number,
  sourceMeta?: WorkspaceSourceMeta,
  sourcePhotoId?: string,
  receiptIndexInPhoto?: number,
  customVendorRules?: VendorCategoryRuleMap
): ReceiptRow {
  const merchantName = typeof raw.merchant === "string" ? raw.merchant : null;
  const category: ReceiptCategory = resolveReceiptCategory(
    typeof raw.category === "string" ? raw.category : null,
    merchantName,
    "",
    customVendorRules
  );
  const scheduleCLine = resolveScheduleCLine(
    raw.schedule_c_line,
    merchantName,
    category,
    "",
    customVendorRules
  );

  const box: [number, number, number, number] =
    Array.isArray(raw.box_2d) && raw.box_2d.length === 4
      ? [
          Number.isFinite(Number(raw.box_2d[0])) ? Number(raw.box_2d[0]) : 0,
          Number.isFinite(Number(raw.box_2d[1])) ? Number(raw.box_2d[1]) : 0,
          Number.isFinite(Number(raw.box_2d[2])) ? Number(raw.box_2d[2]) : 1000,
          Number.isFinite(Number(raw.box_2d[3])) ? Number(raw.box_2d[3]) : 1000,
        ]
      : [100, 100, 900, 900];

  return {
    id: `receipt-${sourcePhotoId || fallbackPhotoIndex}-${receiptIndexInPhoto ?? 0}-${rowNumber}`,
    row: rowNumber,
    photo_index:
      typeof raw.photo_index === "number" && raw.photo_index >= 1
        ? raw.photo_index
        : fallbackPhotoIndex,
    box_2d: box,
    merchant: raw.merchant ?? null,
    date: raw.date ?? null,
    time: raw.time ?? null,
    item_count:
      typeof raw.item_count === "number" && !Number.isNaN(raw.item_count)
        ? Math.round(raw.item_count)
        : null,
    printed_total:
      typeof raw.printed_total === "number" && !Number.isNaN(raw.printed_total)
        ? raw.printed_total
        : null,
    handwritten_tip:
      typeof raw.handwritten_tip === "number" &&
      !Number.isNaN(raw.handwritten_tip)
        ? raw.handwritten_tip
        : null,
    final_total:
      typeof raw.final_total === "number" && !Number.isNaN(raw.final_total)
        ? raw.final_total
        : null,
    currency: "USD",
    tax:
      typeof raw.tax === "number" && !Number.isNaN(raw.tax) ? raw.tax : null,
    tax_label: raw.tax_label ?? null,
    tax_id_or_vat: raw.tax_id_or_vat ?? null,
    is_tax_invoice:
      typeof raw.is_tax_invoice === "boolean" ? raw.is_tax_invoice : null,
    category,
    schedule_c_line: scheduleCLine,
    card_last4: raw.card_last4 ?? null,
    confidence: {
      merchant: raw.confidence?.merchant ?? 0.9,
      date: raw.confidence?.date ?? 0.9,
      printed_total: raw.confidence?.printed_total ?? 0.9,
      handwritten_tip: raw.confidence?.handwritten_tip ?? 0.9,
      currency: 1,
      tax: raw.confidence?.tax ?? 0.9,
    },
    flags: Array.isArray(raw.flags)
      ? raw.flags.filter((f) => f && f.type !== "foreign_currency")
      : [],
    duplicate_of: null,
    duplicate_of_id: null,
    duplicate_reason: null,
    duplicate_confidence: null,
    duplicate_classification: null,
    duplicate_explanation: null,
    duplicate_resolution: null,
    not_duplicate_of_ids: [],
    excluded: false,
    checked: false,
    verified: null,
    manual_review_override: false,
    manual_review_reason: null,
    receipt_number: null,
    audit_history: [],
    source_meta: sourceMeta,
    cost_center: sourceMeta?.costCenter || "Unassigned",
    source_photo_id: sourcePhotoId,
    receipt_index_in_photo: receiptIndexInPhoto,
    parse_method: raw.parse_method,
    updatedAt: Date.now(),
  };
}

export default function App() {
  const reducedMotion = usePrefersReducedMotion();
  const [screen, setScreen] = useState<"landing" | "results">("results");
  const [allowAiFallback, setAllowAiFallback] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem("snaptax_allow_ai_fallback");
      return saved === "true";
    } catch {
      return false;
    }
  });
  const [preferredModel, setPreferredModel] = useState<FreeGeminiModel>(() =>
    getPreferredGeminiModel()
  );
  const [tokenMeter, setTokenMeter] = useState<TokenMeterState>(() =>
    getTokenMeterState()
  );
  const [photos, setPhotos] = useState<UploadedPhoto[]>([]);
  const [privacyAccepted, setPrivacyAccepted] = useState<boolean>(true);
  const [readingPhase, setReadingPhase] = useState<ReadingPhase>("idle");
  const [parseProgress, setParseProgress] = useState<{
    completed: number;
    total: number;
    mode: "ai" | "local";
  } | null>(null);
  const [parseFallbackNotice, setParseFallbackNotice] = useState<string | null>(
    null
  );
  const [totalReceiptsFound, setTotalReceiptsFound] = useState<number>(0);
  const [recentDiscoveries, setRecentDiscoveries] = useState<
    Array<{ merchant: string; total: number | null; currency: string }>
  >([]);
  const [failedBatches, setFailedBatches] = useState<FailedBatchInfo[]>([]);
  const [rows, setRows] = useState<ReceiptRow[]>([]);
  const [isWorkspaceModalOpen, setIsWorkspaceModalOpen] =
    useState<boolean>(false);
  const [connectedEmail, setConnectedEmail] = useState<string | null>(
    () => getSavedWorkspaceSession()?.accountEmail ?? null
  );
  const [vendorRules, setVendorRules] = useState<VendorCategoryRuleMap>(() =>
    loadVendorCategoryRules()
  );
  const [learnedNotice, setLearnedNotice] =
    useState<LearnedVendorNotice | null>(null);
  const [undoableCropPhotoIds, setUndoableCropPhotoIds] = useState<string[]>([]);
  const [initialResultsTab, setInitialResultsTab] = useState<
    "overview" | "receipts" | "categories" | "bank_statements" | "ai_settings"
  >("overview");
  const [bankStatements, setBankStatements] = useState<BankStatementDoc[]>([]);
  const [bankTransactions, setBankTransactions] = useState<BankTransaction[]>([]);
  const [checkAmountRules, setCheckAmountRules] = useState<CheckAmountRule[]>([]);
  const [contractor1099Expenses, setContractor1099Expenses] = useState<Contractor1099Expense[]>([]);
  const [dbSync, setDbSync] = useState<DbSyncStatus>({
    userEmail: null,
    status: "idle",
    message: null,
    lastSyncedAt: null,
  });
  const firebaseUidRef = useRef<string | null>(null);
  const [isParsingBankStatements, setIsParsingBankStatements] = useState(false);
  const [bankParseStatusText, setBankParseStatusText] = useState<string | null>(null);
  const [bankParseWarnings, setBankParseWarnings] = useState<string[]>([]);
  const [bankParseError, setBankParseError] = useState<string | null>(null);
  const cropUndoSnapshotsRef = useRef<
    Map<
      string,
      {
        photo: UploadedPhoto;
        boxesByRowId: Record<string, [number, number, number, number]>;
      }
    >
  >(new Map());

  useEffect(() => {
    const unsubscribe = initAuth(
      (user) => {
        setConnectedEmail(user.email || "Google Workspace User");
      },
      () => {
        setConnectedEmail(null);
      }
    );
    return () => unsubscribe();
  }, []);

  const screenRef = useRef<"landing" | "results">(screen);
  useEffect(() => {
    screenRef.current = screen;
  }, [screen]);

  const photosRef = useRef<UploadedPhoto[]>([]);
  useEffect(() => {
    photosRef.current = photos;
  }, [photos]);

  const rowsRef = useRef<ReceiptRow[]>([]);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  const vendorRulesRef = useRef<VendorCategoryRuleMap>(vendorRules);
  useEffect(() => {
    vendorRulesRef.current = vendorRules;
  }, [vendorRules]);

  const bankStatementsRef = useRef<BankStatementDoc[]>([]);
  useEffect(() => {
    bankStatementsRef.current = bankStatements;
  }, [bankStatements]);

  const bankTransactionsRef = useRef<BankTransaction[]>([]);
  useEffect(() => {
    bankTransactionsRef.current = bankTransactions;
  }, [bankTransactions]);

  const checkAmountRulesRef = useRef<CheckAmountRule[]>([]);
  useEffect(() => {
    checkAmountRulesRef.current = checkAmountRules;
  }, [checkAmountRules]);

  const contractor1099Ref = useRef<Contractor1099Expense[]>([]);
  useEffect(() => {
    contractor1099Ref.current = contractor1099Expenses;
  }, [contractor1099Expenses]);

  const readingPhaseRef = useRef<ReadingPhase>(readingPhase);
  useEffect(() => {
    readingPhaseRef.current = readingPhase;
  }, [readingPhase]);

  const pipelineRunIdRef = useRef<number>(0);

  // Store raw receipts by photo.id so adding/removing/re-indexing photos or retrying failed batches merges cleanly
  const receiptsByPhotoIdRef = useRef<Map<string, RawReceiptFromModel[]>>(
    new Map()
  );

  // Local IndexedDB + Shared Server persistence refs
  const isHydratedRef = useRef<boolean>(false);
  const lastSyncedDigestRef = useRef<string>("");
  const serverVersionRef = useRef<number>(0);
  const syncedBlobIdsRef = useRef<Set<string>>(new Set());
  const pendingDeletedPhotoIdsRef = useRef<Set<string>>(new Set());
  const pendingDeletedRowIdsRef = useRef<Set<string>>(new Set());
  const pendingDeletedRuleKeysRef = useRef<Set<string>>(new Set());
  const pendingDeletedStatementIdsRef = useRef<Set<string>>(new Set());
  const pendingDeletedBankTxIdsRef = useRef<Set<string>>(new Set());
  const pendingDeletedCheckRuleIdsRef = useRef<Set<string>>(new Set());
  const pendingDeletedContractorIdsRef = useRef<Set<string>>(new Set());
  const syncTimeoutRef = useRef<number | null>(null);
  const isSyncingRef = useRef<boolean>(false);
  const queuedSyncAfterFinishRef = useRef<boolean>(false);

  const persistPhotoBlobNow = useCallback(
    (photo: UploadedPhoto, forceUpload = false) => {
      if (!photo.base64Data) return;
      void saveLocalPhotoBlob(
        photo.id,
        photo.mimeType || "image/jpeg",
        photo.base64Data
      );
      if (forceUpload || !syncedBlobIdsRef.current.has(photo.id)) {
        void uploadPhotoPayloadToServer(photo).then((ok) => {
          if (ok) {
            syncedBlobIdsRef.current.add(photo.id);
          }
        });
      }
    },
    []
  );

  const applyMergedSessionToState = useCallback(
    (
      remoteState: PersistedSessionState,
      options?: {
        isRemoteSource?: boolean;
        localPhotoLookup?: Map<string, UploadedPhoto>;
      }
    ) => {
      const deletedPhotoSet = new Set<string>([
        ...(remoteState.deletedPhotoIds || []),
        ...Array.from(pendingDeletedPhotoIdsRef.current),
      ]);
      const deletedRowSet = new Set<string>([
        ...(remoteState.deletedRowIds || []),
        ...Array.from(pendingDeletedRowIdsRef.current),
      ]);
      const deletedRuleKeys = pendingDeletedRuleKeysRef.current;

      // Merge vendor rules
      const mergedRules = mergeVendorRuleMaps(
        remoteState.vendorRules || {},
        vendorRulesRef.current
      );
      for (const rk of deletedRuleKeys) {
        delete mergedRules[rk];
      }
      persistVendorCategoryRules(mergedRules);

      // Merge photos by ID (preserve in-memory blob/base64 unless remote image bytes/rotation actually changed)
      const currentPhotosById = new Map<string, UploadedPhoto>();
      for (const p of photosRef.current) {
        if (!deletedPhotoSet.has(p.id)) {
          currentPhotosById.set(p.id, p);
        }
      }

      const mergedPhotoList: UploadedPhoto[] = [];
      const seenPhotoIds = new Set<string>();

      for (const remoteMeta of remoteState.photos || []) {
        if (!remoteMeta?.id || deletedPhotoSet.has(remoteMeta.id)) continue;
        seenPhotoIds.add(remoteMeta.id);
        if (options?.isRemoteSource) {
          syncedBlobIdsRef.current.add(remoteMeta.id);
        }

        const localExisting = currentPhotosById.get(remoteMeta.id);
        if (localExisting) {
          const remoteTs = remoteMeta.updatedAt ?? 0;
          const localTs = localExisting.updatedAt ?? 0;
          const remoteNewer = remoteTs > localTs;
          const remoteVisualChanged =
            (remoteMeta.rotation ?? 0) !== (localExisting.rotation ?? 0) ||
            (typeof remoteMeta.width === "number" &&
              typeof localExisting.width === "number" &&
              remoteMeta.width !== localExisting.width) ||
            (typeof remoteMeta.height === "number" &&
              typeof localExisting.height === "number" &&
              remoteMeta.height !== localExisting.height) ||
            (typeof remoteMeta.byteSize === "number" &&
              typeof localExisting.byteSize === "number" &&
              remoteMeta.byteSize !== localExisting.byteSize);

          const shouldReplaceMedia =
            Boolean(options?.isRemoteSource) &&
            remoteNewer &&
            remoteVisualChanged;

          const updatedUrl = shouldReplaceMedia
            ? buildServerPhotoUrl(remoteMeta.id, remoteMeta.updatedAt)
            : localExisting.objectUrl ||
              buildServerPhotoUrl(remoteMeta.id, remoteMeta.updatedAt);

          if (
            shouldReplaceMedia &&
            localExisting.objectUrl.startsWith("blob:") &&
            updatedUrl !== localExisting.objectUrl
          ) {
            URL.revokeObjectURL(localExisting.objectUrl);
          }

          mergedPhotoList.push({
            ...localExisting,
            globalIndex: remoteMeta.globalIndex,
            rotation: remoteNewer
              ? remoteMeta.rotation ?? 0
              : localExisting.rotation ?? remoteMeta.rotation ?? 0,
            mimeType: remoteNewer
              ? remoteMeta.mimeType || localExisting.mimeType
              : localExisting.mimeType,
            width: remoteNewer
              ? remoteMeta.width ?? localExisting.width
              : localExisting.width,
            height: remoteNewer
              ? remoteMeta.height ?? localExisting.height
              : localExisting.height,
            byteSize: remoteNewer
              ? remoteMeta.byteSize ?? localExisting.byteSize
              : localExisting.byteSize,
            status:
              remoteMeta.status === "done" || localExisting.status === "done"
                ? "done"
                : localExisting.status === "reading"
                ? "reading"
                : remoteMeta.status === "reading"
                ? "idle"
                : localExisting.status,
            receiptsCount: Math.max(
              localExisting.receiptsCount ?? 0,
              remoteMeta.receiptsCount ?? 0
            ),
            objectUrl: updatedUrl,
            base64Data: shouldReplaceMedia ? undefined : localExisting.base64Data,
            updatedAt: Math.max(localTs, remoteTs),
          });
        } else {
          const preloaded = options?.localPhotoLookup?.get(remoteMeta.id);
          mergedPhotoList.push(
            preloaded ?? hydratePhotoFromPersistedMeta(remoteMeta)
          );
        }
      }

      // Append any local-only photos that haven't been deleted remotely
      for (const localPhoto of photosRef.current) {
        if (!seenPhotoIds.has(localPhoto.id) && !deletedPhotoSet.has(localPhoto.id)) {
          mergedPhotoList.push(localPhoto);
        }
      }

      const indexedPhotos = mergedPhotoList
        .sort((a, b) => a.globalIndex - b.globalIndex)
        .map((p, idx) => ({
          ...p,
          globalIndex: idx + 1,
        }));

      const photoIndexById = new Map<string, number>();
      indexedPhotos.forEach((p) => photoIndexById.set(p.id, p.globalIndex));

      // Merge rows by ID (newest updatedAt wins, preserving explicit false booleans and merging audit_history)
      const rowMap = new Map<string, ReceiptRow>();
      const mergeRowPair = (older: ReceiptRow, newer: ReceiptRow): ReceiptRow => {
        const auditById = new Map<string, AuditHistoryEntry>();
        for (const e of older.audit_history || []) {
          if (e?.id) auditById.set(e.id, e);
        }
        for (const e of newer.audit_history || []) {
          if (e?.id) auditById.set(e.id, e);
        }
        const mergedAudit = Array.from(auditById.values())
          .sort((a, b) => a.timestamp - b.timestamp)
          .slice(-50);
        return {
          ...older,
          ...newer,
          verified: newer.verified !== undefined ? newer.verified : older.verified,
          checked: newer.checked !== undefined ? Boolean(newer.checked) : Boolean(older.checked),
          manual_review_override:
            newer.manual_review_override !== undefined
              ? Boolean(newer.manual_review_override)
              : Boolean(older.manual_review_override),
          manual_review_reason:
            newer.manual_review_reason !== undefined
              ? newer.manual_review_reason
              : older.manual_review_reason,
          excluded:
            newer.excluded !== undefined ? Boolean(newer.excluded) : Boolean(older.excluded),
          duplicate_resolution:
            newer.duplicate_resolution !== undefined
              ? newer.duplicate_resolution
              : older.duplicate_resolution,
          not_duplicate_of_ids:
            newer.not_duplicate_of_ids !== undefined
              ? newer.not_duplicate_of_ids
              : older.not_duplicate_of_ids,
          audit_history: mergedAudit,
        };
      };
      for (const r of remoteState.rows || []) {
        if (!r?.id || deletedRowSet.has(r.id)) continue;
        if (r.source_photo_id && deletedPhotoSet.has(r.source_photo_id)) continue;
        rowMap.set(r.id, r);
      }
      for (const r of rowsRef.current) {
        if (!r?.id || deletedRowSet.has(r.id)) continue;
        if (r.source_photo_id && deletedPhotoSet.has(r.source_photo_id)) continue;
        const prev = rowMap.get(r.id);
        if (!prev) {
          rowMap.set(r.id, r);
        } else if ((r.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          rowMap.set(r.id, mergeRowPair(prev, r));
        } else {
          rowMap.set(r.id, mergeRowPair(r, prev));
        }
      }

      const combinedRows: ReceiptRow[] = Array.from(rowMap.values())
        .map((r) => ({
          ...r,
          currency: "USD",
          confidence: {
            ...(r.confidence || {
              merchant: 0.9,
              date: 0.9,
              printed_total: 0.9,
              handwritten_tip: 0.9,
              currency: 1,
              tax: 0.9,
            }),
            currency: 1,
          },
          flags: Array.isArray(r.flags)
            ? r.flags.filter((f) => f && f.type !== "foreign_currency")
            : [],
          photo_index:
            (r.source_photo_id
              ? photoIndexById.get(r.source_photo_id)
              : undefined) ?? r.photo_index,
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

      const verifiedRows = applyCodeVerifiedDuplicates(
        combinedRows,
        [],
        indexedPhotos
      );
      rebuildReceiptsByPhotoIdMap(verifiedRows, receiptsByPhotoIdRef.current);

      const deletedStatementSet = new Set<string>([
        ...(remoteState.deletedStatementIds || []),
        ...Array.from(pendingDeletedStatementIdsRef.current),
      ]);
      const deletedBankTxSet = new Set<string>([
        ...(remoteState.deletedBankTxIds || []),
        ...Array.from(pendingDeletedBankTxIdsRef.current),
      ]);

      // Merge bank statements by ID
      const stmtMap = new Map<string, BankStatementDoc>();
      for (const s of remoteState.statements || []) {
        if (s?.id && !deletedStatementSet.has(s.id)) stmtMap.set(s.id, s);
      }
      for (const s of bankStatementsRef.current) {
        if (!s?.id || deletedStatementSet.has(s.id)) continue;
        const prev = stmtMap.get(s.id);
        if (!prev || (s.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          stmtMap.set(s.id, s);
        }
      }
      const mergedStatements = Array.from(stmtMap.values()).sort((a, b) =>
        (b.statementStart || "").localeCompare(a.statementStart || "")
      );

      // Merge check amount rules by ID
      const deletedCheckRuleSet = new Set<string>([
        ...(remoteState.deletedCheckAmountRuleIds || []),
        ...Array.from(pendingDeletedCheckRuleIdsRef.current),
      ]);
      const checkRuleMap = new Map<string, CheckAmountRule>();
      for (const r of remoteState.checkAmountRules || []) {
        if (r?.id && !deletedCheckRuleSet.has(r.id)) checkRuleMap.set(r.id, r);
      }
      for (const r of checkAmountRulesRef.current) {
        if (!r?.id || deletedCheckRuleSet.has(r.id)) continue;
        const prev = checkRuleMap.get(r.id);
        if (!prev || (r.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          checkRuleMap.set(r.id, r);
        }
      }
      const mergedCheckRules = Array.from(checkRuleMap.values()).sort(
        (a, b) => a.amountCents - b.amountCents
      );

      // Merge 1099 contractor entries by ID
      const deletedContractorSet = new Set<string>([
        ...(remoteState.deletedContractor1099Ids || []),
        ...Array.from(pendingDeletedContractorIdsRef.current),
      ]);
      const contractorMap = new Map<string, Contractor1099Expense>();
      for (const c of remoteState.contractor1099Expenses || []) {
        if (c?.id && !deletedContractorSet.has(c.id)) contractorMap.set(c.id, c);
      }
      for (const c of contractor1099Ref.current) {
        if (!c?.id || deletedContractorSet.has(c.id)) continue;
        const prev = contractorMap.get(c.id);
        if (!prev || (c.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          contractorMap.set(c.id, c);
        }
      }
      const mergedContractors = Array.from(contractorMap.values()).sort(
        (a, b) => b.year.localeCompare(a.year) || a.contractorName.localeCompare(b.contractorName)
      );

      // Merge bank transactions by ID, automatically repairing any misread PNC/single-column debits
      const btxMap = new Map<string, BankTransaction>();
      for (const t of remoteState.bankTransactions || []) {
        if (t?.id && !deletedBankTxSet.has(t.id) && !deletedStatementSet.has(t.statementId)) {
          btxMap.set(t.id, t);
        }
      }
      for (const t of bankTransactionsRef.current) {
        if (!t?.id || deletedBankTxSet.has(t.id) || deletedStatementSet.has(t.statementId)) continue;
        const prev = btxMap.get(t.id);
        if (!prev || (t.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
          btxMap.set(t.id, t);
        }
      }
      const repaired = repairMiscategorizedBankTransactions(
        Array.from(btxMap.values()),
        mergedCheckRules,
        mergedRules
      );
      const mergedBankTxs = matchBankTransactionsToReceipts(
        repaired.transactions,
        verifiedRows
      ).transactions.sort((a, b) => {
        const da = a.date || "9999-99-99";
        const db = b.date || "9999-99-99";
        if (da !== db) return da.localeCompare(db);
        return a.pageNumber - b.pageNumber;
      });

      if (options?.isRemoteSource && repaired.repairedCount === 0 && repaired.ruleAppliedCount === 0) {
        lastSyncedDigestRef.current = computeSyncStateDigest(
          indexedPhotos,
          verifiedRows,
          mergedRules,
          mergedStatements,
          mergedBankTxs,
          mergedCheckRules,
          mergedContractors
        );
      }
      vendorRulesRef.current = mergedRules;
      photosRef.current = indexedPhotos;
      rowsRef.current = verifiedRows;
      bankStatementsRef.current = mergedStatements;
      bankTransactionsRef.current = mergedBankTxs;
      checkAmountRulesRef.current = mergedCheckRules;
      contractor1099Ref.current = mergedContractors;
      setVendorRules(mergedRules);
      setPhotos(indexedPhotos);
      setRows(verifiedRows);
      setBankStatements(mergedStatements);
      setBankTransactions(mergedBankTxs);
      setCheckAmountRules(mergedCheckRules);
      setContractor1099Expenses(mergedContractors);
      setTotalReceiptsFound(verifiedRows.length);

      const recent = verifiedRows
        .filter((r) => r.merchant)
        .slice(-6)
        .map((r) => ({
          merchant: r.merchant as string,
          total: r.final_total ?? r.printed_total ?? null,
          currency: r.currency || "USD",
        }));
      setRecentDiscoveries(recent);

      void saveLocalSessionSnapshot({
        version: remoteState.version,
        photos: indexedPhotos.map(photoToPersistedMeta),
        rows: verifiedRows,
        vendorRules: mergedRules,
        statements: mergedStatements,
        bankTransactions: mergedBankTxs,
        checkAmountRules: mergedCheckRules,
        contractor1099Expenses: mergedContractors,
        deletedPhotoIds: Array.from(deletedPhotoSet),
        deletedRowIds: Array.from(deletedRowSet),
        deletedStatementIds: Array.from(deletedStatementSet),
        deletedBankTxIds: Array.from(deletedBankTxSet),
        deletedCheckAmountRuleIds: Array.from(deletedCheckRuleSet),
        deletedContractor1099Ids: Array.from(deletedContractorSet),
      });
    },
    []
  );

  const activeSyncPromiseRef = useRef<Promise<boolean> | null>(null);

  const syncWithServerAndSaveLocal = useCallback(async (): Promise<boolean> => {
    if (!isHydratedRef.current) return false;
    if (isSyncingRef.current && activeSyncPromiseRef.current) {
      queuedSyncAfterFinishRef.current = true;
      await activeSyncPromiseRef.current;
      // Wait for any follow-up queued sync to finish as well
      if (activeSyncPromiseRef.current) {
        return activeSyncPromiseRef.current;
      }
      return true;
    }

    const runSync = async (): Promise<boolean> => {
      isSyncingRef.current = true;
      let persistedOk = false;
      try {
        const currentPhotos = photosRef.current;
        const currentRows = rowsRef.current;
        const currentRules = vendorRulesRef.current;
        const currentStatements = bankStatementsRef.current;
        const currentBankTxs = bankTransactionsRef.current;
        const currentCheckRules = checkAmountRulesRef.current;
        const currentContractors = contractor1099Ref.current;
        const syncedDigest = computeSyncStateDigest(
          currentPhotos,
          currentRows,
          currentRules,
          currentStatements,
          currentBankTxs,
          currentCheckRules,
          currentContractors
        );

        await saveLocalSessionSnapshot({
          version: serverVersionRef.current,
          photos: currentPhotos.map(photoToPersistedMeta),
          rows: currentRows,
          vendorRules: currentRules,
          statements: currentStatements,
          bankTransactions: currentBankTxs,
          checkAmountRules: currentCheckRules,
          contractor1099Expenses: currentContractors,
          deletedPhotoIds: Array.from(pendingDeletedPhotoIdsRef.current),
          deletedRowIds: Array.from(pendingDeletedRowIdsRef.current),
          deletedStatementIds: Array.from(pendingDeletedStatementIdsRef.current),
          deletedBankTxIds: Array.from(pendingDeletedBankTxIdsRef.current),
          deletedCheckAmountRuleIds: Array.from(pendingDeletedCheckRuleIdsRef.current),
          deletedContractor1099Ids: Array.from(pendingDeletedContractorIdsRef.current),
        });

        const removePhotoIds = Array.from(pendingDeletedPhotoIdsRef.current);
        const removeRowIds = Array.from(pendingDeletedRowIdsRef.current);
        const removeRuleKeys = Array.from(pendingDeletedRuleKeysRef.current);
        const removeStatementIds = Array.from(pendingDeletedStatementIdsRef.current);
        const removeBankTxIds = Array.from(pendingDeletedBankTxIdsRef.current);
        const removeCheckAmountRuleIds = Array.from(pendingDeletedCheckRuleIdsRef.current);
        const removeContractor1099Ids = Array.from(pendingDeletedContractorIdsRef.current);

        // Push fast state metadata & rows in parallel with pending photo binary uploads
        const photosToUpload = currentPhotos.filter(
          (p) => p.base64Data && !syncedBlobIdsRef.current.has(p.id)
        );

        const uploadBlobsTask = (async () => {
          for (let i = 0; i < photosToUpload.length; i += 4) {
            const chunk = photosToUpload.slice(i, i + 4);
            await Promise.all(
              chunk.map(async (p) => {
                const ok = await uploadPhotoPayloadToServer(p);
                if (ok) {
                  syncedBlobIdsRef.current.add(p.id);
                }
              })
            );
          }
        })();

        const [serverResult] = await Promise.all([
          pushServerSessionState({
            photos: currentPhotos.map(photoToPersistedMeta),
            rows: currentRows,
            vendorRules: currentRules,
            statements: currentStatements,
            bankTransactions: currentBankTxs,
            checkAmountRules: currentCheckRules,
            contractor1099Expenses: currentContractors,
            removePhotoIds: removePhotoIds.length > 0 ? removePhotoIds : undefined,
            removeRowIds: removeRowIds.length > 0 ? removeRowIds : undefined,
            removeRuleKeys: removeRuleKeys.length > 0 ? removeRuleKeys : undefined,
            removeStatementIds: removeStatementIds.length > 0 ? removeStatementIds : undefined,
            removeBankTxIds: removeBankTxIds.length > 0 ? removeBankTxIds : undefined,
            removeCheckAmountRuleIds:
              removeCheckAmountRuleIds.length > 0 ? removeCheckAmountRuleIds : undefined,
            removeContractor1099Ids:
              removeContractor1099Ids.length > 0 ? removeContractor1099Ids : undefined,
          }),
          uploadBlobsTask,
        ]);

        if (serverResult) {
          persistedOk = true;
          for (const id of removePhotoIds) pendingDeletedPhotoIdsRef.current.delete(id);
          for (const id of removeRowIds) pendingDeletedRowIdsRef.current.delete(id);
          for (const k of removeRuleKeys) pendingDeletedRuleKeysRef.current.delete(k);
          for (const id of removeStatementIds) pendingDeletedStatementIdsRef.current.delete(id);
          for (const id of removeBankTxIds) pendingDeletedBankTxIdsRef.current.delete(id);
          for (const id of removeCheckAmountRuleIds) pendingDeletedCheckRuleIdsRef.current.delete(id);
          for (const id of removeContractor1099Ids) pendingDeletedContractorIdsRef.current.delete(id);

          serverVersionRef.current = serverResult.version;

          const nowDigest = computeSyncStateDigest(
            photosRef.current,
            rowsRef.current,
            vendorRulesRef.current,
            bankStatementsRef.current,
            bankTransactionsRef.current,
            checkAmountRulesRef.current,
            contractor1099Ref.current
          );
          if (nowDigest !== syncedDigest) {
            queuedSyncAfterFinishRef.current = true;
          } else {
            lastSyncedDigestRef.current = syncedDigest;
          }

          const localPhotoIds = new Set(photosRef.current.map((p) => p.id));
          const localRowIds = new Set(rowsRef.current.map((r) => r.id));
          const localStmtIds = new Set(bankStatementsRef.current.map((s) => s.id));
          const serverPhotoIds = new Set(serverResult.photos.map((p) => p.id));
          const serverRowIds = new Set(serverResult.rows.map((r) => r.id));
          const serverStmtIds = new Set((serverResult.statements || []).map((s) => s.id));

          if (
            photosRef.current.some((p) => !serverPhotoIds.has(p.id)) ||
            rowsRef.current.some((r) => !serverRowIds.has(r.id)) ||
            bankStatementsRef.current.some((s) => !serverStmtIds.has(s.id))
          ) {
            queuedSyncAfterFinishRef.current = true;
          }

          const hasTrueRemoteAdditions =
            serverResult.photos.some(
              (p) =>
                !localPhotoIds.has(p.id) &&
                !pendingDeletedPhotoIdsRef.current.has(p.id)
            ) ||
            serverResult.rows.some(
              (r) =>
                !localRowIds.has(r.id) &&
                !pendingDeletedRowIdsRef.current.has(r.id) &&
                (!r.source_photo_id ||
                  !pendingDeletedPhotoIdsRef.current.has(r.source_photo_id))
            ) ||
            (serverResult.statements || []).some(
              (s) =>
                !localStmtIds.has(s.id) &&
                !pendingDeletedStatementIdsRef.current.has(s.id)
            );

          if (hasTrueRemoteAdditions && readingPhaseRef.current === "idle") {
            applyMergedSessionToState(serverResult, { isRemoteSource: true });
          } else {
            await saveLocalSessionSnapshot({
              version: serverResult.version,
              photos: photosRef.current.map(photoToPersistedMeta),
              rows: rowsRef.current,
              vendorRules: vendorRulesRef.current,
              statements: bankStatementsRef.current,
              bankTransactions: bankTransactionsRef.current,
              checkAmountRules: checkAmountRulesRef.current,
              contractor1099Expenses: contractor1099Ref.current,
              deletedPhotoIds: serverResult.deletedPhotoIds,
              deletedRowIds: serverResult.deletedRowIds,
              deletedStatementIds: serverResult.deletedStatementIds,
              deletedBankTxIds: serverResult.deletedBankTxIds,
              deletedCheckAmountRuleIds: serverResult.deletedCheckAmountRuleIds,
              deletedContractor1099Ids: serverResult.deletedContractor1099Ids,
            });
          }
        }
      } finally {
        isSyncingRef.current = false;
        activeSyncPromiseRef.current = null;
      }

      if (queuedSyncAfterFinishRef.current) {
        queuedSyncAfterFinishRef.current = false;
        const followUp = syncWithServerAndSaveLocal();
        return followUp;
      }
      return persistedOk;
    };

    const promise = runSync();
    activeSyncPromiseRef.current = promise;
    return promise;
  }, [applyMergedSessionToState]);

  const flushPersistNow = useCallback(async (): Promise<boolean> => {
    if (syncTimeoutRef.current !== null) {
      window.clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = null;
    }
    return syncWithServerAndSaveLocal();
  }, [syncWithServerAndSaveLocal]);

  const schedulePersistenceSync = useCallback(
    (delayMs = 350) => {
      if (!isHydratedRef.current) return;
      if (syncTimeoutRef.current !== null) {
        window.clearTimeout(syncTimeoutRef.current);
      }
      syncTimeoutRef.current = window.setTimeout(() => {
        syncTimeoutRef.current = null;
        void syncWithServerAndSaveLocal();
      }, delayMs);
    },
    [syncWithServerAndSaveLocal]
  );

  // Hydrate saved receipts from IndexedDB & shared server store on startup (non-clobbering merge)
  useEffect(() => {
    let cancelled = false;

    const hydrate = async () => {
      try {
        const localSnap = await loadLocalSessionSnapshot();
        if (cancelled) return;

        if (
          localSnap &&
          (localSnap.photos.length > 0 ||
            localSnap.rows.length > 0 ||
            (localSnap.statements?.length ?? 0) > 0 ||
            Object.keys(localSnap.vendorRules || {}).length > 0)
        ) {
          const localPhotoLookup = new Map<string, UploadedPhoto>();
          for (const p of localSnap.photos) {
            localPhotoLookup.set(p.id, p);
          }
          applyMergedSessionToState(
            {
              version: localSnap.version,
              updatedAt: localSnap.updatedAt,
              photos: localSnap.photos.map(photoToPersistedMeta),
              rows: localSnap.rows,
              vendorRules: localSnap.vendorRules,
              statements: localSnap.statements || [],
              bankTransactions: localSnap.bankTransactions || [],
              checkAmountRules: localSnap.checkAmountRules || [],
              contractor1099Expenses: localSnap.contractor1099Expenses || [],
              deletedPhotoIds: localSnap.deletedPhotoIds,
              deletedRowIds: localSnap.deletedRowIds,
              deletedStatementIds: localSnap.deletedStatementIds || [],
              deletedBankTxIds: localSnap.deletedBankTxIds || [],
              deletedCheckAmountRuleIds: localSnap.deletedCheckAmountRuleIds || [],
              deletedContractor1099Ids: localSnap.deletedContractor1099Ids || [],
            },
            { isRemoteSource: false, localPhotoLookup }
          );
        }

        const serverState = await fetchServerSessionState();
        if (cancelled) return;

        if (serverState && !serverState.unchanged) {
          serverVersionRef.current = serverState.version ?? 0;

          const deletedPhotoSet = new Set(serverState.deletedPhotoIds || []);
          const localHasUnsyncedData =
            photosRef.current.some(
              (p) =>
                !deletedPhotoSet.has(p.id) &&
                !serverState.photos.some((sp) => sp.id === p.id)
            ) ||
            rowsRef.current.some(
              (r) =>
                (!r.source_photo_id || !deletedPhotoSet.has(r.source_photo_id)) &&
                !serverState.rows.some((sr) => sr.id === r.id)
            ) ||
            bankStatementsRef.current.some(
              (s) => !(serverState.statements || []).some((ss) => ss.id === s.id)
            ) ||
            Object.keys(vendorRulesRef.current).some(
              (k) => !serverState.vendorRules?.[k]
            );

          applyMergedSessionToState(serverState, { isRemoteSource: true });
          isHydratedRef.current = true;

          if (localHasUnsyncedData) {
            void syncWithServerAndSaveLocal();
          }
        } else {
          isHydratedRef.current = true;
          if (
            photosRef.current.length > 0 ||
            rowsRef.current.length > 0 ||
            bankStatementsRef.current.length > 0
          ) {
            void syncWithServerAndSaveLocal();
          }
        }
      } catch {
        isHydratedRef.current = true;
        if (
          photosRef.current.length > 0 ||
          rowsRef.current.length > 0 ||
          bankStatementsRef.current.length > 0
        ) {
          void syncWithServerAndSaveLocal();
        }
      }
    };

    void hydrate();
    return () => {
      cancelled = true;
    };
  }, [applyMergedSessionToState, syncWithServerAndSaveLocal]);

  // Persist changes to IndexedDB + shared server whenever receipts, photos, bank statements, or vendor rules change
  useEffect(() => {
    if (!isHydratedRef.current) return;
    const digest = computeSyncStateDigest(
      photos,
      rows,
      vendorRules,
      bankStatements,
      bankTransactions,
      checkAmountRules,
      contractor1099Expenses
    );
    if (digest === lastSyncedDigestRef.current) return;
    schedulePersistenceSync(350);
  }, [
    photos,
    rows,
    vendorRules,
    bankStatements,
    bankTransactions,
    checkAmountRules,
    contractor1099Expenses,
    schedulePersistenceSync,
  ]);

  // Poll shared server store periodically & on window focus so uploads from other browsers/logins appear automatically
  useEffect(() => {
    const checkForRemoteUpdates = async () => {
      if (!isHydratedRef.current) return;
      if (readingPhaseRef.current !== "idle") return;
      if (isSyncingRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return;

      const remote = await fetchServerSessionState(serverVersionRef.current);
      if (!remote || remote.unchanged) return;
      if (typeof remote.version === "number" && remote.version > serverVersionRef.current) {
        serverVersionRef.current = remote.version;
        applyMergedSessionToState(remote, { isRemoteSource: true });
      }
    };

    const handleVisibilityOrFocus = () => {
      void checkForRemoteUpdates();
    };

    const intervalId = window.setInterval(() => {
      void checkForRemoteUpdates();
    }, 8000);
    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [applyMergedSessionToState]);

  const allowAiFallbackRef = useRef<boolean>(allowAiFallback);
  useEffect(() => {
    allowAiFallbackRef.current = allowAiFallback;
    try {
      window.localStorage.setItem(
        "snaptax_allow_ai_fallback",
        String(allowAiFallback)
      );
    } catch {
      // ignore storage errors
    }
  }, [allowAiFallback]);

  const preferredModelRef = useRef<FreeGeminiModel>(preferredModel);
  useEffect(() => {
    preferredModelRef.current = preferredModel;
    savePreferredGeminiModel(preferredModel);
  }, [preferredModel]);

  const handleRecordTokenUsage = useCallback(
    (
      delta: TokenUsageDelta,
      modelUsed?: string | null,
      latencyMs?: number | null
    ) => {
      const updated = recordTokenUsage(delta, modelUsed, latencyMs);
      setTokenMeter(updated);
    },
    []
  );

  const handleResetTokenMeter = useCallback(() => {
    setTokenMeter(resetTokenMeter());
  }, []);

  // Sends a single batch to /api/read-receipts (local PDF/OCR first, optional Gemini fallback, or direct AI mode)
  const requestReadBatchWithRetry = async (
    batch: UploadedPhoto[],
    totalPhotosCount: number,
    options?: { forceAi?: boolean }
  ): Promise<{ receipts: RawReceiptFromModel[]; fallbackNotice?: string }> => {
    const forceAi = Boolean(options?.forceAi);
    const payload = {
      allowAiFallback: forceAi ? true : allowAiFallbackRef.current,
      forceAi,
      preferredModel: preferredModelRef.current,
      vendorRules: vendorRulesRef.current,
      photos: batch.map((p) => ({
        globalIndex: p.globalIndex,
        totalPhotos: totalPhotosCount,
        mimeType: p.mimeType || "image/jpeg",
        base64Data: p.base64Data || "",
        ocrBase64Data: forceAi ? undefined : p.ocrBase64Data,
        ocrRotated90Base64Data: forceAi ? undefined : p.ocrRotated90Base64Data,
        likelySideways: p.likelySideways,
        fileName: p.name,
      })),
    };

    const attemptCall = async (): Promise<{
      receipts: RawReceiptFromModel[];
      fallbackNotice?: string;
    }> => {
      const res = await fetch("/api/read-receipts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const err = new Error(
          errData.error || `Batch request failed (${res.status})`
        ) as Error & { status?: number };
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      if (data.usage && (data.usage.requestsMade > 0 || data.usage.totalTokens > 0)) {
        handleRecordTokenUsage(data.usage, data.stats?.modelUsed ?? null);
      }
      return {
        receipts: Array.isArray(data.receipts) ? data.receipts : [],
        fallbackNotice:
          typeof data.stats?.fallbackNotice === "string"
            ? data.stats.fallbackNotice
            : undefined,
      };
    };

    try {
      return await attemptCall();
    } catch (err: unknown) {
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? Number((err as { status?: unknown }).status)
          : NaN;
      // Do not retry non-retryable auth/billing/validation errors
      if (status === 400 || status === 401 || status === 402 || status === 403) {
        throw err;
      }
      // Retry transient batch errors once automatically
      await new Promise((r) => window.setTimeout(r, 400));
      return await attemptCall();
    }
  };

  const commitReceiptsToRowsState = useCallback(
    (
      replacedPhotoIds?: Set<string>,
      activePhotosSnapshot?: UploadedPhoto[]
    ): ReceiptRow[] => {
      const latestPhotos =
        photosRef.current.length > 0
          ? photosRef.current
          : activePhotosSnapshot ?? [];
      const orderedPhotos = [...latestPhotos].sort(
        (a, b) => a.globalIndex - b.globalIndex
      );

      // Map existing rows by (source_photo_id, receipt_index_in_photo) so user edits survive adding new files,
      // while freshly re-parsed photos cleanly replace their previous rows.
      const existingRowsByPhotoKey = new Map<string, ReceiptRow>();
      for (const r of rowsRef.current) {
        if (
          r.source_photo_id &&
          typeof r.receipt_index_in_photo === "number" &&
          !replacedPhotoIds?.has(r.source_photo_id)
        ) {
          existingRowsByPhotoKey.set(
            `${r.source_photo_id}__${r.receipt_index_in_photo}`,
            r
          );
        }
      }

      const orderedRaw: Array<{
        raw: RawReceiptFromModel;
        photo: UploadedPhoto;
        receiptIndexInPhoto: number;
      }> = [];

      for (const photo of orderedPhotos) {
        const list = receiptsByPhotoIdRef.current.get(photo.id) || [];
        if (list.length > 0) {
          for (let rIdx = 0; rIdx < list.length; rIdx++) {
            orderedRaw.push({
              raw: { ...list[rIdx], photo_index: photo.globalIndex },
              photo,
              receiptIndexInPhoto: rIdx,
            });
          }
        }
      }

      const parsedRows: ReceiptRow[] = orderedRaw.map((entry, idx) => {
        const rowNumber = idx + 1;
        const existing = existingRowsByPhotoKey.get(
          `${entry.photo.id}__${entry.receiptIndexInPhoto}`
        );
        if (existing) {
          return {
            ...existing,
            row: rowNumber,
            photo_index: entry.photo.globalIndex,
            source_meta: existing.source_meta ?? entry.photo.sourceMeta,
          };
        }
        return sanitizeRawReceipt(
          entry.raw,
          rowNumber,
          entry.photo.globalIndex,
          entry.photo.sourceMeta,
          entry.photo.id,
          entry.receiptIndexInPhoto,
          vendorRulesRef.current
        );
      });

      const parsedPhotoIds = new Set(orderedRaw.map((e) => e.photo.id));
      const draftRowsToKeep = rowsRef.current
        .filter(
          (r) => r.source_photo_id && !parsedPhotoIds.has(r.source_photo_id)
        )
        .map((r, extraIdx) => ({
          ...r,
          row: parsedRows.length + extraIdx + 1,
        }));
      const initialRows: ReceiptRow[] = [...parsedRows, ...draftRowsToKeep];

      const verifiedRows = applyCodeVerifiedDuplicates(
        initialRows,
        [],
        orderedPhotos
      );
      rowsRef.current = verifiedRows;
      setRows(verifiedRows);
      setTotalReceiptsFound(verifiedRows.length);

      const recent = verifiedRows
        .filter((r) => r.merchant)
        .slice(-6)
        .map((r) => ({
          merchant: r.merchant as string,
          total: r.final_total ?? r.printed_total ?? null,
          currency: r.currency || "USD",
        }));
      setRecentDiscoveries(recent);
      return verifiedRows;
    },
    []
  );

  const finalizeMergedReceiptsAndTransition = async (
    runId: number,
    activePhotosSnapshot?: UploadedPhoto[]
  ) => {
    if (pipelineRunIdRef.current !== runId) return;

    setReadingPhase("checking_duplicates");
    if (pipelineRunIdRef.current !== runId) return;

    setReadingPhase("adding_up");
    commitReceiptsToRowsState(undefined, activePhotosSnapshot);

    if (screenRef.current === "results") {
      setReadingPhase("idle");
      setParseProgress(null);
      return;
    }

    await new Promise((r) =>
      window.setTimeout(r, reducedMotion ? 80 : 200)
    );
    if (pipelineRunIdRef.current !== runId) return;

    // Signature move: Landing -> Results (A7)
    setReadingPhase("transitioning_out");
    await new Promise((r) =>
      window.setTimeout(r, reducedMotion ? 140 : 960)
    );
    if (pipelineRunIdRef.current !== runId) return;

    setScreen("results");
    setReadingPhase("idle");
    setParseProgress(null);
  };

  const pendingQueuedPhotoIdsRef = useRef<Set<string>>(new Set());

  const runBatchesPipeline = async (
    targetPhotos: UploadedPhoto[],
    overrideTotalCount?: number,
    allPhotosSnapshot?: UploadedPhoto[],
    options?: { forceAi?: boolean }
  ) => {
    if (targetPhotos.length === 0) return;

    const forceAi = Boolean(options?.forceAi);
    const runId = ++pipelineRunIdRef.current;
    setReadingPhase("reading_photos");
    setFailedBatches([]);
    setParseFallbackNotice(null);
    setParseProgress({
      completed: 0,
      total: targetPhotos.length,
      mode: forceAi ? "ai" : allowAiFallbackRef.current ? "ai" : "local",
    });

    // Mark target photos as reading
    const targetIds = new Set(targetPhotos.map((p) => p.id));
    setPhotos((prev) => {
      const next = prev.map((p) =>
        targetIds.has(p.id)
          ? { ...p, status: "reading" as const, errorText: undefined }
          : p
      );
      photosRef.current = next;
      return next;
    });

    const newFailedBatches: FailedBatchInfo[] = [];
    const totalCount =
      overrideTotalCount ??
      allPhotosSnapshot?.length ??
      photosRef.current.length;

    // Small, fast chunks so batch #1 starts parsing in <1s even with 160+ photos,
    // never OOMs the browser, never hits proxy timeouts, and streams results live!
    const chunkSize = forceAi ? 4 : 2;
    const rawChunks: UploadedPhoto[][] = [];
    for (let i = 0; i < targetPhotos.length; i += chunkSize) {
      rawChunks.push(targetPhotos.slice(i, i + chunkSize));
    }

    let nextChunkIndex = 0;
    let completedCount = 0;
    const workerCount = Math.min(
      forceAi ? MAX_PARALLEL_BATCHES : 2,
      rawChunks.length
    );

    const worker = async () => {
      while (nextChunkIndex < rawChunks.length) {
        if (pipelineRunIdRef.current !== runId) return;
        const cIdx = nextChunkIndex++;
        const rawChunk = rawChunks[cIdx];

        // 1. Preprocess ONLY this small chunk (2-4 photos) right before sending
        const readyPhotos: UploadedPhoto[] = [];
        const failedPrepIds = new Map<string, string>();
        const processedById = new Map<string, UploadedPhoto>();

        for (const p of rawChunk) {
          if (pipelineRunIdRef.current !== runId) return;
          const latest = photosRef.current.find((x) => x.id === p.id) ?? p;
          try {
            const ready = await processPhotoInBrowser(
              {
                ...latest,
                status: "reading" as const,
                errorText: undefined,
              },
              { skipOcrEnhancement: forceAi }
            );
            readyPhotos.push(ready);
            processedById.set(ready.id, ready);
            persistPhotoBlobNow(ready);
          } catch (err: unknown) {
            const message =
              err instanceof Error
                ? err.message
                : `Could not process ${latest.name}`;
            failedPrepIds.set(latest.id, message);
            newFailedBatches.push({
              batchId: 900 + latest.globalIndex,
              startPhotoIndex: latest.globalIndex,
              endPhotoIndex: latest.globalIndex,
              photoIds: [latest.id],
              errorMessage: message,
            });
            completedCount++;
          }
        }

        if (pipelineRunIdRef.current !== runId) return;

        if (failedPrepIds.size > 0 || processedById.size > 0) {
          setPhotos((prev) => {
            const next = prev.map((p) => {
              if (failedPrepIds.has(p.id)) {
                return {
                  ...p,
                  status: "error" as const,
                  errorText: failedPrepIds.get(p.id),
                };
              }
              const ready = processedById.get(p.id);
              if (ready) {
                return {
                  ...p,
                  objectUrl: ready.objectUrl,
                  base64Data: ready.base64Data,
                  mimeType: ready.mimeType,
                  width: ready.width,
                  height: ready.height,
                  byteSize: ready.byteSize,
                  likelySideways: ready.likelySideways,
                };
              }
              return p;
            });
            photosRef.current = next;
            return next;
          });
          setParseProgress((prev) =>
            prev ? { ...prev, completed: completedCount } : prev
          );
        }

        if (readyPhotos.length === 0) continue;

        // Ensure payload size stays well under server limit
        const subBatches = buildPhotoBatches(readyPhotos, chunkSize);

        for (const batch of subBatches) {
          if (pipelineRunIdRef.current !== runId) return;
          const batchPhotoIds = new Set(batch.map((p) => p.id));
          const photoByGlobalIdx = new Map<number, UploadedPhoto>();
          for (const p of batch) {
            photoByGlobalIdx.set(p.globalIndex, p);
          }

          try {
            const { receipts: batchReceipts, fallbackNotice } =
              await requestReadBatchWithRetry(batch, totalCount, { forceAi });
            if (pipelineRunIdRef.current !== runId) return;

            if (fallbackNotice) {
              setParseFallbackNotice(fallbackNotice);
            }

            // Group returned receipts by photo.id
            const byPhotoId = new Map<string, RawReceiptFromModel[]>();
            for (const p of batch) {
              byPhotoId.set(p.id, []);
            }

            for (const rec of batchReceipts) {
              const matchedPhoto =
                photoByGlobalIdx.get(rec.photo_index) ??
                (typeof rec.photo_index === "number" &&
                rec.photo_index >= 1 &&
                rec.photo_index <= batch.length
                  ? batch[rec.photo_index - 1]
                  : batch[0]);
              const list = byPhotoId.get(matchedPhoto.id) || [];
              list.push({ ...rec, photo_index: matchedPhoto.globalIndex });
              byPhotoId.set(matchedPhoto.id, list);
            }

            // Auto-rotate sideways photos upright and adjust box_2d coordinates to match
            const bakedPhotosById = new Map<string, UploadedPhoto>();
            await Promise.all(
              batch.map(async (photo) => {
                const list = byPhotoId.get(photo.id) || [];
                const firstRot = list.find(
                  (r) =>
                    r.detected_rotation_deg === 90 ||
                    r.detected_rotation_deg === 180 ||
                    r.detected_rotation_deg === 270
                )?.detected_rotation_deg;
                const currentPhoto =
                  photosRef.current.find((p) => p.id === photo.id) ?? photo;
                if (
                  firstRot &&
                  (currentPhoto.rotation ?? 0) === 0 &&
                  currentPhoto.mimeType !== "application/pdf"
                ) {
                  try {
                    const rotatedPhoto = await bakePhotoRotationUpright(
                      currentPhoto,
                      firstRot
                    );
                    const stampedRotated: UploadedPhoto = {
                      ...rotatedPhoto,
                      updatedAt: Date.now(),
                    };
                    syncedBlobIdsRef.current.delete(photo.id);
                    persistPhotoBlobNow(stampedRotated, true);
                    bakedPhotosById.set(photo.id, stampedRotated);
                    byPhotoId.set(
                      photo.id,
                      list.map((r) => ({
                        ...r,
                        box_2d: rotateBox2dCW(r.box_2d, firstRot),
                        detected_rotation_deg: 0,
                      }))
                    );
                  } catch {
                    bakedPhotosById.set(photo.id, {
                      ...currentPhoto,
                      rotation: firstRot,
                    });
                  }
                }
              })
            );

            if (pipelineRunIdRef.current !== runId) return;

            for (const [photoId, list] of byPhotoId.entries()) {
              receiptsByPhotoIdRef.current.set(photoId, list);
            }

            setPhotos((prev) => {
              const next = prev.map((p) => {
                if (!batchPhotoIds.has(p.id)) return p;
                const baked = bakedPhotosById.get(p.id);
                const foundForPhoto = byPhotoId.get(p.id)?.length ?? 0;
                if (baked) {
                  if (
                    p.objectUrl.startsWith("blob:") &&
                    p.objectUrl !== baked.objectUrl
                  ) {
                    URL.revokeObjectURL(p.objectUrl);
                  }
                  return {
                    ...baked,
                    ocrBase64Data: undefined,
                    ocrRotated90Base64Data: undefined,
                    status: "done" as const,
                    receiptsCount: foundForPhoto,
                    updatedAt: Date.now(),
                  };
                }
                return {
                  ...p,
                  ocrBase64Data: undefined,
                  ocrRotated90Base64Data: undefined,
                  status: "done" as const,
                  receiptsCount: foundForPhoto,
                  updatedAt: Date.now(),
                };
              });
              photosRef.current = next;
              return next;
            });

            // LIVE INCREMENTAL COMMIT: immediately commit this batch's receipts to UI & persistence!
            commitReceiptsToRowsState(batchPhotoIds);

            completedCount += batch.length;
            setParseProgress((prev) =>
              prev ? { ...prev, completed: Math.min(prev.total, completedCount) } : prev
            );
          } catch (err: unknown) {
            if (pipelineRunIdRef.current !== runId) return;
            const message =
              err instanceof Error ? err.message : "Batch read failed";
            const startPhotoIndex = batch[0].globalIndex;
            const endPhotoIndex = batch[batch.length - 1].globalIndex;
            newFailedBatches.push({
              batchId: cIdx + 1,
              startPhotoIndex,
              endPhotoIndex,
              photoIds: batch.map((p) => p.id),
              errorMessage: message,
            });

            setPhotos((prev) => {
              const next = prev.map((p) =>
                batchPhotoIds.has(p.id)
                  ? {
                      ...p,
                      ocrBase64Data: undefined,
                      ocrRotated90Base64Data: undefined,
                      status: "error" as const,
                      errorText: message,
                    }
                  : p
              );
              photosRef.current = next;
              return next;
            });

            completedCount += batch.length;
            setParseProgress((prev) =>
              prev ? { ...prev, completed: Math.min(prev.total, completedCount) } : prev
            );
          }
        }
      }
    };

    const workers = Array.from({ length: workerCount }, () => worker());
    await Promise.all(workers);

    if (pipelineRunIdRef.current !== runId) return;

    if (newFailedBatches.length > 0) {
      setFailedBatches(newFailedBatches);
      if (screenRef.current === "results") {
        await finalizeMergedReceiptsAndTransition(runId, allPhotosSnapshot);
      } else {
        setReadingPhase("idle");
        setParseProgress(null);
      }
    } else {
      await finalizeMergedReceiptsAndTransition(runId, allPhotosSnapshot);
    }

    // If additional photos were dropped while this run was active, start parsing them now
    if (pendingQueuedPhotoIdsRef.current.size > 0) {
      const queuedIds = new Set(pendingQueuedPhotoIdsRef.current);
      pendingQueuedPhotoIdsRef.current.clear();
      const nextToParse = photosRef.current.filter((p) => queuedIds.has(p.id));
      if (nextToParse.length > 0) {
        void runBatchesPipelineRef.current(
          nextToParse,
          photosRef.current.length,
          photosRef.current
        );
      }
    }
  };

  const runBatchesPipelineRef = useRef(runBatchesPipeline);
  runBatchesPipelineRef.current = runBatchesPipeline;

  const handleStopParsing = useCallback(() => {
    pipelineRunIdRef.current++;
    pendingQueuedPhotoIdsRef.current.clear();
    setPhotos((prev) => {
      const next = prev.map((p) =>
        p.status === "reading" ? { ...p, status: "idle" as const } : p
      );
      photosRef.current = next;
      return next;
    });
    setReadingPhase("idle");
    setParseProgress(null);
  }, []);

  const handleReparsePhotos = useCallback(
    (photoIds: string[], options?: { forceAi?: boolean }) => {
      if (photoIds.length === 0) return;
      const idSet = new Set(photoIds);
      const targets = photosRef.current.filter((p) => idSet.has(p.id));
      if (targets.length === 0) return;

      if (options?.forceAi && !allowAiFallbackRef.current) {
        allowAiFallbackRef.current = true;
        setAllowAiFallback(true);
      }
      pendingQueuedPhotoIdsRef.current.clear();
      void runBatchesPipelineRef.current(
        targets,
        photosRef.current.length,
        photosRef.current,
        { forceAi: Boolean(options?.forceAi) }
      );
    },
    []
  );

  const handleAddFiles = useCallback((fileList: FileList | File[]) => {
    const incoming = Array.from(fileList).filter(isSupportedImageFile);
    if (incoming.length === 0) return;

    const startIdx = photosRef.current.length;
    const nowTs = Date.now();
    const newlyAdded: UploadedPhoto[] = incoming.map((file, idx) => ({
      id: `${file.name}-${file.size}-${nowTs}-${idx}-${Math.random()
        .toString(36)
        .slice(2, 7)}`,
      globalIndex: startIdx + idx + 1,
      file,
      name: file.name,
      displayName: stripFileExtension(file.name),
      objectUrl: URL.createObjectURL(file),
      status: "idle",
      receiptsCount: 0,
      updatedAt: nowTs,
      sourceMeta: {
        sourceType: "manual_upload",
        costCenter: "Unassigned",
      },
    }));

    const combined = [...photosRef.current, ...newlyAdded].map((p, i) => ({
      ...p,
      globalIndex: i + 1,
    }));
    photosRef.current = combined;
    setPhotos(combined);

    void saveLocalSessionSnapshot({
      version: serverVersionRef.current,
      photos: combined.map(photoToPersistedMeta),
      rows: rowsRef.current,
      vendorRules: vendorRulesRef.current,
      deletedPhotoIds: Array.from(pendingDeletedPhotoIdsRef.current),
      deletedRowIds: Array.from(pendingDeletedRowIdsRef.current),
    });

    if (screenRef.current === "results") {
      // If a batch run is already in progress, queue these new files instead of cancelling in-flight batches
      if (readingPhaseRef.current !== "idle") {
        for (const p of newlyAdded) {
          pendingQueuedPhotoIdsRef.current.add(p.id);
        }
        return;
      }
      const pendingPhotos = combined.filter(
        (p) => p.status !== "done" || !receiptsByPhotoIdRef.current.has(p.id)
      );
      void runBatchesPipelineRef.current(
        pendingPhotos.length > 0 ? pendingPhotos : newlyAdded,
        combined.length,
        combined
      );
      return;
    }

    // Pre-shrink & strip EXIF concurrently in the background while user is on Landing screen
    void processPhotosConcurrently(newlyAdded, 4, (processed) => {
      persistPhotoBlobNow(processed);
      setPhotos((prev) => {
        const next = prev.map((p) =>
          p.id === processed.id
            ? {
                ...p,
                objectUrl: processed.objectUrl,
                base64Data: processed.base64Data,
                ocrBase64Data: processed.ocrBase64Data,
                ocrRotated90Base64Data: processed.ocrRotated90Base64Data,
                likelySideways: processed.likelySideways,
                mimeType: processed.mimeType,
                width: processed.width,
                height: processed.height,
                byteSize: processed.byteSize,
                updatedAt: Date.now(),
              }
            : p
        );
        photosRef.current = next;
        return next;
      });
    }).catch(() => {
      // Any individual decode error will be caught and surfaced during batch pipeline
    });
  }, [persistPhotoBlobNow]);

  const handleIngestWorkspaceFiles = useCallback(
    (items: IngestedWorkspaceFile[]) => {
      const validItems = items.filter((it) => isSupportedImageFile(it.file));
      if (validItems.length === 0) return;

      const startIdx = photosRef.current.length;
      const nowTs = Date.now();
      const newlyAdded: UploadedPhoto[] = validItems.map((item, idx) => ({
        id: `ws-${item.file.name}-${item.file.size}-${nowTs}-${idx}-${Math.random()
          .toString(36)
          .slice(2, 7)}`,
        globalIndex: startIdx + idx + 1,
        file: item.file,
        name: item.file.name,
        displayName: stripFileExtension(item.file.name),
        objectUrl: URL.createObjectURL(item.file),
        status: "idle",
        receiptsCount: 0,
        updatedAt: nowTs,
        sourceMeta: item.sourceMeta,
      }));

      const combined = [...photosRef.current, ...newlyAdded].map((p, i) => ({
        ...p,
        globalIndex: i + 1,
      }));
      photosRef.current = combined;
      setPhotos(combined);
      setPrivacyAccepted(true);

      void saveLocalSessionSnapshot({
        version: serverVersionRef.current,
        photos: combined.map(photoToPersistedMeta),
        rows: rowsRef.current,
        vendorRules: vendorRulesRef.current,
        deletedPhotoIds: Array.from(pendingDeletedPhotoIdsRef.current),
        deletedRowIds: Array.from(pendingDeletedRowIdsRef.current),
      });

      if (screenRef.current === "results") {
        const pendingPhotos = combined.filter(
          (p) => p.status !== "done" || !receiptsByPhotoIdRef.current.has(p.id)
        );
        void runBatchesPipelineRef.current(
          pendingPhotos.length > 0 ? pendingPhotos : combined.slice(startIdx),
          combined.length,
          combined
        );
      } else {
        // Clean up any stale receipt entries for photos that haven't finished reading yet
        const donePhotoIds = new Set(
          combined.filter((p) => p.status === "done").map((p) => p.id)
        );
        Array.from(receiptsByPhotoIdRef.current.keys()).forEach((k) => {
          if (!donePhotoIds.has(k)) {
            receiptsByPhotoIdRef.current.delete(k);
          }
        });
        if (donePhotoIds.size === 0) {
          setTotalReceiptsFound(0);
          setRecentDiscoveries([]);
        }
        const pendingPhotos = combined.filter((p) => p.status !== "done");
        void runBatchesPipelineRef.current(
          pendingPhotos.length > 0 ? pendingPhotos : combined,
          combined.length,
          combined
        );
      }
    },
    []
  );

  const handleRemovePhoto = useCallback(
    (id: string) => {
      pendingDeletedPhotoIdsRef.current.add(id);
      syncedBlobIdsRef.current.delete(id);
      void deleteLocalPhotoBlob(id);
      for (const r of rowsRef.current) {
        if (r.source_photo_id === id) {
          pendingDeletedRowIdsRef.current.add(r.id);
        }
      }

      receiptsByPhotoIdRef.current.delete(id);
      let runningTotal = 0;
      receiptsByPhotoIdRef.current.forEach((list) => {
        runningTotal += list.length;
      });
      setTotalReceiptsFound(runningTotal);
      if (runningTotal === 0) {
        setRecentDiscoveries([]);
      }

      setFailedBatches((prev) =>
        prev
          .map((b) => ({
            ...b,
            photoIds: b.photoIds.filter((pid) => pid !== id),
          }))
          .filter((b) => b.photoIds.length > 0)
      );

      setPhotos((prev) => {
        const removedPhoto = prev.find((p) => p.id === id);
        if (removedPhoto?.objectUrl.startsWith("blob:")) {
          URL.revokeObjectURL(removedPhoto.objectUrl);
        }
        const next = prev
          .filter((p) => p.id !== id)
          .map((p, i) => ({
            ...p,
            globalIndex: i + 1,
          }));
        photosRef.current = next;

        // Sync rows: remove receipts belonging to the deleted photo and update photo_index + row numbers
        const newIndexByPhotoId = new Map<string, number>();
        next.forEach((p) => newIndexByPhotoId.set(p.id, p.globalIndex));

        const remainingRows = rowsRef.current
          .filter((r) => {
            if (r.source_photo_id) return r.source_photo_id !== id;
            return removedPhoto
              ? r.photo_index !== removedPhoto.globalIndex
              : true;
          })
          .map((r, idx) => ({
            ...r,
            row: idx + 1,
            photo_index:
              (r.source_photo_id
                ? newIndexByPhotoId.get(r.source_photo_id)
                : undefined) ?? r.photo_index,
          }));

        const verifiedRemaining = applyCodeVerifiedDuplicates(
          remainingRows,
          [],
          next
        );
        rowsRef.current = verifiedRemaining;
        setRows(verifiedRemaining);

        return next;
      });
    },
    []
  );

  const handleDeleteRow = useCallback(
    (rowId: string) => {
      const target = rowsRef.current.find((r) => r.id === rowId);
      if (!target) return;

      pendingDeletedRowIdsRef.current.add(rowId);

      const remainingRaw = rowsRef.current.filter((r) => r.id !== rowId);
      const photoId = target.source_photo_id;

      // If this was the only receipt from that photo, delete the photo too so the gallery stays clean
      if (
        photoId &&
        !remainingRaw.some((r) => r.source_photo_id === photoId)
      ) {
        handleRemovePhoto(photoId);
        return;
      }

      if (photoId && typeof target.receipt_index_in_photo === "number") {
        const list = receiptsByPhotoIdRef.current.get(photoId);
        if (list) {
          const updatedList = list.filter(
            (_, idx) => idx !== target.receipt_index_in_photo
          );
          receiptsByPhotoIdRef.current.set(photoId, updatedList);
        }
        setPhotos((prev) => {
          const next = prev.map((p) =>
            p.id === photoId
              ? {
                  ...p,
                  receiptsCount: Math.max(0, p.receiptsCount - 1),
                  updatedAt: Date.now(),
                }
              : p
          );
          photosRef.current = next;
          return next;
        });
      }

      const renumbered = remainingRaw.map((r, idx) => ({
        ...r,
        row: idx + 1,
      }));
      const verified = applyCodeVerifiedDuplicates(
        renumbered,
        [],
        photosRef.current
      );
      rowsRef.current = verified;
      setRows(verified);
      setTotalReceiptsFound(verified.length);
    },
    [handleRemovePhoto]
  );

  const handleStartVisualise = () => {
    if (photos.length === 0 || !privacyAccepted || readingPhase !== "idle") {
      return;
    }
    const pendingPhotos = photos.filter(
      (p) => p.status !== "done" || !receiptsByPhotoIdRef.current.has(p.id)
    );
    if (pendingPhotos.length === 0) {
      const runId = ++pipelineRunIdRef.current;
      setFailedBatches([]);
      void finalizeMergedReceiptsAndTransition(runId, photos);
      return;
    }
    if (pendingPhotos.length < photos.length) {
      void runBatchesPipeline(pendingPhotos, photos.length, photos);
      return;
    }
    receiptsByPhotoIdRef.current.clear();
    setTotalReceiptsFound(0);
    setRecentDiscoveries([]);
    void runBatchesPipeline(photos, photos.length, photos);
  };

  const handleRetryFailedBatches = () => {
    if (failedBatches.length === 0 || readingPhase !== "idle") return;
    const failedIds = new Set(failedBatches.flatMap((b) => b.photoIds));
    const toRetry = photos.filter((p) => failedIds.has(p.id));
    if (toRetry.length > 0) {
      void runBatchesPipeline(toRetry, photos.length, photos);
    }
  };

  const handleSwitchToLocalAndRetry = () => {
    allowAiFallbackRef.current = false;
    setAllowAiFallback(false);
    if (failedBatches.length === 0 || readingPhase !== "idle") return;
    const failedIds = new Set(failedBatches.flatMap((b) => b.photoIds));
    const toRetry = photos.filter((p) => failedIds.has(p.id));
    if (toRetry.length > 0) {
      void runBatchesPipeline(toRetry, photos.length, photos);
    }
  };

  const handleUpdateRow = useCallback(
    (rowNumber: number, updater: (prev: ReceiptRow) => ReceiptRow) => {
      const prevRows = rowsRef.current;
      const prevTarget = prevRows.find((r) => r.row === rowNumber);
      if (!prevTarget) return;

      const rawUpdated = updater(prevTarget);
      const nextTs = nextRowTimestamp(prevTarget);
      let updatedTarget: ReceiptRow = {
        ...rawUpdated,
        box_2d:
          rawUpdated.checked && !isBoxValid(rawUpdated.box_2d)
            ? ([25, 25, 975, 975] as [number, number, number, number])
            : rawUpdated.box_2d,
        updatedAt: nextTs,
      };

      // Keep verified / manual_review_override strictly aligned when checked toggles directly
      if (rawUpdated.checked !== prevTarget.checked) {
        if (rawUpdated.checked === false) {
          updatedTarget = {
            ...updatedTarget,
            checked: false,
            verified: false,
            manual_review_override: true,
            manual_review_reason:
              rawUpdated.manual_review_reason ||
              "Manually unverified by user — auto-verification disabled",
          };
          updatedTarget.audit_history = appendAuditEntry(
            updatedTarget,
            "unverify",
            "Explicitly unverified receipt (manual override enabled)",
            { verified: prevTarget.verified ?? null, checked: Boolean(prevTarget.checked) },
            { verified: false, checked: false, manual_review_override: true }
          );
        } else if (rawUpdated.checked === true) {
          updatedTarget = {
            ...updatedTarget,
            checked: true,
            verified: true,
            manual_review_override: false,
            manual_review_reason: null,
          };
          updatedTarget.audit_history = appendAuditEntry(
            updatedTarget,
            "verify",
            "Explicitly verified receipt",
            { verified: prevTarget.verified ?? null, checked: Boolean(prevTarget.checked) },
            { verified: true, checked: true, manual_review_override: false }
          );
        }
      }

      // Exclusion changes are strictly separate from verification status and recorded in audit_history
      if (rawUpdated.excluded !== prevTarget.excluded) {
        updatedTarget.audit_history = appendAuditEntry(
          updatedTarget,
          rawUpdated.excluded ? "exclude" : "restore",
          rawUpdated.excluded
            ? "Excluded receipt from expense totals (verification status unchanged)"
            : "Included receipt back into expense totals (verification status unchanged)",
          { excluded: Boolean(prevTarget.excluded) },
          { excluded: Boolean(rawUpdated.excluded) }
        );
      } else if (
        rawUpdated.printed_total !== prevTarget.printed_total ||
        rawUpdated.final_total !== prevTarget.final_total ||
        rawUpdated.handwritten_tip !== prevTarget.handwritten_tip
      ) {
        updatedTarget.audit_history = appendAuditEntry(
          updatedTarget,
          "edit_fields",
          "Updated receipt amount fields",
          {
            printed_total: prevTarget.printed_total,
            handwritten_tip: prevTarget.handwritten_tip,
            final_total: prevTarget.final_total,
          },
          {
            printed_total: rawUpdated.printed_total,
            handwritten_tip: rawUpdated.handwritten_tip,
            final_total: rawUpdated.final_total,
          }
        );
      }

      const categoryChanged = updatedTarget.category !== prevTarget.category;
      const sectionChanged =
        updatedTarget.schedule_c_line !== prevTarget.schedule_c_line;

      // Keep broad Category and IRS Schedule C Section cleanly aligned on manual edits
      if (
        sectionChanged &&
        !categoryChanged &&
        isValidScheduleCLine(updatedTarget.schedule_c_line)
      ) {
        updatedTarget = {
          ...updatedTarget,
          category: syncCategoryFromScheduleCLine(
            updatedTarget.category,
            updatedTarget.schedule_c_line
          ),
        };
      } else if (categoryChanged && !sectionChanged) {
        updatedTarget = {
          ...updatedTarget,
          schedule_c_line: inferScheduleCLine(
            updatedTarget.merchant,
            updatedTarget.category
          ),
        };
      }

      let finalRows = prevRows.map((r) =>
        r.row === rowNumber ? updatedTarget : r
      );

      // Case 1: User manually changed Category or Schedule C Section -> remember vendor rule & auto-update matching vendor receipts!
      if (
        (categoryChanged || sectionChanged) &&
        updatedTarget.merchant &&
        updatedTarget.merchant.trim().length >= 2
      ) {
        const vendorDisplayName = updatedTarget.merchant.trim();
        const resolvedLine = isValidScheduleCLine(updatedTarget.schedule_c_line)
          ? updatedTarget.schedule_c_line
          : inferScheduleCLine(vendorDisplayName, updatedTarget.category);
        if (updatedTarget.schedule_c_line !== resolvedLine) {
          updatedTarget = { ...updatedTarget, schedule_c_line: resolvedLine };
          finalRows = finalRows.map((r) =>
            r.row === rowNumber ? updatedTarget : r
          );
        }

        const previousRuleKey = normalizeVendorKey(vendorDisplayName);
        const previousRuleEntry = previousRuleKey
          ? vendorRulesRef.current[previousRuleKey]
          : undefined;
        const saved = upsertVendorCategoryRule(
          vendorRulesRef.current,
          vendorDisplayName,
          updatedTarget.category,
          resolvedLine
        );

        if (saved) {
          pendingDeletedRuleKeysRef.current.delete(saved.vendorKey);
          vendorRulesRef.current = saved.rules;
          setVendorRules(saved.rules);

          const singleVendorMap: VendorCategoryRuleMap = {
            [saved.vendorKey]: saved.rules[saved.vendorKey],
          };
          const prevCats: Record<string, ReceiptCategory> = {};
          const prevSecs: Record<string, number | null | undefined> = {};
          let otherUpdatedCount = 0;

          finalRows = finalRows.map((r) => {
            if (r.row === rowNumber) return r;
            const rKey = normalizeVendorKey(r.merchant);
            const matchedRule =
              rKey === saved.vendorKey ||
              Boolean(findLearnedVendorRule(r.merchant, singleVendorMap));
            if (
              matchedRule &&
              (r.category !== updatedTarget.category ||
                r.schedule_c_line !== resolvedLine)
            ) {
              prevCats[r.id] = r.category;
              prevSecs[r.id] = r.schedule_c_line;
              otherUpdatedCount++;
              return {
                ...r,
                category: updatedTarget.category,
                schedule_c_line: resolvedLine,
                updatedAt: Date.now(),
              };
            }
            return r;
          });

          setLearnedNotice({
            vendorKey: saved.vendorKey,
            vendorName: vendorDisplayName,
            category: updatedTarget.category,
            scheduleCLine: resolvedLine,
            updatedCount: otherUpdatedCount,
            previousCategoriesByRowId: prevCats,
            previousSectionsByRowId: prevSecs,
            previousRuleEntry,
          });
        }
      } else if (
        updatedTarget.merchant !== prevTarget.merchant &&
        updatedTarget.merchant
      ) {
        // Case 2: User entered/fixed a vendor name -> auto-apply learned vendor rule (category + section) or upgrade "Other"
        const learned = findLearnedVendorRule(
          updatedTarget.merchant,
          vendorRulesRef.current
        );
        if (learned) {
          const nextLine = isValidScheduleCLine(learned.scheduleCLine)
            ? learned.scheduleCLine
            : inferScheduleCLine(updatedTarget.merchant, learned.category);
          updatedTarget = {
            ...updatedTarget,
            category: learned.category,
            schedule_c_line: nextLine,
            updatedAt: Date.now(),
          };
          finalRows = finalRows.map((r) =>
            r.row === rowNumber ? updatedTarget : r
          );
        } else if (updatedTarget.category === "Other") {
          const autoCat = resolveReceiptCategory(
            updatedTarget.category,
            updatedTarget.merchant,
            "",
            vendorRulesRef.current
          );
          if (autoCat !== "Other") {
            updatedTarget = {
              ...updatedTarget,
              category: autoCat,
              schedule_c_line: inferScheduleCLine(updatedTarget.merchant, autoCat),
              updatedAt: Date.now(),
            };
            finalRows = finalRows.map((r) =>
              r.row === rowNumber ? updatedTarget : r
            );
          }
        }
      }

      const recomputedRows = applyCodeVerifiedDuplicates(
        finalRows,
        [],
        photosRef.current
      );
      rowsRef.current = recomputedRows;
      setRows(recomputedRows);
    },
    []
  );

  const handleSetRowVerification = useCallback(
    async (
      rowNumber: number,
      mode: "verify" | "unverify" | "manual_review",
      reason?: string
    ): Promise<{ ok: boolean; message: string }> => {
      const target = rowsRef.current.find((r) => r.row === rowNumber);
      if (!target) {
        return { ok: false, message: `Row #${rowNumber} not found.` };
      }

      const nextTs = nextRowTimestamp(target);
      const nextRows = rowsRef.current.map((r) => {
        if (r.id !== target.id) return r;
        const prevSnap = {
          verified: r.verified ?? null,
          checked: Boolean(r.checked),
          manual_review_override: Boolean(r.manual_review_override),
        };

        if (mode === "verify") {
          const cleanedFlags = (r.flags || []).filter(
            (f) => f.note !== "Marked for manual duplicate review"
          );
          const nextRow: ReceiptRow = {
            ...r,
            verified: true,
            checked: true,
            manual_review_override: false,
            manual_review_reason: null,
            flags: cleanedFlags,
            box_2d: isBoxValid(r.box_2d)
              ? r.box_2d
              : ([25, 25, 975, 975] as [number, number, number, number]),
            updatedAt: nextTs,
          };
          nextRow.audit_history = appendAuditEntry(
            nextRow,
            "verify",
            "Explicitly marked receipt as verified",
            prevSnap,
            { verified: true, checked: true, manual_review_override: false }
          );
          return nextRow;
        }

        const reviewReason =
          reason ||
          (mode === "manual_review"
            ? "Marked for manual review"
            : "Unverified by user");
        const nextRow: ReceiptRow = {
          ...r,
          verified: false,
          checked: false,
          manual_review_override: true,
          manual_review_reason: reviewReason,
          updatedAt: nextTs,
        };
        nextRow.audit_history = appendAuditEntry(
          nextRow,
          mode === "manual_review" ? "mark_for_review" : "unverify",
          reviewReason,
          prevSnap,
          { verified: false, checked: false, manual_review_override: true }
        );
        return nextRow;
      });

      const verifiedList = applyCodeVerifiedDuplicates(
        nextRows,
        [],
        photosRef.current
      );
      rowsRef.current = verifiedList;
      setRows(verifiedList);
      rebuildReceiptsByPhotoIdMap(verifiedList, receiptsByPhotoIdRef.current);

      const persisted = await flushPersistNow();
      if (!persisted) {
        return {
          ok: false,
          message:
            "Updated locally, but server persistence failed. Please check connection and retry.",
        };
      }
      return {
        ok: true,
        message:
          mode === "verify"
            ? `Row #${rowNumber} verified & saved to server ✓`
            : mode === "manual_review"
            ? `Row #${rowNumber} marked for manual review & saved ✓`
            : `Row #${rowNumber} unverified (manual review override saved) ✓`,
      };
    },
    [flushPersistNow]
  );

  const handleDuplicateReviewAction = useCallback(
    async (
      action: DuplicateReviewAction,
      primaryRowId: string,
      candidateRowId: string
    ): Promise<{ ok: boolean; message: string }> => {
      const primary = rowsRef.current.find((r) => r.id === primaryRowId);
      const candidate = rowsRef.current.find((r) => r.id === candidateRowId);
      if (!primary || !candidate) {
        return { ok: false, message: "Could not locate both entries for comparison." };
      }

      const addPairSuppression = (existing: string[] | undefined, otherId: string) => {
        const set = new Set(existing || []);
        set.add(otherId);
        return Array.from(set);
      };

      const nextRows = rowsRef.current.map((r) => {
        if (r.id !== primary.id && r.id !== candidate.id) return r;
        const ts = nextRowTimestamp(r);

        if (action === "confirm_duplicate") {
          if (r.id !== candidate.id) return r;
          const updated: ReceiptRow = {
            ...r,
            excluded: true,
            duplicate_of: primary.row,
            duplicate_of_id: primary.id,
            duplicate_resolution: "confirmed_duplicate",
            updatedAt: ts,
          };
          updated.audit_history = appendAuditEntry(
            updated,
            "confirm_duplicate",
            `Confirmed duplicate of Row #${primary.row} and excluded from totals (not deleted)`,
            { excluded: Boolean(r.excluded), duplicate_resolution: r.duplicate_resolution ?? null },
            { excluded: true, duplicate_resolution: "confirmed_duplicate" }
          );
          return updated;
        }

        if (action === "keep_both") {
          const otherId = r.id === primary.id ? candidate.id : primary.id;
          const otherRow = r.id === primary.id ? candidate.row : primary.row;
          const updated: ReceiptRow = {
            ...r,
            excluded: false,
            duplicate_resolution: "keep_both",
            not_duplicate_of_ids: addPairSuppression(r.not_duplicate_of_ids, otherId),
            updatedAt: ts,
          };
          updated.audit_history = appendAuditEntry(
            updated,
            "keep_both",
            `Kept both Row #${r.row} and Row #${otherRow} as separate active expenses`,
            { excluded: Boolean(r.excluded), duplicate_resolution: r.duplicate_resolution ?? null },
            { excluded: false, duplicate_resolution: "keep_both" }
          );
          return updated;
        }

        if (action === "not_duplicate") {
          const otherId = r.id === primary.id ? candidate.id : primary.id;
          const otherRow = r.id === primary.id ? candidate.row : primary.row;
          const updated: ReceiptRow = {
            ...r,
            duplicate_resolution: "not_duplicate",
            not_duplicate_of_ids: addPairSuppression(r.not_duplicate_of_ids, otherId),
            updatedAt: ts,
          };
          updated.audit_history = appendAuditEntry(
            updated,
            "not_duplicate",
            `Marked Row #${r.row} as NOT a duplicate of Row #${otherRow}`,
            { duplicate_resolution: r.duplicate_resolution ?? null },
            { duplicate_resolution: "not_duplicate" }
          );
          return updated;
        }

        if (action === "mark_for_review") {
          if (r.id !== candidate.id) return r;
          const updated: ReceiptRow = {
            ...r,
            verified: false,
            checked: false,
            manual_review_override: true,
            manual_review_reason: `Marked for duplicate manual review (vs Row #${primary.row})`,
            duplicate_resolution: "manual_review",
            updatedAt: ts,
          };
          updated.audit_history = appendAuditEntry(
            updated,
            "mark_for_review",
            `Marked Row #${r.row} for manual review (vs Row #${primary.row})`,
            {
              verified: r.verified ?? null,
              checked: Boolean(r.checked),
              manual_review_override: Boolean(r.manual_review_override),
            },
            { verified: false, checked: false, manual_review_override: true }
          );
          return updated;
        }

        if (action === "restore_excluded") {
          if (!r.excluded) return r;
          const updated: ReceiptRow = {
            ...r,
            excluded: false,
            duplicate_resolution:
              r.duplicate_resolution === "confirmed_duplicate"
                ? "manual_review"
                : r.duplicate_resolution ?? null,
            updatedAt: ts,
          };
          updated.audit_history = appendAuditEntry(
            updated,
            "restore_excluded",
            `Restored previously excluded Row #${r.row} into totals (verification unchanged)`,
            { excluded: true },
            { excluded: false }
          );
          return updated;
        }

        return r;
      });

      const recomputed = applyCodeVerifiedDuplicates(
        nextRows,
        [],
        photosRef.current
      );
      rowsRef.current = recomputed;
      setRows(recomputed);
      rebuildReceiptsByPhotoIdMap(recomputed, receiptsByPhotoIdRef.current);

      const persisted = await flushPersistNow();
      if (!persisted) {
        return {
          ok: false,
          message:
            "Updated locally, but server persistence failed. Please check connection and retry.",
        };
      }

      const labels: Record<DuplicateReviewAction, string> = {
        confirm_duplicate: `Confirmed duplicate: Row #${candidate.row} excluded from totals & saved ✓`,
        keep_both: `Kept both Row #${primary.row} and Row #${candidate.row} as separate entries & saved ✓`,
        not_duplicate: `Marked Not a Duplicate between Row #${primary.row} and Row #${candidate.row} & saved ✓`,
        mark_for_review: `Row #${candidate.row} marked for manual review (unverified) & saved ✓`,
        restore_excluded: `Restored excluded entry into totals & saved ✓`,
      };
      return { ok: true, message: labels[action] };
    },
    [flushPersistNow]
  );

  const learnedNoticeRef = useRef<LearnedVendorNotice | null>(learnedNotice);
  learnedNoticeRef.current = learnedNotice;

  const handleRevertLearnedVendorNotice = useCallback(() => {
    const notice = learnedNoticeRef.current;
    if (!notice) return;

    let nextRules: VendorCategoryRuleMap;
    if (notice.previousRuleEntry) {
      nextRules = {
        ...vendorRulesRef.current,
        [notice.vendorKey]: notice.previousRuleEntry,
      };
      persistVendorCategoryRules(nextRules);
    } else {
      pendingDeletedRuleKeysRef.current.add(notice.vendorKey);
      nextRules = removeVendorCategoryRule(
        vendorRulesRef.current,
        notice.vendorKey
      );
    }
    vendorRulesRef.current = nextRules;
    setVendorRules(nextRules);

    const hasCatReverts = Object.keys(notice.previousCategoriesByRowId).length > 0;
    const hasSecReverts = Object.keys(notice.previousSectionsByRowId).length > 0;
    if (hasCatReverts || hasSecReverts) {
      const nextRows = rowsRef.current.map((r) => {
        const hasCat = r.id in notice.previousCategoriesByRowId;
        const hasSec = r.id in notice.previousSectionsByRowId;
        if (!hasCat && !hasSec) return r;
        return {
          ...r,
          category: hasCat ? notice.previousCategoriesByRowId[r.id] : r.category,
          schedule_c_line: hasSec
            ? notice.previousSectionsByRowId[r.id]
            : r.schedule_c_line,
          updatedAt: Date.now(),
        };
      });
      rowsRef.current = nextRows;
      setRows(nextRows);
    }
    setLearnedNotice(null);
  }, []);

  const handleDeleteVendorRule = useCallback((vendorKey: string) => {
    pendingDeletedRuleKeysRef.current.add(vendorKey);
    const nextRules = removeVendorCategoryRule(vendorRulesRef.current, vendorKey);
    vendorRulesRef.current = nextRules;
    setVendorRules(nextRules);
  }, []);

  const handleChangeCostCenter = useCallback(
    (rowId: string, newCostCenter: string) => {
      setRows((prevRows) => {
        const next = prevRows.map((r) =>
          r.id === rowId
            ? { ...r, cost_center: newCostCenter, updatedAt: Date.now() }
            : r
        );
        rowsRef.current = next;
        return next;
      });
    },
    []
  );

  const handleRotatePhoto = useCallback(
    (photoId: string, deltaDeg: 90 | -90) => {
      setPhotos((prev) => {
        const next = prev.map((p) =>
          p.id === photoId
            ? {
                ...p,
                rotation: (((p.rotation ?? 0) + deltaDeg) % 360 + 360) % 360,
                updatedAt: Date.now(),
              }
            : p
        );
        photosRef.current = next;
        return next;
      });
    },
    []
  );

  const handleSavePhotoAndVerify = useCallback(
    async (
      photoId: string,
      options?: {
        rowNumber?: number;
        markVerified?: boolean;
        markAllRowsOnPhoto?: boolean;
        cropBox?: [number, number, number, number] | null;
      }
    ): Promise<boolean> => {
      const targetPhoto = photosRef.current.find((p) => p.id === photoId);
      if (!targetPhoto) return false;

      const markVerified = options?.markVerified !== false;
      const markAllRowsOnPhoto =
        Boolean(options?.markAllRowsOnPhoto) || !options?.rowNumber;
      const now = Date.now();
      const normalizedRot = (((targetPhoto.rotation ?? 0) % 360) + 360) % 360;
      const validRot =
        normalizedRot === 90 || normalizedRot === 180 || normalizedRot === 270
          ? normalizedRot
          : (0 as const);
      const isPdf =
        targetPhoto.mimeType === "application/pdf" ||
        targetPhoto.name.toLowerCase().endsWith(".pdf");

      const requestedCrop =
        !isPdf &&
        options?.cropBox &&
        options.cropBox.length === 4 &&
        isBoxValid(options.cropBox) &&
        (options.cropBox[0] > 4 ||
          options.cropBox[1] > 4 ||
          options.cropBox[2] < 996 ||
          options.cropBox[3] < 996)
          ? options.cropBox
          : null;

      let updatedPhoto = targetPhoto;
      let bakedDeg: 0 | 90 | 180 | 270 = 0;
      let appliedCropBox: [number, number, number, number] | null = null;

      if (!isPdf && (validRot !== 0 || requestedCrop !== null)) {
        try {
          if (requestedCrop) {
            const existingBoxes: Record<string, [number, number, number, number]> = {};
            for (const r of rowsRef.current) {
              const belongs = r.source_photo_id
                ? r.source_photo_id === photoId
                : r.photo_index === targetPhoto.globalIndex;
              if (belongs) {
                existingBoxes[r.id] = [...r.box_2d] as [number, number, number, number];
              }
            }
            cropUndoSnapshotsRef.current.set(photoId, {
              photo: { ...targetPhoto },
              boxesByRowId: existingBoxes,
            });
            setUndoableCropPhotoIds(Array.from(cropUndoSnapshotsRef.current.keys()));
          }

          const transformed = await cropAndRotatePhoto(
            targetPhoto,
            requestedCrop,
            validRot
          );
          const stamped: UploadedPhoto = {
            ...transformed,
            rotation: 0,
            updatedAt: now,
          };
          bakedDeg = validRot;
          appliedCropBox = requestedCrop;
          updatedPhoto = stamped;

          const oldUrl = targetPhoto.objectUrl;
          const nextPhotos = photosRef.current.map((p) =>
            p.id === photoId ? stamped : p
          );
          photosRef.current = nextPhotos;
          setPhotos(nextPhotos);

          // Keep old blob URL alive if saved in undo snapshot; only revoke if not referenced by undo
          const undoHeldUrl = cropUndoSnapshotsRef.current.get(photoId)?.photo.objectUrl;
          if (
            oldUrl.startsWith("blob:") &&
            oldUrl !== stamped.objectUrl &&
            oldUrl !== undoHeldUrl
          ) {
            window.setTimeout(() => URL.revokeObjectURL(oldUrl), 2500);
          }

          if (stamped.base64Data) {
            await saveLocalPhotoBlob(
              stamped.id,
              stamped.mimeType || "image/jpeg",
              stamped.base64Data
            );
            const uploadedOk = await uploadPhotoPayloadToServer(stamped);
            if (uploadedOk) {
              syncedBlobIdsRef.current.add(stamped.id);
            }
          }
        } catch (err) {
          console.error("Failed to save cropped/rotated receipt photo:", err);
          return false;
        }
      }

      let rowMutated = false;
      const nextRows = rowsRef.current.map((r) => {
        const belongsToPhoto = r.source_photo_id
          ? r.source_photo_id === photoId
          : r.photo_index === updatedPhoto.globalIndex;
        if (!belongsToPhoto) return r;

        let nextBox = r.box_2d;
        if (appliedCropBox) {
          nextBox =
            options?.rowNumber && r.row === options.rowNumber
              ? ([0, 0, 1000, 1000] as [number, number, number, number])
              : remapBoxAfterCrop(r.box_2d, appliedCropBox, bakedDeg);
        } else if (bakedDeg !== 0) {
          nextBox = rotateBox2dCW(r.box_2d, bakedDeg);
        }

        const shouldVerifyThisRow =
          markVerified &&
          (markAllRowsOnPhoto || r.row === options?.rowNumber);

        if (shouldVerifyThisRow && !isBoxValid(nextBox)) {
          nextBox = [25, 25, 975, 975];
        }

        if (appliedCropBox !== null || bakedDeg !== 0 || shouldVerifyThisRow) {
          rowMutated = true;
          const updated: ReceiptRow = {
            ...r,
            box_2d: nextBox,
            checked: shouldVerifyThisRow ? true : r.checked,
            verified: shouldVerifyThisRow ? true : r.verified,
            manual_review_override: shouldVerifyThisRow
              ? false
              : r.manual_review_override,
            manual_review_reason: shouldVerifyThisRow
              ? null
              : r.manual_review_reason,
            updatedAt: nextRowTimestamp(r),
          };
          if (shouldVerifyThisRow) {
            updated.audit_history = appendAuditEntry(
              updated,
              appliedCropBox
                ? "crop_and_verify"
                : bakedDeg !== 0
                ? "rotate_and_verify"
                : "save_and_verify",
              appliedCropBox
                ? "Cropped receipt image and verified"
                : bakedDeg !== 0
                ? `Saved ${bakedDeg}° rotation and verified`
                : "Saved receipt changes and verified",
              {
                verified: r.verified ?? null,
                checked: Boolean(r.checked),
                manual_review_override: Boolean(r.manual_review_override),
              },
              { verified: true, checked: true, manual_review_override: false }
            );
          }
          return updated;
        }
        return r;
      });

      if (rowMutated) {
        const recomputed = applyCodeVerifiedDuplicates(
          nextRows,
          [],
          photosRef.current
        );
        rowsRef.current = recomputed;
        setRows(recomputed);
        rebuildReceiptsByPhotoIdMap(recomputed, receiptsByPhotoIdRef.current);
      }

      return await flushPersistNow();
    },
    [flushPersistNow]
  );

  const handleUndoCropPhoto = useCallback(
    async (photoId: string): Promise<boolean> => {
      const snap = cropUndoSnapshotsRef.current.get(photoId);
      if (!snap) return false;

      const now = Date.now();
      const restoredPhoto: UploadedPhoto = {
        ...snap.photo,
        updatedAt: now,
      };
      cropUndoSnapshotsRef.current.delete(photoId);
      setUndoableCropPhotoIds(Array.from(cropUndoSnapshotsRef.current.keys()));

      const nextPhotos = photosRef.current.map((p) =>
        p.id === photoId ? restoredPhoto : p
      );
      photosRef.current = nextPhotos;
      setPhotos(nextPhotos);

      const nextRows = rowsRef.current.map((r) => {
        const origBox = snap.boxesByRowId[r.id];
        if (!origBox) return r;
        return {
          ...r,
          box_2d: origBox,
          updatedAt: now,
        };
      });
      rowsRef.current = nextRows;
      setRows(nextRows);
      rebuildReceiptsByPhotoIdMap(nextRows, receiptsByPhotoIdRef.current);

      if (restoredPhoto.base64Data) {
        await saveLocalPhotoBlob(
          restoredPhoto.id,
          restoredPhoto.mimeType || "image/jpeg",
          restoredPhoto.base64Data
        );
        const uploadedOk = await uploadPhotoPayloadToServer(restoredPhoto);
        if (uploadedOk) {
          syncedBlobIdsRef.current.add(restoredPhoto.id);
        }
      }

      if (syncTimeoutRef.current !== null) {
        window.clearTimeout(syncTimeoutRef.current);
        syncTimeoutRef.current = null;
      }
      await syncWithServerAndSaveLocal();
      return true;
    },
    [syncWithServerAndSaveLocal]
  );

  const handleKeepOnlyRowOnPhoto = useCallback(
    async (
      photoId: string,
      keepRowNumber?: number
    ): Promise<{ excludedCount: number; persisted: boolean }> => {
      const targetPhoto = photosRef.current.find((p) => p.id === photoId);
      if (!targetPhoto) return { excludedCount: 0, persisted: true };

      const matching = rowsRef.current.filter((r) =>
        r.source_photo_id
          ? r.source_photo_id === photoId
          : r.photo_index === targetPhoto.globalIndex
      );
      if (matching.length <= 1) return { excludedCount: 0, persisted: true };

      let winner =
        keepRowNumber !== undefined
          ? matching.find((r) => r.row === keepRowNumber)
          : undefined;

      if (!winner) {
        const scored = [...matching].sort((a, b) => {
          const score = (r: ReceiptRow) =>
            (r.excluded ? -100 : 0) +
            (r.verified === true || r.checked ? 20 : 0) +
            (r.merchant && r.merchant.trim().length > 2 ? 10 : 0) +
            (r.final_total !== null || r.printed_total !== null ? 5 : 0) +
            (r.date ? 3 : 0);
          const diff = score(b) - score(a);
          return diff !== 0 ? diff : a.row - b.row;
        });
        winner = scored[0];
      }
      if (!winner) return { excludedCount: 0, persisted: true };

      let excludedCount = 0;
      const nextRows = rowsRef.current.map((r) => {
        const belongs = r.source_photo_id
          ? r.source_photo_id === photoId
          : r.photo_index === targetPhoto.globalIndex;
        if (!belongs) return r;
        const ts = nextRowTimestamp(r);
        if (r.id === winner!.id) {
          if (!r.excluded) return r;
          const restored: ReceiptRow = {
            ...r,
            excluded: false,
            updatedAt: ts,
          };
          restored.audit_history = appendAuditEntry(
            restored,
            "keep_primary_entry",
            `Kept Row #${r.row} as primary entry for Photo #${targetPhoto.globalIndex}`,
            { excluded: true },
            { excluded: false }
          );
          return restored;
        }
        if (!r.excluded) {
          excludedCount++;
          const excl: ReceiptRow = {
            ...r,
            excluded: true,
            duplicate_of: winner!.row,
            duplicate_of_id: winner!.id,
            duplicate_resolution: "confirmed_duplicate",
            updatedAt: ts,
          };
          excl.audit_history = appendAuditEntry(
            excl,
            "confirm_duplicate",
            `Excluded repeated entry on Photo #${targetPhoto.globalIndex} in favor of Row #${winner!.row}`,
            { excluded: false },
            { excluded: true, duplicate_resolution: "confirmed_duplicate" }
          );
          return excl;
        }
        return r;
      });

      if (excludedCount > 0) {
        const verified = applyCodeVerifiedDuplicates(
          nextRows,
          [],
          photosRef.current
        );
        rowsRef.current = verified;
        setRows(verified);
        rebuildReceiptsByPhotoIdMap(verified, receiptsByPhotoIdRef.current);
        const persisted = await flushPersistNow();
        return { excludedCount, persisted };
      }
      return { excludedCount: 0, persisted: true };
    },
    [flushPersistNow]
  );

  const handleDeduplicatePhotos = useCallback(
    async (
      photoIds: string[]
    ): Promise<{ excludedCount: number; persisted: boolean }> => {
      if (photoIds.length === 0) return { excludedCount: 0, persisted: true };
      const targetPhotos = photosRef.current.filter((p) =>
        photoIds.includes(p.id)
      );
      if (targetPhotos.length === 0) return { excludedCount: 0, persisted: true };

      // Determine winning row per photo in one atomic pass
      const winnerByPhotoId = new Map<string, ReceiptRow>();
      const photoById = new Map<string, UploadedPhoto>();
      const photoByIndex = new Map<number, UploadedPhoto>();
      for (const p of targetPhotos) {
        photoById.set(p.id, p);
        photoByIndex.set(p.globalIndex, p);
      }

      const rowsByTargetPhotoId = new Map<string, ReceiptRow[]>();
      for (const r of rowsRef.current) {
        const target =
          (r.source_photo_id ? photoById.get(r.source_photo_id) : undefined) ??
          photoByIndex.get(r.photo_index);
        if (!target) continue;
        const list = rowsByTargetPhotoId.get(target.id) || [];
        list.push(r);
        rowsByTargetPhotoId.set(target.id, list);
      }

      for (const [pid, matching] of rowsByTargetPhotoId.entries()) {
        if (matching.length <= 1) continue;
        const scored = [...matching].sort((a, b) => {
          const score = (r: ReceiptRow) =>
            (r.excluded ? -100 : 0) +
            (r.verified === true || r.checked ? 20 : 0) +
            (r.merchant && r.merchant.trim().length > 2 ? 10 : 0) +
            (r.final_total !== null || r.printed_total !== null ? 5 : 0) +
            (r.date ? 3 : 0);
          const diff = score(b) - score(a);
          return diff !== 0 ? diff : a.row - b.row;
        });
        if (scored[0]) winnerByPhotoId.set(pid, scored[0]);
      }

      if (winnerByPhotoId.size === 0) {
        return { excludedCount: 0, persisted: true };
      }

      let totalExcluded = 0;
      const nextRows = rowsRef.current.map((r) => {
        const target =
          (r.source_photo_id ? photoById.get(r.source_photo_id) : undefined) ??
          photoByIndex.get(r.photo_index);
        if (!target) return r;
        const winner = winnerByPhotoId.get(target.id);
        if (!winner) return r;
        if (r.id === winner.id) {
          if (!r.excluded) return r;
          const ts = nextRowTimestamp(r);
          const restored: ReceiptRow = {
            ...r,
            excluded: false,
            updatedAt: ts,
          };
          restored.audit_history = appendAuditEntry(
            restored,
            "keep_primary_entry",
            `Kept Row #${r.row} as primary entry for Photo #${target.globalIndex}`,
            { excluded: true },
            { excluded: false }
          );
          return restored;
        }
        if (!r.excluded) {
          totalExcluded++;
          const ts = nextRowTimestamp(r);
          const excl: ReceiptRow = {
            ...r,
            excluded: true,
            duplicate_of: winner.row,
            duplicate_of_id: winner.id,
            duplicate_resolution: "confirmed_duplicate",
            updatedAt: ts,
          };
          excl.audit_history = appendAuditEntry(
            excl,
            "confirm_duplicate",
            `Excluded repeated entry on Photo #${target.globalIndex} in favor of Row #${winner.row}`,
            { excluded: false },
            { excluded: true, duplicate_resolution: "confirmed_duplicate" }
          );
          return excl;
        }
        return r;
      });

      if (totalExcluded > 0) {
        const verified = applyCodeVerifiedDuplicates(
          nextRows,
          [],
          photosRef.current
        );
        rowsRef.current = verified;
        setRows(verified);
        rebuildReceiptsByPhotoIdMap(verified, receiptsByPhotoIdRef.current);
        const persisted = await flushPersistNow();
        return { excludedCount: totalExcluded, persisted };
      }
      return { excludedCount: 0, persisted: true };
    },
    [flushPersistNow]
  );

  const handleOpenOrCreateRowForPhoto = useCallback(
    (photoId: string): number | null => {
      const photo = photosRef.current.find((p) => p.id === photoId);
      if (!photo) return null;

      const existing = rowsRef.current.find(
        (r) =>
          r.source_photo_id === photo.id || r.photo_index === photo.globalIndex
      );
      if (existing) {
        return existing.row;
      }

      const nextRowNum =
        rowsRef.current.reduce((max, r) => Math.max(max, r.row), 0) + 1;
      const isPdf =
        photo.mimeType === "application/pdf" ||
        photo.name.toLowerCase().endsWith(".pdf");

      const draftCategory = resolveReceiptCategory(
        null,
        photo.displayName,
        "",
        vendorRulesRef.current
      );
      const draftSection = resolveScheduleCLine(
        null,
        photo.displayName,
        draftCategory,
        "",
        vendorRulesRef.current
      );

      const draftRow: ReceiptRow = {
        id: `receipt-${photo.id}-manual-${nextRowNum}`,
        row: nextRowNum,
        photo_index: photo.globalIndex,
        box_2d: [25, 25, 975, 975],
        merchant: null,
        date: null,
        time: null,
        item_count: null,
        printed_total: null,
        handwritten_tip: null,
        final_total: null,
        currency: "USD",
        tax: null,
        tax_label: null,
        tax_id_or_vat: null,
        is_tax_invoice: null,
        category: draftCategory,
        schedule_c_line: draftSection,
        card_last4: null,
        confidence: {
          merchant: 0.2,
          date: 0.2,
          printed_total: 0.2,
          handwritten_tip: 0.9,
          currency: 0.9,
          tax: 0.9,
        },
        flags: [
          {
            type: "unreadable_field",
            note:
              photo.status === "reading"
                ? "Still parsing — inspect photo & enter or edit fields anytime"
                : "Not yet parsed — verify photo & enter fields manually",
          },
        ],
        duplicate_of: null,
        duplicate_reason: null,
        excluded: false,
        checked: false,
        source_meta: photo.sourceMeta,
        cost_center: photo.sourceMeta?.costCenter || "Unassigned",
        source_photo_id: photo.id,
        receipt_index_in_photo: 0,
        parse_method: isPdf ? "local_pdf" : "local_ocr",
        updatedAt: Date.now(),
      };

      const nextRows = [...rowsRef.current, draftRow];
      rowsRef.current = nextRows;
      setRows(nextRows);
      return draftRow.row;
    },
    []
  );

  const handleRecategorizeAll = useCallback(() => {
    setRows((prevRows) => {
      const next = prevRows.map((r) => {
        const resolvedCat = resolveReceiptCategory(
          r.category,
          r.merchant,
          "",
          vendorRulesRef.current
        );
        const learned = findLearnedVendorRule(r.merchant, vendorRulesRef.current);
        const resolvedLine =
          learned && isValidScheduleCLine(learned.scheduleCLine)
            ? learned.scheduleCLine
            : inferScheduleCLine(r.merchant, resolvedCat);
        const changed =
          resolvedCat !== r.category || resolvedLine !== r.schedule_c_line;
        return {
          ...r,
          category: resolvedCat,
          schedule_c_line: resolvedLine,
          updatedAt: changed ? Date.now() : r.updatedAt,
        };
      });
      rowsRef.current = next;
      return next;
    });
  }, []);

  const handleBulkUpdatePhotos = useCallback(
    async (
      photoIds: string[],
      updates: {
        checked?: boolean;
        verified?: boolean;
        markForReview?: boolean;
        category?: ReceiptCategory;
        schedule_c_line?: number;
      }
    ): Promise<{ updatedCount: number; persisted: boolean }> => {
      if (photoIds.length === 0) return { updatedCount: 0, persisted: true };
      const idSet = new Set(photoIds);
      const globalIndexSet = new Set<number>();
      for (const p of photosRef.current) {
        if (idSet.has(p.id)) {
          globalIndexSet.add(p.globalIndex);
        }
      }

      let updatedCount = 0;
      let nextVendorRules = vendorRulesRef.current;
      let rulesChanged = false;

      const wantUnverifyOrReview =
        updates.markForReview === true ||
        updates.verified === false ||
        updates.checked === false;
      const wantVerify =
        !wantUnverifyOrReview &&
        (updates.verified === true || updates.checked === true);

      const nextRows = rowsRef.current.map((r) => {
        const matchesPhoto = r.source_photo_id
          ? idSet.has(r.source_photo_id)
          : globalIndexSet.has(r.photo_index);
        if (!matchesPhoto) return r;

        updatedCount++;
        const nextCategory: ReceiptCategory =
          updates.category !== undefined
            ? updates.category
            : updates.schedule_c_line !== undefined &&
              isValidScheduleCLine(updates.schedule_c_line)
            ? syncCategoryFromScheduleCLine(r.category, updates.schedule_c_line)
            : r.category;

        const nextSection: number | null | undefined =
          updates.schedule_c_line !== undefined &&
          isValidScheduleCLine(updates.schedule_c_line)
            ? updates.schedule_c_line
            : updates.category !== undefined && updates.category !== r.category
            ? resolveScheduleCLine(
                null,
                r.merchant,
                updates.category,
                "",
                nextVendorRules
              )
            : r.schedule_c_line;

        if (
          (updates.category !== undefined ||
            updates.schedule_c_line !== undefined) &&
          r.merchant &&
          r.merchant.trim()
        ) {
          const learnedKey = normalizeVendorKey(r.merchant);
          if (learnedKey) {
            pendingDeletedRuleKeysRef.current.delete(learnedKey);
            const upserted = upsertVendorCategoryRule(
              nextVendorRules,
              r.merchant,
              nextCategory,
              nextSection ?? undefined
            );
            if (upserted) {
              nextVendorRules = upserted.rules;
              rulesChanged = true;
            }
          }
        }

        const existingFlags = Array.isArray(r.flags) ? r.flags : [];
        // Never inject fake possible_duplicate flags when marking for manual review;
        // manual_review_override + manual_review_reason handles review status cleanly.
        const nextFlags = existingFlags.filter(
          (f) => f.note !== "Marked for manual duplicate review"
        );

        const prevSnap = {
          verified: r.verified ?? null,
          checked: Boolean(r.checked),
          manual_review_override: Boolean(r.manual_review_override),
        };
        const nextVerified = wantUnverifyOrReview
          ? false
          : wantVerify
          ? true
          : r.verified;
        const nextChecked = wantUnverifyOrReview
          ? false
          : wantVerify
          ? true
          : r.checked;
        const nextManualOverride = wantUnverifyOrReview
          ? true
          : wantVerify
          ? false
          : r.manual_review_override;
        const nextManualReason = updates.markForReview
          ? "Marked for manual review"
          : wantUnverifyOrReview
          ? "Unverified by user"
          : wantVerify
          ? null
          : r.manual_review_reason;

        const updated: ReceiptRow = {
          ...r,
          verified: nextVerified,
          checked: nextChecked,
          manual_review_override: nextManualOverride,
          manual_review_reason: nextManualReason,
          flags: nextFlags,
          category: nextCategory,
          schedule_c_line: nextSection,
          box_2d:
            wantVerify && !isBoxValid(r.box_2d)
              ? ([25, 25, 975, 975] as [number, number, number, number])
              : r.box_2d,
          updatedAt: nextRowTimestamp(r),
        };

        if (wantUnverifyOrReview || wantVerify) {
          updated.audit_history = appendAuditEntry(
            updated,
            updates.markForReview
              ? "bulk_mark_for_review"
              : wantUnverifyOrReview
              ? "bulk_unverify"
              : "bulk_verify",
            updates.markForReview
              ? "Marked for manual review (persistent override)"
              : wantUnverifyOrReview
              ? "Unverified by user (persistent override)"
              : "Marked verified",
            prevSnap,
            {
              verified: nextVerified ?? null,
              checked: Boolean(nextChecked),
              manual_review_override: Boolean(nextManualOverride),
            }
          );
        }

        return updated;
      });

      if (rulesChanged) {
        vendorRulesRef.current = nextVendorRules;
        setVendorRules(nextVendorRules);
        persistVendorCategoryRules(nextVendorRules);
      }
      if (updatedCount > 0) {
        const recomputed = applyCodeVerifiedDuplicates(
          nextRows,
          [],
          photosRef.current
        );
        rowsRef.current = recomputed;
        setRows(recomputed);
        rebuildReceiptsByPhotoIdMap(recomputed, receiptsByPhotoIdRef.current);
        const persisted = await flushPersistNow();
        return { updatedCount, persisted };
      }
      return { updatedCount: 0, persisted: true };
    },
    [flushPersistNow]
  );

  const handleDeletePhotosBatch = useCallback((photoIds: string[]) => {
    if (photoIds.length === 0) return;
    const idSet = new Set(photoIds);
    for (const id of idSet) {
      pendingDeletedPhotoIdsRef.current.add(id);
      syncedBlobIdsRef.current.delete(id);
      pendingQueuedPhotoIdsRef.current.delete(id);
      receiptsByPhotoIdRef.current.delete(id);
      void deleteLocalPhotoBlob(id);
    }
    for (const r of rowsRef.current) {
      if (r.source_photo_id && idSet.has(r.source_photo_id)) {
        pendingDeletedRowIdsRef.current.add(r.id);
      }
    }

    setFailedBatches((prev) =>
      prev
        .map((b) => ({
          ...b,
          photoIds: b.photoIds.filter((pid) => !idSet.has(pid)),
        }))
        .filter((b) => b.photoIds.length > 0)
    );

    setPhotos((prev) => {
      const removedGlobalIndices = new Set<number>();
      for (const p of prev) {
        if (idSet.has(p.id)) {
          removedGlobalIndices.add(p.globalIndex);
          if (p.objectUrl.startsWith("blob:")) {
            URL.revokeObjectURL(p.objectUrl);
          }
        }
      }
      const next = prev
        .filter((p) => !idSet.has(p.id))
        .map((p, i) => ({
          ...p,
          globalIndex: i + 1,
        }));
      photosRef.current = next;

      const newIndexByPhotoId = new Map<string, number>();
      next.forEach((p) => newIndexByPhotoId.set(p.id, p.globalIndex));

      const remainingRows = rowsRef.current
        .filter((r) => {
          if (r.source_photo_id) return !idSet.has(r.source_photo_id);
          return !removedGlobalIndices.has(r.photo_index);
        })
        .map((r, idx) => ({
          ...r,
          row: idx + 1,
          photo_index:
            (r.source_photo_id
              ? newIndexByPhotoId.get(r.source_photo_id)
              : undefined) ?? r.photo_index,
        }));

      const verifiedRemaining = applyCodeVerifiedDuplicates(remainingRows, []);
      rowsRef.current = verifiedRemaining;
      setRows(verifiedRemaining);
      setTotalReceiptsFound(verifiedRemaining.length);
      return next;
    });
  }, []);

  const parseSingleStatementBuffer = useCallback(
    async (fileName: string, base64Data: string) => {
      const res = await fetch("/api/parse-bank-statement", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fileName,
          base64Data,
          vendorRules: vendorRulesRef.current,
        }),
      });
      const json = (await res.json()) as {
        statement?: BankStatementDoc;
        transactions?: BankTransaction[];
        warnings?: string[];
        error?: string;
      };
      if (!res.ok || json.error || !json.statement) {
        throw new Error(json.error || `Failed to parse ${fileName}`);
      }
      return {
        statement: json.statement,
        transactions: Array.isArray(json.transactions) ? json.transactions : [],
        warnings: Array.isArray(json.warnings) ? json.warnings : [],
      };
    },
    []
  );

  const integrateParsedStatements = useCallback(
    (
      results: Array<{
        statement: BankStatementDoc;
        transactions: BankTransaction[];
      }>
    ) => {
      if (results.length === 0) return;
      const now = Date.now();
      const stmtMap = new Map(bankStatementsRef.current.map((s) => [s.id, s]));
      const replacedStmtIds = new Set<string>();
      const newTxs: BankTransaction[] = [];

      for (const r of results) {
        pendingDeletedStatementIdsRef.current.delete(r.statement.id);
        stmtMap.set(r.statement.id, { ...r.statement, updatedAt: now });
        replacedStmtIds.add(r.statement.id);
        for (const tx of r.transactions) {
          pendingDeletedBankTxIdsRef.current.delete(tx.id);
          newTxs.push({ ...tx, updatedAt: now });
        }
      }

      const existingKeptTxs = bankTransactionsRef.current.filter(
        (t) => !replacedStmtIds.has(t.statementId)
      );
      const existingById = new Map(
        bankTransactionsRef.current.map((t) => [t.id, t])
      );
      const mergedNewTxs = newTxs.map((tx) => {
        const prev = existingById.get(tx.id);
        if (!prev) return tx;
        // Preserve user's manual edits if re-uploading the same statement PDF
        return {
          ...tx,
          category: prev.category,
          scheduleCLine: prev.scheduleCLine,
          includedInScheduleC: prev.includedInScheduleC,
          verified: prev.verified,
          needsReview: prev.needsReview,
          note: prev.note || tx.note,
          updatedAt: now,
        };
      });

      const repaired = repairMiscategorizedBankTransactions(
        [...existingKeptTxs, ...mergedNewTxs],
        checkAmountRulesRef.current,
        vendorRulesRef.current
      );
      const allTxs = matchBankTransactionsToReceipts(
        repaired.transactions,
        rowsRef.current
      ).transactions.sort((a, b) => {
        const da = a.date || "9999-99-99";
        const db = b.date || "9999-99-99";
        if (da !== db) return da.localeCompare(db);
        return a.pageNumber - b.pageNumber;
      });

      const nextStmts = Array.from(stmtMap.values()).sort((a, b) =>
        (b.statementStart || "").localeCompare(a.statementStart || "")
      );

      bankStatementsRef.current = nextStmts;
      bankTransactionsRef.current = allTxs;
      setBankStatements(nextStmts);
      setBankTransactions(allTxs);
      void flushPersistNow();

      const uid = firebaseUidRef.current;
      if (uid) {
        setDbSync((prev) => ({ ...prev, status: "syncing", message: "Saving to Firestore…" }));
        void syncBankDataToFirestore(uid, {
          statements: results.map((r) => ({ ...r.statement, updatedAt: now })),
          bankTransactions: allTxs.filter((t) => replacedStmtIds.has(t.statementId)),
        })
          .then((count) => {
            setDbSync((prev) => ({
              ...prev,
              status: "synced",
              message: `Synced ${count} records to Firestore`,
              lastSyncedAt: Date.now(),
            }));
          })
          .catch((err) => {
            setDbSync((prev) => ({
              ...prev,
              status: "error",
              message: err instanceof Error ? err.message : "Firestore sync failed",
            }));
          });
      }
    },
    [flushPersistNow]
  );

  const handleUploadBankStatements = useCallback(
    async (files: FileList | File[]) => {
      const pdfs = Array.from(files).filter(
        (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
      );
      if (pdfs.length === 0) {
        setBankParseError("Please choose one or more PDF bank statement files.");
        return;
      }
      setIsParsingBankStatements(true);
      setBankParseError(null);
      setBankParseWarnings([]);
      const collected: Array<{
        statement: BankStatementDoc;
        transactions: BankTransaction[];
      }> = [];
      const warnings: string[] = [];

      try {
        for (let i = 0; i < pdfs.length; i++) {
          const f = pdfs[i];
          setBankParseStatusText(
            `Reading statement ${i + 1} of ${pdfs.length}: ${f.name}…`
          );
          const buf = await f.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = "";
          const chunkSize = 0x8000;
          for (let j = 0; j < bytes.length; j += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(j, j + chunkSize));
          }
          const base64Data = btoa(binary);
          const parsed = await parseSingleStatementBuffer(f.name, base64Data);
          collected.push({
            statement: parsed.statement,
            transactions: parsed.transactions,
          });
          warnings.push(...parsed.warnings);
        }

        integrateParsedStatements(collected);
        const totalTx = collected.reduce((sum, c) => sum + c.transactions.length, 0);
        setBankParseStatusText(
          `Imported ${collected.length} ${collected.length === 1 ? "statement" : "statements"} (${totalTx} transactions).`
        );
        setBankParseWarnings(warnings);
      } catch (err: unknown) {
        setBankParseError(
          err instanceof Error ? err.message : "Failed to parse statement PDF."
        );
        setBankParseStatusText(null);
      } finally {
        setIsParsingBankStatements(false);
      }
    },
    [integrateParsedStatements, parseSingleStatementBuffer]
  );

  const handleLoadSampleBankStatement = useCallback(async () => {
    setIsParsingBankStatements(true);
    setBankParseError(null);
    setBankParseWarnings([]);
    setBankParseStatusText("Loading attached Jan 2021 BBVA statement…");
    try {
      const resp = await fetch("/assets/aistudio/statement_1__13cb1f8e.pdf");
      if (!resp.ok) {
        throw new Error("Could not load attached BBVA statement PDF.");
      }
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = "";
      const chunkSize = 0x8000;
      for (let j = 0; j < bytes.length; j += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(j, j + chunkSize));
      }
      const base64Data = btoa(binary);
      const parsed = await parseSingleStatementBuffer(
        "BBVA_Creative_Dental_Lab_2021-01.pdf",
        base64Data
      );
      integrateParsedStatements([
        { statement: parsed.statement, transactions: parsed.transactions },
      ]);
      setBankParseStatusText(
        `Loaded ${parsed.statement.businessName} (${parsed.statement.statementMonth}) — ${parsed.transactions.length} transactions${parsed.statement.reconciles ? ", reconciled to the penny." : "."}`
      );
      setBankParseWarnings(parsed.warnings);
    } catch (err: unknown) {
      setBankParseError(
        err instanceof Error ? err.message : "Failed to load attached statement."
      );
      setBankParseStatusText(null);
    } finally {
      setIsParsingBankStatements(false);
    }
  }, [integrateParsedStatements, parseSingleStatementBuffer]);

  const handleUpdateBankTransaction = useCallback(
    (
      txId: string,
      patch: Partial<BankTransaction>,
      options?: {
        learnVendorRule?: boolean;
        applyToMatchingMerchants?: boolean;
        merchantMatchText?: string;
        clearNeedsReview?: boolean;
      }
    ) => {
      const now = Date.now();
      const target = bankTransactionsRef.current.find((t) => t.id === txId);
      if (!target) return;

      const effectivePatch: Partial<BankTransaction> = options?.clearNeedsReview
        ? { ...patch, needsReview: false, reviewReason: null }
        : patch;

      const updatedTarget: BankTransaction = {
        ...target,
        ...effectivePatch,
        updatedAt: Math.max((target.updatedAt ?? 0) + 1, now),
      };

      const applyWide = Boolean(options?.applyToMatchingMerchants);
      const customMatch = options?.merchantMatchText?.trim() || "";
      const isGenericCheck = isCheckBankTx(target);

      const shouldLearn =
        Boolean(options?.learnVendorRule || applyWide) &&
        target.kind !== "deposit" &&
        target.kind !== "refund" &&
        (!isGenericCheck || (customMatch.length >= 3 && !isGenericCheckMerchantLabel(customMatch))) &&
        (effectivePatch.category !== undefined || effectivePatch.scheduleCLine !== undefined);

      let vendorKey = "";
      const learnedLabel = customMatch.length >= 3 ? customMatch : target.merchant;
      if (shouldLearn) {
        vendorKey = normalizeVendorKey(learnedLabel);
        if (vendorKey) {
          const saved = upsertVendorCategoryRule(
            vendorRulesRef.current,
            learnedLabel,
            updatedTarget.category,
            updatedTarget.scheduleCLine
          );
          if (saved) {
            vendorRulesRef.current = saved.rules;
            setVendorRules(saved.rules);
            persistVendorCategoryRules(saved.rules);
          }
        }
      }

      const changedIds = new Set<string>([txId]);
      let clearedReviewCount =
        target.needsReview && !target.verified && (!updatedTarget.needsReview || updatedTarget.verified)
          ? 1
          : 0;
      const nextTxs = bankTransactionsRef.current.map((t) => {
        if (t.id === txId) return updatedTarget;
        if (t.kind === "deposit" || t.kind === "refund") return t;

        if (applyWide && matchesBankMerchant(t, target.merchant, customMatch)) {
          changedIds.add(t.id);
          const nextRow = {
            ...t,
            ...effectivePatch,
            updatedAt: Math.max((t.updatedAt ?? 0) + 1, now),
          };
          if (t.needsReview && !t.verified && (!nextRow.needsReview || nextRow.verified)) {
            clearedReviewCount += 1;
          }
          return nextRow;
        }

        if (
          shouldLearn &&
          vendorKey &&
          !isGenericCheck &&
          t.kind === "expense" &&
          normalizeVendorKey(t.merchant) === vendorKey
        ) {
          changedIds.add(t.id);
          return {
            ...t,
            category: updatedTarget.category,
            scheduleCLine: updatedTarget.scheduleCLine,
            updatedAt: Math.max((t.updatedAt ?? 0) + 1, now),
          };
        }
        return t;
      });

      bankTransactionsRef.current = nextTxs;
      setBankTransactions(nextTxs);
      if (applyWide || (shouldLearn && changedIds.size > 1)) {
        const reviewNote =
          clearedReviewCount > 0 ? ` · cleared ${clearedReviewCount} from Needs Review` : "";
        setBankParseStatusText(
          `Updated ${changedIds.size} charge${changedIds.size === 1 ? "" : "s"} matching "${learnedLabel}"${reviewNote}${shouldLearn ? " and saved auto-rule for future statements." : "."}`
        );
        setBankParseError(null);
      }
      schedulePersistenceSync(250);
      const uid = firebaseUidRef.current;
      if (uid) {
        void syncBankDataToFirestore(uid, {
          bankTransactions: nextTxs.filter((t) => changedIds.has(t.id)),
        }).catch(() => {});
      }
    },
    [schedulePersistenceSync]
  );

  const handleBulkUpdateBankTransactions = useCallback(
    (
      txIds: string[],
      patch: Partial<BankTransaction>,
      options?: {
        learnVendorRule?: boolean;
        applyToMatchingMerchants?: boolean;
        merchantMatchText?: string;
        clearNeedsReview?: boolean;
      }
    ) => {
      if (txIds.length === 0) return;
      const idSet = new Set(txIds);
      const now = Date.now();
      const effectivePatch: Partial<BankTransaction> = options?.clearNeedsReview
        ? { ...patch, needsReview: false, reviewReason: null }
        : patch;

      const selectedTxs = bankTransactionsRef.current.filter((t) => idSet.has(t.id));
      const applyWide = Boolean(options?.applyToMatchingMerchants);
      const customMatch = options?.merchantMatchText?.trim() || "";

      // Collect non-generic merchant names from the selection for merchant-wide apply & rule learning
      const targetMerchants = new Map<string, string>();
      if (applyWide || options?.learnVendorRule) {
        if (customMatch.length >= 3 && !isGenericCheckMerchantLabel(customMatch)) {
          const k = normalizeVendorKey(customMatch);
          if (k) targetMerchants.set(k, customMatch);
        } else {
          for (const t of selectedTxs) {
            if (t.kind === "deposit" || t.kind === "refund") continue;
            if (isCheckBankTx(t)) continue;
            const k = normalizeVendorKey(t.merchant);
            if (k && k.length >= 2 && !targetMerchants.has(k)) {
              targetMerchants.set(k, t.merchant);
            }
          }
        }
      }

      const shouldLearn =
        Boolean(options?.learnVendorRule || applyWide) &&
        targetMerchants.size > 0 &&
        (effectivePatch.category !== undefined || effectivePatch.scheduleCLine !== undefined);

      if (shouldLearn) {
        let nextRules = vendorRulesRef.current;
        for (const [, label] of targetMerchants) {
          const sampleTx = selectedTxs.find(
            (t) =>
              customMatch.length >= 3 ||
              normalizeVendorKey(t.merchant) === normalizeVendorKey(label)
          );
          const nextCat = effectivePatch.category ?? sampleTx?.category ?? "Other";
          const nextLine = effectivePatch.scheduleCLine ?? sampleTx?.scheduleCLine;
          const saved = upsertVendorCategoryRule(nextRules, label, nextCat, nextLine);
          if (saved) nextRules = saved.rules;
        }
        vendorRulesRef.current = nextRules;
        setVendorRules(nextRules);
        persistVendorCategoryRules(nextRules);
      }

      const changedIds = new Set<string>();
      let clearedReviewCount = 0;
      const merchantNames = Array.from(targetMerchants.values());
      const nextTxs = bankTransactionsRef.current.map((t) => {
        const directlySelected = idSet.has(t.id);
        const matchesWide =
          !directlySelected &&
          applyWide &&
          t.kind !== "deposit" &&
          t.kind !== "refund" &&
          !isCheckBankTx(t) &&
          (customMatch.length >= 3
            ? matchesBankMerchant(t, customMatch, customMatch)
            : merchantNames.some((m) => matchesBankMerchant(t, m)));

        if (!directlySelected && !matchesWide) return t;
        changedIds.add(t.id);
        const nextRow = {
          ...t,
          ...effectivePatch,
          updatedAt: Math.max((t.updatedAt ?? 0) + 1, now),
        };
        if (t.needsReview && !t.verified && (!nextRow.needsReview || nextRow.verified)) {
          clearedReviewCount += 1;
        }
        return nextRow;
      });

      bankTransactionsRef.current = nextTxs;
      setBankTransactions(nextTxs);
      if (applyWide || (shouldLearn && changedIds.size > 0)) {
        const labelSummary =
          merchantNames.length === 1
            ? ` matching "${merchantNames[0]}"`
            : merchantNames.length > 1
              ? ` across ${merchantNames.length} merchants`
              : "";
        const reviewNote =
          clearedReviewCount > 0 ? ` · cleared ${clearedReviewCount} from Needs Review` : "";
        setBankParseStatusText(
          `Updated ${changedIds.size} charge${changedIds.size === 1 ? "" : "s"}${labelSummary}${reviewNote}${shouldLearn ? " and saved auto-rule(s) for future statements." : "."}`
        );
        setBankParseError(null);
      }
      schedulePersistenceSync(250);
      const uid = firebaseUidRef.current;
      if (uid && changedIds.size > 0) {
        void syncBankDataToFirestore(uid, {
          bankTransactions: nextTxs.filter((t) => changedIds.has(t.id)),
        }).catch(() => {});
      }
    },
    [schedulePersistenceSync]
  );

  const handleDeleteBankStatements = useCallback(
    (statementIds: string[]) => {
      const uniqueIds = Array.from(new Set(statementIds.filter(Boolean)));
      if (uniqueIds.length === 0) return;
      const idSet = new Set(uniqueIds);
      for (const id of uniqueIds) {
        pendingDeletedStatementIdsRef.current.add(id);
      }
      const removedTxIds = bankTransactionsRef.current
        .filter((t) => idSet.has(t.statementId))
        .map((t) => t.id);
      for (const id of removedTxIds) {
        pendingDeletedBankTxIdsRef.current.add(id);
      }
      const nextStmts = bankStatementsRef.current.filter((s) => !idSet.has(s.id));
      const nextTxs = bankTransactionsRef.current.filter(
        (t) => !idSet.has(t.statementId)
      );
      bankStatementsRef.current = nextStmts;
      bankTransactionsRef.current = nextTxs;
      setBankStatements(nextStmts);
      setBankTransactions(nextTxs);
      setBankParseStatusText(
        `Deleted ${uniqueIds.length} statement${uniqueIds.length === 1 ? "" : "s"} and ${removedTxIds.length} linked line item${removedTxIds.length === 1 ? "" : "s"}.`
      );
      setBankParseError(null);
      void flushPersistNow();
      const uid = firebaseUidRef.current;
      if (uid) {
        void deleteStatementsCascadeInFirestore(uid, uniqueIds, removedTxIds).catch(
          () => {}
        );
      }
    },
    [flushPersistNow]
  );

  const handleDeleteBankStatement = useCallback(
    (statementId: string) => {
      handleDeleteBankStatements([statementId]);
    },
    [handleDeleteBankStatements]
  );

  const handleRepairMisreadDebits = useCallback(() => {
    const res = repairMiscategorizedBankTransactions(
      bankTransactionsRef.current,
      checkAmountRulesRef.current,
      vendorRulesRef.current
    );
    if (res.changedIds.size === 0) return;
    bankTransactionsRef.current = res.transactions;
    setBankTransactions(res.transactions);
    setBankParseStatusText(
      `Fixed ${res.repairedCount} misread debit/withdrawal row(s)${res.ruleAppliedCount > 0 ? ` and applied ${res.ruleAppliedCount} check amount rule(s)` : ""}.`
    );
    setBankParseError(null);
    void flushPersistNow();
    const uid = firebaseUidRef.current;
    if (uid) {
      const changed = res.transactions.filter((t) => res.changedIds.has(t.id));
      void syncBankDataToFirestore(uid, { bankTransactions: changed }).catch(() => {});
    }
  }, [flushPersistNow]);

  const handleUpsertCheckAmountRule = useCallback(
    (ruleInput: Omit<CheckAmountRule, "id" | "updatedAt"> & { id?: string }) => {
      const now = Date.now();
      const id =
        ruleInput.id ||
        `chkrule_${ruleInput.amountCents}_${ruleInput.matchType}`;
      pendingDeletedCheckRuleIdsRef.current.delete(id);
      const savedRule: CheckAmountRule = {
        ...ruleInput,
        id,
        updatedAt: now,
      };
      const nextRules = [
        ...checkAmountRulesRef.current.filter(
          (r) => r.id !== id && !(r.amountCents === savedRule.amountCents && r.matchType === savedRule.matchType)
        ),
        savedRule,
      ].sort((a, b) => a.amountCents - b.amountCents);
      checkAmountRulesRef.current = nextRules;
      setCheckAmountRules(nextRules);

      const applied = applyCheckAmountRules(bankTransactionsRef.current, nextRules);
      bankTransactionsRef.current = applied.transactions;
      setBankTransactions(applied.transactions);
      void flushPersistNow();

      const uid = firebaseUidRef.current;
      if (uid) {
        void syncBankDataToFirestore(uid, {
          checkAmountRules: [savedRule],
          bankTransactions: applied.changedCount > 0 ? applied.transactions : undefined,
        }).catch(() => {});
      }
    },
    [flushPersistNow]
  );

  const handleDeleteCheckAmountRule = useCallback(
    (ruleId: string) => {
      pendingDeletedCheckRuleIdsRef.current.add(ruleId);
      const nextRules = checkAmountRulesRef.current.filter((r) => r.id !== ruleId);
      checkAmountRulesRef.current = nextRules;
      setCheckAmountRules(nextRules);
      void flushPersistNow();
      const uid = firebaseUidRef.current;
      if (uid) {
        void deleteFirestoreDoc(uid, "checkAmountRules", ruleId).catch(() => {});
      }
    },
    [flushPersistNow]
  );

  const handleApplyAllCheckRules = useCallback(() => {
    const applied = applyCheckAmountRules(
      bankTransactionsRef.current,
      checkAmountRulesRef.current
    );
    if (applied.changedCount === 0) return;
    bankTransactionsRef.current = applied.transactions;
    setBankTransactions(applied.transactions);
    void flushPersistNow();
    const uid = firebaseUidRef.current;
    if (uid) {
      void syncBankDataToFirestore(uid, {
        bankTransactions: applied.transactions,
      }).catch(() => {});
    }
  }, [flushPersistNow]);

  const handleUpsertContractor1099 = useCallback(
    (entryInput: Omit<Contractor1099Expense, "id" | "updatedAt"> & { id?: string }) => {
      const now = Date.now();
      const id =
        entryInput.id ||
        `c1099_${entryInput.year}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      pendingDeletedContractorIdsRef.current.delete(id);
      const saved: Contractor1099Expense = {
        ...entryInput,
        id,
        updatedAt: now,
      };
      const next = [
        ...contractor1099Ref.current.filter((c) => c.id !== id),
        saved,
      ].sort((a, b) => b.year.localeCompare(a.year) || a.contractorName.localeCompare(b.contractorName));
      contractor1099Ref.current = next;
      setContractor1099Expenses(next);
      void flushPersistNow();
      const uid = firebaseUidRef.current;
      if (uid) {
        void syncBankDataToFirestore(uid, {
          contractor1099Expenses: [saved],
        }).catch(() => {});
      }
    },
    [flushPersistNow]
  );

  const handleDeleteContractor1099 = useCallback(
    (entryId: string) => {
      pendingDeletedContractorIdsRef.current.add(entryId);
      const next = contractor1099Ref.current.filter((c) => c.id !== entryId);
      contractor1099Ref.current = next;
      setContractor1099Expenses(next);
      void flushPersistNow();
      const uid = firebaseUidRef.current;
      if (uid) {
        void deleteFirestoreDoc(uid, "contractor1099Expenses", entryId).catch(() => {});
      }
    },
    [flushPersistNow]
  );

  const handleManualDbSync = useCallback(async () => {
    const uid = firebaseUidRef.current;
    if (!uid) return;
    setDbSync((prev) => ({ ...prev, status: "syncing", message: "Syncing to Firestore…" }));
    try {
      const written = await syncBankDataToFirestore(uid, {
        statements: bankStatementsRef.current,
        bankTransactions: bankTransactionsRef.current,
        checkAmountRules: checkAmountRulesRef.current,
        contractor1099Expenses: contractor1099Ref.current,
      });
      setDbSync((prev) => ({
        ...prev,
        status: "synced",
        message: `Synced ${written} record(s) to Firestore`,
        lastSyncedAt: Date.now(),
      }));
    } catch (err) {
      setDbSync((prev) => ({
        ...prev,
        status: "error",
        message: err instanceof Error ? err.message : "Failed to sync to Firestore",
      }));
    }
  }, []);

  const handleSignInDbSync = useCallback(async () => {
    try {
      setDbSync((prev) => ({ ...prev, status: "syncing", message: "Signing in…" }));
      await signInSimpleGoogle();
    } catch (err) {
      setDbSync((prev) => ({
        ...prev,
        status: "error",
        message: err instanceof Error ? err.message : "Sign-in cancelled or failed",
      }));
    }
  }, []);

  // Subscribe to Firebase Auth & hydrate bank data from Firestore on sign-in
  useEffect(() => {
    const unsub = subscribeFirebaseUser((user) => {
      if (!user) {
        firebaseUidRef.current = null;
        setDbSync({ userEmail: null, status: "idle", message: null, lastSyncedAt: null });
        return;
      }
      firebaseUidRef.current = user.uid;
      setDbSync({
        userEmail: user.email || "Google User",
        status: "syncing",
        message: "Loading from Firestore…",
        lastSyncedAt: null,
      });
      void (async () => {
        try {
          await testFirestoreConnection();
          const remote = await loadBankDataFromFirestore(user.uid);
          applyMergedSessionToState(
            {
              version: serverVersionRef.current,
              updatedAt: Date.now(),
              photos: photosRef.current.map(photoToPersistedMeta),
              rows: rowsRef.current,
              vendorRules: vendorRulesRef.current,
              statements: remote.statements,
              bankTransactions: remote.bankTransactions,
              checkAmountRules: remote.checkAmountRules,
              contractor1099Expenses: remote.contractor1099Expenses,
              deletedPhotoIds: Array.from(pendingDeletedPhotoIdsRef.current),
              deletedRowIds: Array.from(pendingDeletedRowIdsRef.current),
              deletedStatementIds: Array.from(pendingDeletedStatementIdsRef.current),
              deletedBankTxIds: Array.from(pendingDeletedBankTxIdsRef.current),
              deletedCheckAmountRuleIds: Array.from(pendingDeletedCheckRuleIdsRef.current),
              deletedContractor1099Ids: Array.from(pendingDeletedContractorIdsRef.current),
            },
            { isRemoteSource: false }
          );

          // Push any local-only records up to Firestore
          const remoteStmtIds = new Set(remote.statements.map((s) => s.id));
          const remoteTxIds = new Set(remote.bankTransactions.map((t) => t.id));
          const remoteRuleIds = new Set(remote.checkAmountRules.map((r) => r.id));
          const remoteC1099Ids = new Set(remote.contractor1099Expenses.map((c) => c.id));
          const pushStmts = bankStatementsRef.current.filter((s) => !remoteStmtIds.has(s.id));
          const pushTxs = bankTransactionsRef.current.filter((t) => !remoteTxIds.has(t.id));
          const pushRules = checkAmountRulesRef.current.filter((r) => !remoteRuleIds.has(r.id));
          const pushC1099 = contractor1099Ref.current.filter((c) => !remoteC1099Ids.has(c.id));
          if (pushStmts.length || pushTxs.length || pushRules.length || pushC1099.length) {
            await syncBankDataToFirestore(user.uid, {
              statements: pushStmts,
              bankTransactions: pushTxs,
              checkAmountRules: pushRules,
              contractor1099Expenses: pushC1099,
            });
          }

          setDbSync({
            userEmail: user.email || "Google User",
            status: "synced",
            message: `Loaded ${remote.bankTransactions.length} bank item(s) & ${remote.contractor1099Expenses.length} 1099 entry(s)`,
            lastSyncedAt: Date.now(),
          });
        } catch (err) {
          setDbSync({
            userEmail: user.email || "Google User",
            status: "error",
            message: err instanceof Error ? err.message : "Firestore sync failed",
            lastSyncedAt: null,
          });
        }
      })();
    });
    return () => unsub();
  }, [applyMergedSessionToState]);

  const handleNewPile = useCallback(() => {
    pipelineRunIdRef.current++;
    pendingQueuedPhotoIdsRef.current.clear();
    if (syncTimeoutRef.current !== null) {
      window.clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = null;
    }
    photosRef.current.forEach((p) => {
      if (p.objectUrl.startsWith("blob:")) {
        URL.revokeObjectURL(p.objectUrl);
      }
    });
    receiptsByPhotoIdRef.current.clear();
    syncedBlobIdsRef.current.clear();
    pendingDeletedPhotoIdsRef.current.clear();
    pendingDeletedRowIdsRef.current.clear();
    pendingDeletedRuleKeysRef.current.clear();
    pendingDeletedStatementIdsRef.current.clear();
    pendingDeletedBankTxIdsRef.current.clear();
    lastSyncedDigestRef.current = computeSyncStateDigest(
      [],
      [],
      vendorRulesRef.current,
      [],
      []
    );
    photosRef.current = [];
    rowsRef.current = [];
    bankStatementsRef.current = [];
    bankTransactionsRef.current = [];
    setPhotos([]);
    setRows([]);
    setBankStatements([]);
    setBankTransactions([]);
    setTotalReceiptsFound(0);
    setRecentDiscoveries([]);
    setFailedBatches([]);
    setParseFallbackNotice(null);
    setParseProgress(null);
    setReadingPhase("idle");
    void clearLocalSessionStorage();
    void clearServerSessionState().then((cleared) => {
      if (cleared) {
        serverVersionRef.current = cleared.version;
      }
    });
  }, []);

  const engineOutput = useMemo(
    () => computeShoeboxEngine(rows, Math.max(1, photos.length)),
    [rows, photos.length]
  );

  return (
    <>
      {screen === "results" ? (
        <ResultsView
          photos={photos}
          computedRows={engineOutput.computedRows}
          merchantTiles={engineOutput.merchantTiles}
          reconciliation={engineOutput.reconciliation}
          readingPhase={readingPhase}
          parseProgress={parseProgress}
          parseFallbackNotice={parseFallbackNotice}
          onDismissParseFallbackNotice={() => setParseFallbackNotice(null)}
          onReparsePhotos={handleReparsePhotos}
          onStopParsing={handleStopParsing}
          onDeletePhotosBatch={handleDeletePhotosBatch}
          onBulkUpdatePhotos={handleBulkUpdatePhotos}
          failedBatches={failedBatches}
          allowAiFallback={allowAiFallback}
          preferredModel={preferredModel}
          tokenMeter={tokenMeter}
          onChangePreferredModel={setPreferredModel}
          onRecordTokenUsage={handleRecordTokenUsage}
          onResetTokenMeter={handleResetTokenMeter}
          onToggleAiFallback={() => setAllowAiFallback((v) => !v)}
          onRetryFailedBatches={handleRetryFailedBatches}
          onSwitchToLocalAndRetry={handleSwitchToLocalAndRetry}
          onUpdateRow={handleUpdateRow}
          onSetRowVerification={handleSetRowVerification}
          onDuplicateReviewAction={handleDuplicateReviewAction}
          onRotatePhoto={handleRotatePhoto}
          onSavePhotoAndVerify={handleSavePhotoAndVerify}
          onUndoCropPhoto={handleUndoCropPhoto}
          undoableCropPhotoIds={undoableCropPhotoIds}
          onKeepOnlyRowOnPhoto={handleKeepOnlyRowOnPhoto}
          onDeduplicatePhotos={handleDeduplicatePhotos}
          onOpenOrCreateRowForPhoto={handleOpenOrCreateRowForPhoto}
          onRecategorizeAll={handleRecategorizeAll}
          vendorRules={vendorRules}
          learnedNotice={learnedNotice}
          onDismissLearnedNotice={() => setLearnedNotice(null)}
          onRevertLearnedNotice={handleRevertLearnedVendorNotice}
          onDeleteVendorRule={handleDeleteVendorRule}
          onDeleteRow={handleDeleteRow}
          onDeletePhoto={handleRemovePhoto}
          onChangeCostCenter={handleChangeCostCenter}
          onAddFiles={handleAddFiles}
          onOpenWorkspaceModal={() => setIsWorkspaceModalOpen(true)}
          onNewPile={handleNewPile}
          initialSaasTab={initialResultsTab}
          bankStatements={bankStatements}
          bankTransactions={bankTransactions}
          checkAmountRules={checkAmountRules}
          contractor1099Expenses={contractor1099Expenses}
          dbSync={dbSync}
          onSignInDbSync={handleSignInDbSync}
          onManualDbSync={handleManualDbSync}
          onRepairMisreadDebits={handleRepairMisreadDebits}
          onUpsertCheckAmountRule={handleUpsertCheckAmountRule}
          onDeleteCheckAmountRule={handleDeleteCheckAmountRule}
          onApplyAllCheckRules={handleApplyAllCheckRules}
          onUpsertContractor1099={handleUpsertContractor1099}
          onDeleteContractor1099={handleDeleteContractor1099}
          isParsingBankStatements={isParsingBankStatements}
          bankParseStatusText={bankParseStatusText}
          bankParseWarnings={bankParseWarnings}
          bankParseError={bankParseError}
          onDismissBankNotice={() => {
            setBankParseStatusText(null);
            setBankParseWarnings([]);
            setBankParseError(null);
          }}
          onUploadBankStatements={handleUploadBankStatements}
          onLoadSampleBankStatement={handleLoadSampleBankStatement}
          onUpdateBankTransaction={handleUpdateBankTransaction}
          onBulkUpdateBankTransactions={handleBulkUpdateBankTransactions}
          onDeleteBankStatement={handleDeleteBankStatement}
          onDeleteBankStatements={handleDeleteBankStatements}
        />
      ) : (
        <LandingView
          photos={photos}
          privacyAccepted={privacyAccepted}
          readingPhase={readingPhase}
          totalReceiptsFound={totalReceiptsFound}
          recentDiscoveries={recentDiscoveries}
          failedBatches={failedBatches}
          connectedEmail={connectedEmail}
          onAddFiles={handleAddFiles}
          onRemovePhoto={handleRemovePhoto}
          onTogglePrivacy={() => setPrivacyAccepted((v) => !v)}
          onStartVisualise={handleStartVisualise}
          onRetryFailedBatches={handleRetryFailedBatches}
          onGoToDashboard={() => {
            setInitialResultsTab("overview");
            setScreen("results");
          }}
          onOpenBankStatements={() => {
            setInitialResultsTab("bank_statements");
            setScreen("results");
          }}
        />
      )}
      {isWorkspaceModalOpen && (
        <WorkspaceSyncModal
          isOpen={isWorkspaceModalOpen}
          onClose={() => setIsWorkspaceModalOpen(false)}
          onIngestFiles={handleIngestWorkspaceFiles}
        />
      )}
    </>
  );
}
