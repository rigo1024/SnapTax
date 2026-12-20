import React, { useMemo, useRef, useState } from "react";
import type {
  BankStatementDoc,
  BankTransaction,
  CheckAmountRule,
  ComputedRow,
  Contractor1099Expense,
  FailedBatchInfo,
  MerchantTileData,
  ReceiptCategory,
  ReceiptRow,
  ReconciliationResult,
  UploadedPhoto,
} from "../types";
import {
  ALL_RECEIPT_CATEGORIES,
  SCHEDULE_C_SECTIONS,
  getScheduleCSectionInfo,
  resolveScheduleCLine,
  type VendorCategoryRuleMap,
} from "../utils/categorizer";
import type { LearnedVendorNotice } from "../App";
import {
  computeBoxOverlapRatio,
  formatCurrencyAmount,
  formatDisplayDate,
  getDuplicateClassificationLabel,
} from "../utils/engine";
import type {
  FreeGeminiModel,
  TokenMeterState,
  TokenUsageDelta,
} from "../utils/tokenMeter";
import { AiSettingsPanel } from "./AiSettingsPanel";
import {
  DuplicateReviewModal,
  type DuplicateReviewAction,
} from "./DuplicateReviewModal";
import type { ReadingPhase } from "./LandingView";
import { ProofPanel } from "./ProofPanel";
import { ReceiptPreviewModal } from "./ReceiptPreviewModal";
import { SaaSOverview } from "./SaaSOverview";
import { BankStatementsView, type DbSyncStatus } from "./BankStatementsView";
import { ScheduleCFormModal } from "./ScheduleCFormModal";
import { TaxReportModal } from "./TaxReportModal";

interface ResultsViewProps {
  photos: UploadedPhoto[];
  computedRows: ComputedRow[];
  merchantTiles: MerchantTileData[];
  reconciliation: ReconciliationResult;
  readingPhase?: ReadingPhase;
  parseProgress?: { completed: number; total: number; mode: "ai" | "local" } | null;
  parseFallbackNotice?: string | null;
  onDismissParseFallbackNotice?: () => void;
  onReparsePhotos?: (photoIds: string[], options?: { forceAi?: boolean }) => void;
  onStopParsing?: () => void;
  onDeletePhotosBatch?: (photoIds: string[]) => void;
  onBulkUpdatePhotos?: (
    photoIds: string[],
    updates: {
      checked?: boolean;
      verified?: boolean;
      markForReview?: boolean;
      category?: ReceiptCategory;
      schedule_c_line?: number;
    }
  ) => Promise<{ updatedCount: number; persisted: boolean }>;
  onSetRowVerification?: (
    rowNumber: number,
    mode: "verify" | "unverify" | "manual_review",
    reason?: string
  ) => Promise<{ ok: boolean; message: string }>;
  onDuplicateReviewAction?: (
    action: DuplicateReviewAction,
    primaryRowId: string,
    candidateRowId: string
  ) => Promise<{ ok: boolean; message: string }>;
  failedBatches?: FailedBatchInfo[];
  allowAiFallback?: boolean;
  preferredModel?: FreeGeminiModel;
  tokenMeter?: TokenMeterState;
  onChangePreferredModel?: (model: FreeGeminiModel) => void;
  onRecordTokenUsage?: (
    delta: TokenUsageDelta,
    modelUsed?: string | null,
    latencyMs?: number | null
  ) => void;
  onResetTokenMeter?: () => void;
  onToggleAiFallback?: () => void;
  onRetryFailedBatches?: () => void;
  onSwitchToLocalAndRetry?: () => void;
  onUpdateRow: (
    rowNumber: number,
    updater: (prev: ReceiptRow) => ReceiptRow
  ) => void;
  onRotatePhoto?: (photoId: string, deltaDeg: 90 | -90) => void;
  onSavePhotoAndVerify?: (
    photoId: string,
    options?: {
      rowNumber?: number;
      markVerified?: boolean;
      markAllRowsOnPhoto?: boolean;
      cropBox?: [number, number, number, number] | null;
    }
  ) => Promise<boolean>;
  onUndoCropPhoto?: (photoId: string) => Promise<boolean>;
  undoableCropPhotoIds?: string[];
  onKeepOnlyRowOnPhoto?: (
    photoId: string,
    keepRowNumber?: number
  ) => Promise<{ excludedCount: number; persisted: boolean }>;
  onDeduplicatePhotos?: (
    photoIds: string[]
  ) => Promise<{ excludedCount: number; persisted: boolean }>;
  onOpenOrCreateRowForPhoto?: (photoId: string) => number | null;
  onRecategorizeAll?: () => void;
  vendorRules?: VendorCategoryRuleMap;
  learnedNotice?: LearnedVendorNotice | null;
  onDismissLearnedNotice?: () => void;
  onRevertLearnedNotice?: () => void;
  onDeleteVendorRule?: (vendorKey: string) => void;
  onDeleteRow?: (rowId: string) => void;
  onDeletePhoto?: (photoId: string) => void;
  onChangeCostCenter?: (rowId: string, newCostCenter: string) => void;
  onAddFiles?: (files: FileList | File[]) => void;
  onOpenWorkspaceModal?: () => void;
  onNewPile: () => void;
  // Bank statements props
  initialSaasTab?: "overview" | "receipts" | "categories" | "bank_statements" | "ai_settings";
  bankStatements?: BankStatementDoc[];
  bankTransactions?: BankTransaction[];
  checkAmountRules?: CheckAmountRule[];
  contractor1099Expenses?: Contractor1099Expense[];
  dbSync?: DbSyncStatus;
  onSignInDbSync?: () => Promise<void>;
  onManualDbSync?: () => Promise<void>;
  onRepairMisreadDebits?: () => void;
  onUpsertCheckAmountRule?: (
    rule: Omit<CheckAmountRule, "id" | "updatedAt"> & { id?: string }
  ) => void;
  onDeleteCheckAmountRule?: (ruleId: string) => void;
  onApplyAllCheckRules?: () => void;
  onUpsertContractor1099?: (
    entry: Omit<Contractor1099Expense, "id" | "updatedAt"> & { id?: string }
  ) => void;
  onDeleteContractor1099?: (entryId: string) => void;
  isParsingBankStatements?: boolean;
  bankParseStatusText?: string | null;
  bankParseWarnings?: string[];
  bankParseError?: string | null;
  onDismissBankNotice?: () => void;
  onUploadBankStatements?: (files: FileList | File[]) => Promise<void>;
  onLoadSampleBankStatement?: () => Promise<void>;
  onUpdateBankTransaction?: (
    txId: string,
    patch: Partial<BankTransaction>,
    options?: {
      learnVendorRule?: boolean;
      applyToMatchingMerchants?: boolean;
      merchantMatchText?: string;
      clearNeedsReview?: boolean;
    }
  ) => void;
  onBulkUpdateBankTransactions?: (
    txIds: string[],
    patch: Partial<BankTransaction>,
    options?: {
      learnVendorRule?: boolean;
      applyToMatchingMerchants?: boolean;
      merchantMatchText?: string;
      clearNeedsReview?: boolean;
    }
  ) => void;
  onDeleteBankStatement?: (statementId: string) => void;
  onDeleteBankStatements?: (statementIds: string[]) => void;
}

const CATEGORIES: ReceiptCategory[] = ALL_RECEIPT_CATEGORIES;

function getParseMethodLabel(method?: string): string {
  if (method === "local_pdf") return "Local PDF (0 AI)";
  if (method === "local_ocr") return "Local OCR (0 AI)";
  if (method === "ai_fallback") return "Gemini Free Tier";
  return "Local";
}

const GalleryImageThumb: React.FC<{ photo: UploadedPhoto }> = ({ photo }) => {
  const [fallbackBase64, setFallbackBase64] = useState(false);
  const src =
    !fallbackBase64 && photo.objectUrl
      ? photo.objectUrl
      : photo.base64Data
      ? `data:${photo.mimeType || "image/jpeg"};base64,${photo.base64Data}`
      : "";
  const rotation = (((photo.rotation ?? 0) % 360) + 360) % 360;

  if (!src) {
    return (
      <div className="flex flex-col items-center justify-center text-[#006EFF]/60 px-2 text-center">
        <span className="text-[12px] font-medium">Receipt #{photo.globalIndex}</span>
        <span className="text-[11px] truncate max-w-full mt-0.5">{photo.displayName}</span>
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={photo.displayName}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => {
        if (!fallbackBase64 && photo.base64Data) {
          setFallbackBase64(true);
        }
      }}
      style={rotation ? { transform: `rotate(${rotation}deg)` } : undefined}
      className="w-full h-full object-cover group-hover:scale-105 transition duration-200"
    />
  );
};

export const ResultsView: React.FC<ResultsViewProps> = ({
  photos,
  computedRows,
  reconciliation,
  readingPhase = "idle",
  parseProgress = null,
  parseFallbackNotice = null,
  onDismissParseFallbackNotice,
  onReparsePhotos,
  onStopParsing,
  onDeletePhotosBatch,
  onBulkUpdatePhotos,
  onSetRowVerification,
  onDuplicateReviewAction,
  failedBatches = [],
  allowAiFallback = true,
  preferredModel = "gemini-3.5-flash-lite",
  tokenMeter,
  onChangePreferredModel,
  onRecordTokenUsage,
  onResetTokenMeter,
  onToggleAiFallback,
  onRetryFailedBatches,
  onSwitchToLocalAndRetry,
  onUpdateRow,
  onRotatePhoto,
  onSavePhotoAndVerify,
  onUndoCropPhoto,
  undoableCropPhotoIds = [],
  onKeepOnlyRowOnPhoto,
  onDeduplicatePhotos,
  onOpenOrCreateRowForPhoto,
  onRecategorizeAll,
  vendorRules = {},
  learnedNotice = null,
  onDismissLearnedNotice,
  onRevertLearnedNotice,
  onDeleteVendorRule,
  onDeleteRow,
  onDeletePhoto,
  onAddFiles,
  onNewPile,
  initialSaasTab = "overview",
  bankStatements = [],
  bankTransactions = [],
  checkAmountRules = [],
  contractor1099Expenses = [],
  dbSync,
  onSignInDbSync,
  onManualDbSync,
  onRepairMisreadDebits,
  onUpsertCheckAmountRule,
  onDeleteCheckAmountRule,
  onApplyAllCheckRules,
  onUpsertContractor1099,
  onDeleteContractor1099,
  isParsingBankStatements = false,
  bankParseStatusText = null,
  bankParseWarnings = [],
  bankParseError = null,
  onDismissBankNotice,
  onUploadBankStatements,
  onLoadSampleBankStatement,
  onUpdateBankTransaction,
  onBulkUpdateBankTransactions,
  onDeleteBankStatement,
  onDeleteBankStatements,
}) => {
  const addFilesInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const [activeSaasTab, setActiveSaasTab] = useState<
    "overview" | "receipts" | "categories" | "bank_statements" | "schedule_c" | "reports" | "ai_settings"
  >(initialSaasTab);
  const [receiptsViewMode, setReceiptsViewMode] = useState<"gallery" | "table">(
    "gallery"
  );
  const [receiptsFilter, setReceiptsFilter] = useState<
    | "all"
    | "needs_check"
    | "duplicates_review"
    | "excluded_restorable"
    | "verified"
    | "parsing_unparsed"
  >("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [sectionFilter, setSectionFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [selectedTaxYear, setSelectedTaxYear] = useState<string>("all");
  const [isTaxReportModalOpen, setIsTaxReportModalOpen] = useState(false);
  const [isScheduleCModalOpen, setIsScheduleCModalOpen] = useState(false);
  const [selectedRowNumber, setSelectedRowNumber] = useState<number | null>(null);
  const [previewPhotoId, setPreviewPhotoId] = useState<string | null>(null);
  const [comparePair, setComparePair] = useState<{
    primaryId: string;
    candidateId: string;
  } | null>(null);
  const [confirmDeleteRowId, setConfirmDeleteRowId] = useState<string | null>(null);
  const [confirmDeletePhotoId, setConfirmDeletePhotoId] = useState<string | null>(null);
  const [confirmClearPile, setConfirmClearPile] = useState<boolean>(false);
  const [selectedPhotoIds, setSelectedPhotoIds] = useState<Set<string>>(
    () => new Set()
  );
  const [confirmDeleteSelected, setConfirmDeleteSelected] = useState<boolean>(false);
  const [bulkCategory, setBulkCategory] = useState<string>("");
  const [bulkScheduleCLine, setBulkScheduleCLine] = useState<string>("");
  const [bulkActionNotice, setBulkActionNotice] = useState<string | null>(null);
  const [bulkNoticeIsError, setBulkNoticeIsError] = useState<boolean>(false);
  const [isPersistingAction, setIsPersistingAction] = useState<boolean>(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  const showActionNotice = (message: string, isError = false) => {
    setBulkActionNotice(message);
    setBulkNoticeIsError(isError);
  };

  const isReading = readingPhase !== "idle";

  // Filter rows for the selected tax year (or show all)
  const filteredRows = useMemo(() => {
    if (selectedTaxYear === "all") return computedRows;
    return computedRows.filter((r) => {
      if (!r.date) return false;
      return r.date.startsWith(selectedTaxYear);
    });
  }, [computedRows, selectedTaxYear]);

  const handleInspectPhoto = (photo: UploadedPhoto) => {
    const matchedRowsForPhoto = computedRows.filter((r) =>
      r.source_photo_id
        ? r.source_photo_id === photo.id
        : r.photo_index === photo.globalIndex
    );
    const matched =
      matchedRowsForPhoto.find((r) => !r.excluded) ?? matchedRowsForPhoto[0];
    if (matched) {
      setSelectedRowNumber(matched.row);
      return;
    }
    if (onOpenOrCreateRowForPhoto) {
      const createdRowNum = onOpenOrCreateRowForPhoto(photo.id);
      if (createdRowNum !== null) {
        setSelectedRowNumber(createdRowNum);
        return;
      }
    }
    setPreviewPhotoId(photo.id);
  };

  // Build ordered list of ACTIVE unresolved duplicate pairs (linear per photo, never quadratic, and never includes already-excluded rows)
  const { duplicatePairs, excludedRestorePairs } = useMemo(() => {
    const activePairs: Array<{ primaryId: string; candidateId: string }> = [];
    const seenActiveKeys = new Set<string>();
    const restorePairs: Array<{ primaryId: string; candidateId: string }> = [];
    const seenRestoreKeys = new Set<string>();

    const rowById = new Map<string, ComputedRow>();
    const rowByNum = new Map<number, ComputedRow>();
    const activeByPhoto = new Map<string, ComputedRow[]>();
    for (const r of computedRows) {
      rowById.set(r.id, r);
      rowByNum.set(r.row, r);
      if (!r.excluded) {
        const k = r.source_photo_id || `idx_${r.photo_index}`;
        const list = activeByPhoto.get(k) || [];
        list.push(r);
        activeByPhoto.set(k, list);
      }
    }

    const pushActivePair = (aId: string, bId: string) => {
      if (aId === bId) return;
      const a = rowById.get(aId);
      const b = rowById.get(bId);
      if (!a || !b || a.excluded || b.excluded) return;
      const key = aId < bId ? `${aId}::${bId}` : `${bId}::${aId}`;
      if (seenActiveKeys.has(key)) return;
      seenActiveKeys.add(key);
      activePairs.push({ primaryId: aId, candidateId: bId });
    };

    const pushRestorePair = (primaryId: string, excludedId: string) => {
      if (primaryId === excludedId) return;
      const key = `${primaryId}::${excludedId}`;
      if (seenRestoreKeys.has(key)) return;
      seenRestoreKeys.add(key);
      restorePairs.push({ primaryId, candidateId: excludedId });
    };

    // 1. Engine-detected active duplicates
    for (const r of computedRows) {
      if (r.excluded) {
        // Build restore comparison pair against its active primary (or active sibling on same photo)
        const linkedPrimary =
          (r.duplicate_of_id ? rowById.get(r.duplicate_of_id) : undefined) ??
          (r.duplicate_of !== null && r.duplicate_of !== undefined
            ? rowByNum.get(r.duplicate_of)
            : undefined);
        if (linkedPrimary && linkedPrimary.id !== r.id) {
          pushRestorePair(linkedPrimary.id, r.id);
        } else {
          const photoKey = r.source_photo_id || `idx_${r.photo_index}`;
          const activeSibling = (activeByPhoto.get(photoKey) || [])[0];
          if (activeSibling && activeSibling.id !== r.id) {
            pushRestorePair(activeSibling.id, r.id);
          }
        }
        continue;
      }

      if (r.duplicate_of_id && rowById.has(r.duplicate_of_id)) {
        pushActivePair(r.duplicate_of_id, r.id);
      } else if (
        r.duplicate_of !== null &&
        r.duplicate_of !== undefined &&
        rowByNum.has(r.duplicate_of)
      ) {
        pushActivePair(rowByNum.get(r.duplicate_of)!.id, r.id);
      }
    }

    // 2. Overlapping active rows on the SAME photo — pair linearly against 1 primary active row (K-1 pairs, not K*(K-1)/2)
    for (const group of activeByPhoto.values()) {
      if (group.length < 2) continue;
      const ordered = [...group].sort((a, b) => a.row - b.row);
      const primary = ordered[0];
      for (let i = 1; i < ordered.length; i++) {
        const candidate = ordered[i];
        const suppressed =
          (primary.not_duplicate_of_ids || []).includes(candidate.id) ||
          (candidate.not_duplicate_of_ids || []).includes(primary.id);
        if (suppressed) continue;
        const overlap = computeBoxOverlapRatio(primary.box_2d, candidate.box_2d);
        if (overlap >= 0.15) {
          pushActivePair(primary.id, candidate.id);
        }
      }
    }

    return { duplicatePairs: activePairs, excludedRestorePairs: restorePairs };
  }, [computedRows]);

  // Unified gallery entries over ALL imported photos (parsed, parsing, idle, or errored)
  const allGalleryItems = useMemo(() => {
    const rowById = new Map<string, ComputedRow>();
    const rowByNum = new Map<number, ComputedRow>();
    for (const r of computedRows) {
      rowById.set(r.id, r);
      rowByNum.set(r.row, r);
    }

    return photos.map((photo) => {
      const matchedAll = computedRows.filter((r) =>
        r.source_photo_id
          ? r.source_photo_id === photo.id
          : r.photo_index === photo.globalIndex
      );
      const matchedForYear =
        selectedTaxYear === "all"
          ? matchedAll
          : matchedAll.filter(
              (r) => !r.date || r.date.startsWith(selectedTaxYear)
            );
      const activeRowsForYear = matchedForYear.filter((r) => !r.excluded);
      const excludedRowsForYear = matchedForYear.filter((r) => r.excluded);
      const activeEntryCount = activeRowsForYear.length;
      const hasDuplicateFlag = activeRowsForYear.some(
        (r) =>
          Boolean(r.duplicate_of) ||
          Boolean(r.duplicate_of_id) ||
          r.all_flags.some(
            (f) =>
              f.type === "possible_duplicate" ||
              f.type === "cross_source_duplicate"
          )
      );
      const hasCrossPhotoDuplicate = activeRowsForYear.some((r) => {
        const target =
          (r.duplicate_of_id ? rowById.get(r.duplicate_of_id) : undefined) ??
          (r.duplicate_of !== null && r.duplicate_of !== undefined
            ? rowByNum.get(r.duplicate_of)
            : undefined);
        if (!target || target.excluded) return false;
        const targetPhotoId = target.source_photo_id;
        return targetPhotoId
          ? targetPhotoId !== photo.id
          : target.photo_index !== photo.globalIndex;
      });
      const hasExcludedRows = excludedRowsForYear.length > 0;
      let hasOverlappingMultiEntry = false;
      if (activeRowsForYear.length > 1) {
        for (let i = 0; i < activeRowsForYear.length && !hasOverlappingMultiEntry; i++) {
          for (let j = i + 1; j < activeRowsForYear.length; j++) {
            const a = activeRowsForYear[i];
            const b = activeRowsForYear[j];
            const suppressed =
              (a.not_duplicate_of_ids || []).includes(b.id) ||
              (b.not_duplicate_of_ids || []).includes(a.id);
            if (!suppressed && computeBoxOverlapRatio(a.box_2d, b.box_2d) >= 0.15) {
              hasOverlappingMultiEntry = true;
              break;
            }
          }
        }
      }
      // Only ACTIVE unresolved duplicates belong in Duplicates / Review (already-excluded rows live in Excluded / Restorable)
      const needsDuplicateReview = hasDuplicateFlag || hasOverlappingMultiEntry;
      const activeRowIds = new Set(activeRowsForYear.map((r) => r.id));
      const excludedRowIds = new Set(excludedRowsForYear.map((r) => r.id));
      const firstComparePair =
        duplicatePairs.find(
          (p) => activeRowIds.has(p.primaryId) || activeRowIds.has(p.candidateId)
        ) ?? null;
      const firstExcludedPair =
        excludedRestorePairs.find((p) => excludedRowIds.has(p.candidateId)) ?? null;

      const isUnparsed = matchedAll.length === 0;
      const isParsing = photo.status === "reading";
      const isError = photo.status === "error";
      const needsCheck = activeRowsForYear.some(
        (r) => r.needs_check || !r.is_verified
      );
      const isVerified =
        !isUnparsed &&
        activeRowsForYear.length > 0 &&
        activeRowsForYear.every((r) => r.is_verified);
      const hasManualReviewOverride = activeRowsForYear.some(
        (r) => r.manual_review_override
      );
      const photoTotal = activeRowsForYear.reduce(
        (acc, r) =>
          acc +
          (r.converted_main_total !== null
            ? r.converted_main_total
            : r.code_calculated_total || 0),
        0
      );
      return {
        photo,
        matchedAll,
        matchedForYear,
        activeRowsForYear,
        excludedRowsForYear,
        activeEntryCount,
        hasDuplicateFlag,
        hasCrossPhotoDuplicate,
        hasOverlappingMultiEntry,
        hasExcludedRows,
        needsDuplicateReview,
        firstComparePair,
        firstExcludedPair,
        primaryRow: activeRowsForYear[0] ?? matchedForYear[0] ?? matchedAll[0] ?? null,
        isUnparsed,
        isParsing,
        isError,
        needsCheck,
        isVerified,
        hasManualReviewOverride,
        photoTotal,
      };
    });
  }, [photos, computedRows, selectedTaxYear, duplicatePairs, excludedRestorePairs]);

  const filteredGalleryItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allGalleryItems.filter((item) => {
      // Respect tax year filter for parsed photos; keep parsing/unparsed visible in "all" or "parsing_unparsed"
      if (
        selectedTaxYear !== "all" &&
        !item.isUnparsed &&
        item.matchedForYear.length === 0
      ) {
        return false;
      }

      if (receiptsFilter === "needs_check" && !item.needsCheck) {
        return false;
      }
      if (receiptsFilter === "duplicates_review" && !item.needsDuplicateReview) {
        return false;
      }
      if (receiptsFilter === "excluded_restorable" && !item.hasExcludedRows) {
        return false;
      }
      if (receiptsFilter === "verified" && !item.isVerified) {
        return false;
      }
      if (
        receiptsFilter === "parsing_unparsed" &&
        !item.isParsing &&
        !item.isUnparsed &&
        !item.isError
      ) {
        return false;
      }

      if (categoryFilter !== "all") {
        const hasCat = item.matchedForYear.some(
          (r) => r.category === categoryFilter
        );
        if (!hasCat) return false;
      }

      if (sectionFilter !== "all") {
        const targetLine = Number(sectionFilter);
        const hasSec = item.matchedForYear.some(
          (r) =>
            resolveScheduleCLine(r.schedule_c_line, r.merchant, r.category) ===
            targetLine
        );
        if (!hasSec) return false;
      }

      if (q) {
        const haystack = [
          `#${item.photo.globalIndex}`,
          item.photo.displayName,
          item.photo.name,
          ...item.matchedAll.map((r) => r.merchant || ""),
          ...item.matchedAll.map((r) => r.category),
          ...item.matchedAll.map((r) => {
            const sec = getScheduleCSectionInfo(
              resolveScheduleCLine(r.schedule_c_line, r.merchant, r.category)
            );
            return `${sec.line} ${sec.name}`;
          }),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }

      return true;
    });
  }, [
    allGalleryItems,
    selectedTaxYear,
    receiptsFilter,
    categoryFilter,
    sectionFilter,
    searchQuery,
  ]);

  const unparsedOrParsingPhotos = useMemo(
    () =>
      allGalleryItems.filter(
        (item) => item.isParsing || item.isUnparsed || item.isError
      ),
    [allGalleryItems]
  );

  const needsCheckPhotosCount = useMemo(
    () => allGalleryItems.filter((item) => item.needsCheck).length,
    [allGalleryItems]
  );

  const duplicateReviewPhotos = useMemo(
    () => allGalleryItems.filter((item) => item.needsDuplicateReview),
    [allGalleryItems]
  );

  const duplicateReviewPhotosCount = duplicateReviewPhotos.length;

  const excludedPhotosCount = useMemo(
    () => allGalleryItems.filter((item) => item.hasExcludedRows).length,
    [allGalleryItems]
  );

  const crossPhotoDuplicatePhotosCount = useMemo(
    () => allGalleryItems.filter((item) => item.hasCrossPhotoDuplicate).length,
    [allGalleryItems]
  );

  const multiEntryDuplicatePhotoIds = useMemo(
    () =>
      allGalleryItems
        .filter((item) => item.hasOverlappingMultiEntry)
        .map((item) => item.photo.id),
    [allGalleryItems]
  );

  const verifiedPhotosCount = useMemo(
    () => allGalleryItems.filter((item) => item.isVerified).length,
    [allGalleryItems]
  );

  const activeSelectedIds = useMemo(() => {
    if (selectedPhotoIds.size === 0) return [] as string[];
    const existing = new Set(photos.map((p) => p.id));
    return Array.from(selectedPhotoIds).filter((id) => existing.has(id));
  }, [selectedPhotoIds, photos]);

  const selectedParsedIds = useMemo(() => {
    if (activeSelectedIds.length === 0) return [] as string[];
    const parsedPhotoIdSet = new Set(
      allGalleryItems.filter((item) => !item.isUnparsed).map((item) => item.photo.id)
    );
    return activeSelectedIds.filter((id) => parsedPhotoIdSet.has(id));
  }, [activeSelectedIds, allGalleryItems]);

  const selectedMultiEntryIds = useMemo(() => {
    if (activeSelectedIds.length === 0) return [] as string[];
    const multiSet = new Set(multiEntryDuplicatePhotoIds);
    return activeSelectedIds.filter((id) => multiSet.has(id));
  }, [activeSelectedIds, multiEntryDuplicatePhotoIds]);

  const selectedHasVerified = useMemo(() => {
    if (selectedParsedIds.length === 0) return false;
    const selSet = new Set(selectedParsedIds);
    return allGalleryItems.some((item) => selSet.has(item.photo.id) && item.isVerified);
  }, [selectedParsedIds, allGalleryItems]);

  const visiblePhotoIds = useMemo(
    () => filteredGalleryItems.map((item) => item.photo.id),
    [filteredGalleryItems]
  );

  const allVisibleSelected = useMemo(
    () =>
      visiblePhotoIds.length > 0 &&
      visiblePhotoIds.every((id) => selectedPhotoIds.has(id)),
    [visiblePhotoIds, selectedPhotoIds]
  );

  const toggleSelectPhoto = (photoId: string) => {
    setConfirmDeleteSelected(false);
    setSelectedPhotoIds((prev) => {
      const next = new Set(prev);
      if (next.has(photoId)) {
        next.delete(photoId);
      } else {
        next.add(photoId);
      }
      return next;
    });
  };

  const handleToggleSelectAllVisible = () => {
    setConfirmDeleteSelected(false);
    if (allVisibleSelected) {
      setSelectedPhotoIds((prev) => {
        const next = new Set(prev);
        for (const id of visiblePhotoIds) next.delete(id);
        return next;
      });
    } else {
      setSelectedPhotoIds(new Set(visiblePhotoIds));
    }
  };

  const handleSelectNeedsCheck = () => {
    setConfirmDeleteSelected(false);
    setSelectedPhotoIds(
      new Set(
        allGalleryItems
          .filter((item) => item.needsCheck)
          .map((item) => item.photo.id)
      )
    );
  };

  const handleSelectDuplicates = () => {
    setConfirmDeleteSelected(false);
    setSelectedPhotoIds(
      new Set(duplicateReviewPhotos.map((item) => item.photo.id))
    );
  };

  const handleSelectUnparsed = () => {
    setConfirmDeleteSelected(false);
    setSelectedPhotoIds(
      new Set(unparsedOrParsingPhotos.map((item) => item.photo.id))
    );
  };

  const handleClearSelection = () => {
    setConfirmDeleteSelected(false);
    setBulkCategory("");
    setBulkScheduleCLine("");
    setSelectedPhotoIds(new Set());
  };

  const handleBulkVerify = async (
    checked: boolean,
    applyCategoryChoice = false
  ) => {
    if (!onBulkUpdatePhotos || selectedParsedIds.length === 0 || isPersistingAction) return;
    setIsPersistingAction(true);
    try {
      const updates: {
        checked: boolean;
        verified: boolean;
        category?: ReceiptCategory;
        schedule_c_line?: number;
      } = { checked, verified: checked };
      if (applyCategoryChoice) {
        if (bulkCategory) {
          updates.category = bulkCategory as ReceiptCategory;
        }
        if (bulkScheduleCLine) {
          updates.schedule_c_line = Number(bulkScheduleCLine);
        }
      }
      const res = await onBulkUpdatePhotos(selectedParsedIds, updates);
      if (!res.persisted) {
        showActionNotice(
          "Could not confirm server save — please check your connection and retry.",
          true
        );
        return;
      }
      if (res.updatedCount > 0) {
        if (checked) {
          const extra =
            applyCategoryChoice && (bulkCategory || bulkScheduleCLine)
              ? ` and categorized under ${
                  bulkScheduleCLine
                    ? `Line ${bulkScheduleCLine} · ${getScheduleCSectionInfo(Number(bulkScheduleCLine)).name}`
                    : bulkCategory
                }`
              : " across their categories";
          showActionNotice(
            `Marked ${res.updatedCount} ${res.updatedCount === 1 ? "receipt" : "receipts"} as verified (saved to server) ✓${extra}.`
          );
        } else {
          showActionNotice(
            `Unverified ${res.updatedCount} ${
              res.updatedCount === 1 ? "receipt" : "receipts"
            } with persistent manual review override (saved to server).`
          );
        }
      }
      handleClearSelection();
    } finally {
      setIsPersistingAction(false);
    }
  };

  const filteredTableRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const pairRowIds = new Set<string>();
    for (const p of duplicatePairs) {
      pairRowIds.add(p.primaryId);
      pairRowIds.add(p.candidateId);
    }

    return filteredRows.filter((row) => {
      if (
        receiptsFilter === "needs_check" &&
        (row.excluded || row.is_verified)
      ) {
        return false;
      }
      if (receiptsFilter === "duplicates_review") {
        if (row.excluded) return false;
        const isDup =
          pairRowIds.has(row.id) ||
          Boolean(row.duplicate_of) ||
          Boolean(row.duplicate_of_id) ||
          row.all_flags.some(
            (f) =>
              f.type === "possible_duplicate" ||
              f.type === "cross_source_duplicate"
          );
        if (!isDup) return false;
      }
      if (receiptsFilter === "excluded_restorable" && !row.excluded) {
        return false;
      }
      if (receiptsFilter === "verified" && (!row.is_verified || row.excluded)) {
        return false;
      }
      if (receiptsFilter === "parsing_unparsed") {
        return false;
      }
      if (categoryFilter !== "all" && row.category !== categoryFilter) {
        return false;
      }
      if (
        sectionFilter !== "all" &&
        resolveScheduleCLine(row.schedule_c_line, row.merchant, row.category) !==
          Number(sectionFilter)
      ) {
        return false;
      }
      if (q) {
        const sec = getScheduleCSectionInfo(
          resolveScheduleCLine(row.schedule_c_line, row.merchant, row.category)
        );
        const hay = `${row.row} ${row.merchant || ""} ${row.receipt_number || ""} ${row.category} ${sec.line} ${sec.name} ${row.date || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [filteredRows, receiptsFilter, categoryFilter, sectionFilter, searchQuery, duplicatePairs]);

  const selectedRow = useMemo(
    () =>
      selectedRowNumber !== null
        ? computedRows.find((r) => r.row === selectedRowNumber) ?? null
        : null,
    [computedRows, selectedRowNumber]
  );

  const selectedRowPhoto = useMemo(
    () =>
      selectedRow
        ? photos.find((p) =>
            selectedRow.source_photo_id
              ? p.id === selectedRow.source_photo_id
              : p.globalIndex === selectedRow.photo_index
          )
        : undefined,
    [photos, selectedRow]
  );

  const selectedPhotoRows = useMemo(
    () =>
      selectedRow
        ? computedRows.filter((r) =>
            selectedRow.source_photo_id
              ? r.source_photo_id === selectedRow.source_photo_id
              : r.photo_index === selectedRow.photo_index
          )
        : [],
    [computedRows, selectedRow]
  );

  const previewPhoto = useMemo(
    () => (previewPhotoId ? photos.find((p) => p.id === previewPhotoId) ?? null : null),
    [photos, previewPhotoId]
  );

  const previewPhotoMatchedRows = useMemo(
    () =>
      previewPhoto
        ? computedRows.filter((r) =>
            r.source_photo_id
              ? r.source_photo_id === previewPhoto.id
              : r.photo_index === previewPhoto.globalIndex
          )
        : [],
    [computedRows, previewPhoto]
  );

  const localParsedCount = useMemo(
    () =>
      computedRows.filter(
        (r) => r.parse_method === "local_pdf" || r.parse_method === "local_ocr"
      ).length,
    [computedRows]
  );

  const aiParsedCount = useMemo(
    () => computedRows.filter((r) => r.parse_method === "ai_fallback").length,
    [computedRows]
  );

  const completedPhotosCount = photos.filter((p) => p.status === "done").length;

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingOver(false);
    if (!onAddFiles) return;
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onAddFiles(Array.from(e.dataTransfer.files));
    }
  };

  return (
    <div
      className="w-full min-h-screen md:h-screen flex flex-col md:flex-row bg-[#F2F7FF] overflow-x-hidden md:overflow-hidden"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDraggingOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDraggingOver(false);
        }
      }}
      onDrop={handleDrop}
    >
      {onAddFiles && (
        <>
          <input
            ref={addFilesInputRef}
            type="file"
            multiple
            accept="image/*,application/pdf,.pdf,.heic,.heif"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                const picked = Array.from(e.target.files);
                e.target.value = "";
                onAddFiles(picked);
              }
            }}
          />
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                const picked = Array.from(e.target.files);
                e.target.value = "";
                onAddFiles(picked);
              }
            }}
          />
        </>
      )}

      {/* SaaS Sidebar Navigation */}
      <aside className="w-full md:w-64 bg-[#006EFF] text-white flex flex-col justify-between p-5 shrink-0 shadow-lg z-20">
        <div className="space-y-6">
          <div className="flex items-center gap-2.5">
            <span className="w-8 h-8 rounded-lg bg-white text-[#006EFF] font-bold flex items-center justify-center text-lg">
              S
            </span>
            <div>
              <h1 className="text-[18px] font-bold tracking-tight m-0 leading-none">
                SnapTax
              </h1>
              <span className="text-[11px] text-white/75 font-mono">
                Tax &amp; Expense Cloud
              </span>
            </div>
          </div>

          <nav className="space-y-1.5">
            <button
              type="button"
              onClick={() => setActiveSaasTab("overview")}
              className={`w-full text-left px-3.5 py-2.5 rounded-[10px] text-[14.5px] font-medium flex items-center gap-3 transition cursor-pointer ${
                activeSaasTab === "overview"
                  ? "bg-white text-[#006EFF] shadow-sm"
                  : "text-white/85 hover:bg-white/10 hover:text-white"
              }`}
            >
              <span>Dashboard Home</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSaasTab("receipts")}
              className={`w-full text-left px-3.5 py-2.5 rounded-[10px] text-[14.5px] font-medium flex items-center justify-between transition cursor-pointer ${
                activeSaasTab === "receipts"
                  ? "bg-white text-[#006EFF] shadow-sm"
                  : "text-white/85 hover:bg-white/10 hover:text-white"
              }`}
            >
              <span>All Receipts</span>
              <span
                className={`text-[12px] font-mono px-1.5 py-0.5 rounded ${
                  activeSaasTab === "receipts"
                    ? "bg-[#006EFF]/10 text-[#006EFF]"
                    : "bg-white/15 text-white"
                }`}
              >
                {photos.length > 0 ? photos.length : filteredRows.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSaasTab("categories")}
              className={`w-full text-left px-3.5 py-2.5 rounded-[10px] text-[14.5px] font-medium flex items-center gap-3 transition cursor-pointer ${
                activeSaasTab === "categories"
                  ? "bg-white text-[#006EFF] shadow-sm"
                  : "text-white/85 hover:bg-white/10 hover:text-white"
              }`}
            >
              <span>Expense Categories</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSaasTab("bank_statements")}
              className={`w-full text-left px-3.5 py-2.5 rounded-[10px] text-[14.5px] font-medium flex items-center justify-between transition cursor-pointer ${
                activeSaasTab === "bank_statements"
                  ? "bg-white text-[#006EFF] shadow-sm"
                  : "text-white/85 hover:bg-white/10 hover:text-white"
              }`}
            >
              <span>Bank Statements</span>
              <span
                className={`text-[12px] font-mono px-1.5 py-0.5 rounded ${
                  activeSaasTab === "bank_statements"
                    ? "bg-[#006EFF]/10 text-[#006EFF]"
                    : "bg-white/15 text-white"
                }`}
              >
                {bankStatements.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setIsScheduleCModalOpen(true)}
              className="w-full text-left px-3.5 py-2.5 rounded-[10px] text-[14.5px] font-medium flex items-center gap-3 text-white/85 hover:bg-white/10 hover:text-white transition cursor-pointer"
            >
              <span>Schedule C Form</span>
            </button>

            <button
              type="button"
              onClick={() => setIsTaxReportModalOpen(true)}
              className="w-full text-left px-3.5 py-2.5 rounded-[10px] text-[14.5px] font-medium flex items-center gap-3 text-white/85 hover:bg-white/10 hover:text-white transition cursor-pointer"
            >
              <span>Tax Reports</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSaasTab("ai_settings")}
              className={`w-full text-left px-3.5 py-2.5 rounded-[10px] text-[14.5px] font-medium flex items-center justify-between transition cursor-pointer ${
                activeSaasTab === "ai_settings"
                  ? "bg-white text-[#006EFF] shadow-sm"
                  : "text-white/85 hover:bg-white/10 hover:text-white"
              }`}
            >
              <span>AI &amp; Token Settings</span>
              {tokenMeter && (
                <span
                  className={`text-[11px] font-mono px-1.5 py-0.5 rounded ${
                    activeSaasTab === "ai_settings"
                      ? "bg-[#006EFF]/10 text-[#006EFF]"
                      : "bg-white/15 text-white"
                  }`}
                >
                  {tokenMeter.todayRequests}
                </span>
              )}
            </button>
          </nav>

          {/* Local-First Token Saver Toggle */}
          {onToggleAiFallback && (
            <div className="bg-white/10 rounded-[12px] p-3.5 space-y-2 border border-white/15">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-medium text-white">
                  Local-First Parser
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={allowAiFallback}
                  onClick={onToggleAiFallback}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                    allowAiFallback ? "bg-white" : "bg-white/30"
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full transition ${
                      allowAiFallback
                        ? "translate-x-4 bg-[#006EFF]"
                        : "translate-x-0 bg-white"
                    }`}
                  />
                </button>
              </div>
              <p className="m-0 text-[11.5px] text-white/80 leading-snug">
                {allowAiFallback
                  ? "Reads PDFs & photos locally first (0 tokens). Only uses Gemini Free Tier if unreadable."
                  : "100% Local Mode (0 AI calls). Missing fields can be typed manually."}
              </p>
            </div>
          )}
        </div>

        <div className="pt-5 border-t border-white/20 space-y-2.5 mt-6">
          <button
            type="button"
            onClick={() => addFilesInputRef.current?.click()}
            className="w-full bg-white text-[#006EFF] py-2.5 px-4 rounded-[10px] font-medium text-[14px] hover:bg-white/90 transition shadow-xs flex items-center justify-center gap-2 cursor-pointer"
          >
            <span>Upload Receipts / PDFs</span>
          </button>
          <button
            type="button"
            onClick={() => cameraInputRef.current?.click()}
            className="w-full bg-white/15 text-white border border-white/25 py-2 px-4 rounded-[10px] font-medium text-[13.5px] hover:bg-white/25 transition flex items-center justify-center gap-2 cursor-pointer"
          >
            <span>Take Photo (Camera)</span>
          </button>
          {photos.length > 0 &&
            (confirmClearPile ? (
              <div className="bg-white/15 rounded-[10px] p-2.5 space-y-2 border border-white/25">
                <p className="m-0 text-[12px] text-white text-center leading-snug">
                  Clear all saved receipts for everyone?
                </p>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmClearPile(false);
                      onNewPile();
                    }}
                    className="flex-1 bg-red-600 hover:bg-red-700 text-white text-[12px] font-medium py-1.5 rounded-[6px] cursor-pointer"
                  >
                    Confirm Clear
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearPile(false)}
                    className="flex-1 bg-white/20 hover:bg-white/30 text-white text-[12px] font-medium py-1.5 rounded-[6px] cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClearPile(true)}
                className="w-full text-white/75 hover:text-white text-[13px] text-center block py-1 cursor-pointer"
              >
                Clear &amp; Start New Pile
              </button>
            ))}
        </div>
      </aside>

      {/* Main SaaS Content Area */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-white text-slate-900 relative">
        {isDraggingOver && (
          <div className="absolute inset-0 z-40 bg-[#006EFF]/15 border-4 border-dashed border-[#006EFF] flex items-center justify-center pointer-events-none">
            <div className="bg-white text-[#006EFF] px-6 py-4 rounded-[14px] shadow-xl text-[18px] font-medium">
              Drop receipt photos or PDFs to scan locally
            </div>
          </div>
        )}

        {/* SaaS Top Header Bar */}
        <header className="bg-white border-b border-[#006EFF]/15 px-6 py-3.5 flex flex-wrap items-center justify-between gap-4 shrink-0 shadow-xs z-10">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono-badge text-[12px] uppercase text-[#006EFF]/70">
              Tax Year:
            </span>
            <select
              value={selectedTaxYear}
              onChange={(e) => setSelectedTaxYear(e.target.value)}
              className="bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/30 rounded px-3 py-1.5 text-[14px] font-medium outline-none"
            >
              <option value="all">All Years (2020–2026)</option>
              <option value="2026">Tax Year 2026</option>
              <option value="2025">Tax Year 2025</option>
              <option value="2024">Tax Year 2024</option>
              <option value="2023">Tax Year 2023</option>
              <option value="2022">Tax Year 2022</option>
              <option value="2021">Tax Year 2021</option>
              <option value="2020">Tax Year 2020</option>
            </select>
          </div>

          <div className="flex items-center gap-3 text-[14px]">
            <span className="text-[#006EFF]/80 font-medium hidden lg:inline">
              {reconciliation.activeReceiptsCount}{" "}
              {reconciliation.activeReceiptsCount === 1 ? "receipt" : "receipts"}
              {computedRows.length > 0 &&
                ` · ${localParsedCount} local / ${aiParsedCount} AI`}
            </span>
            <button
              type="button"
              onClick={() => addFilesInputRef.current?.click()}
              className="bg-[#006EFF] text-white px-4 py-1.5 rounded-[8px] font-medium text-[13.5px] hover:bg-[#0052cc] transition shadow-xs cursor-pointer"
            >
              + Add Receipts / PDF
            </button>
          </div>
        </header>

        {/* Live Reading Progress Banner */}
        {isReading && (
          <div className="bg-[#E5F0FF] border-b border-[#006EFF]/20 px-6 py-3 flex flex-col gap-2 text-[#006EFF] shrink-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3 text-[14px] font-medium">
                <span className="inline-block w-3 h-3 rounded-full bg-[#006EFF] animate-pulse shrink-0" />
                <span>
                  {readingPhase === "reading_photos"
                    ? parseProgress
                      ? `Parsing ${parseProgress.completed} of ${parseProgress.total} ${
                          parseProgress.total === 1 ? "receipt" : "receipts"
                        } (${
                          parseProgress.mode === "ai"
                            ? "Gemini AI"
                            : allowAiFallback
                            ? "Local OCR + AI fallback"
                            : "Local OCR only"
                        }) — results save live as each batch finishes…`
                      : `Parsing ${completedPhotosCount} of ${photos.length} files…`
                    : readingPhase === "checking_duplicates"
                    ? "Checking duplicates in code (0 AI tokens)…"
                    : "Calculating totals & sorting by tax year…"}
                </span>
              </div>
              {onStopParsing && (
                <button
                  type="button"
                  onClick={onStopParsing}
                  className="bg-white hover:bg-red-50 text-red-600 border border-red-200 px-3 py-1 rounded-[7px] text-[12.5px] font-medium cursor-pointer shrink-0 transition"
                >
                  Stop Parsing
                </button>
              )}
            </div>
            {parseProgress && parseProgress.total > 0 && (
              <div className="w-full h-1.5 bg-white/80 rounded-full overflow-hidden border border-[#006EFF]/15">
                <div
                  className="h-full bg-[#006EFF] rounded-full transition-all duration-300"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.max(
                        4,
                        Math.round(
                          (parseProgress.completed / parseProgress.total) * 100
                        )
                      )
                    )}%`,
                  }}
                />
              </div>
            )}
          </div>
        )}

        {/* Gemini Fallback Notice Banner */}
        {parseFallbackNotice && (
          <div className="bg-amber-50 border-b border-amber-200 px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-amber-900 text-[13px] shrink-0">
            <div>
              <strong>AI Fallback Notice:</strong> {parseFallbackNotice}
            </div>
            {onDismissParseFallbackNotice && (
              <button
                type="button"
                onClick={onDismissParseFallbackNotice}
                className="text-amber-800 hover:text-amber-950 font-medium text-[12.5px] cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            )}
          </div>
        )}

        {/* Failed Batch Retry Banner */}
        {failedBatches.length > 0 && !isReading && (
          <div className="bg-amber-50 border-b border-amber-200 px-6 py-3 flex flex-wrap items-center justify-between gap-3 text-amber-900 text-[13.5px] shrink-0">
            <div>
              <strong>AI Fallback Unavailable:</strong>{" "}
              {failedBatches[0]?.errorMessage || "Batch failed"}
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {allowAiFallback && onSwitchToLocalAndRetry && (
                <button
                  type="button"
                  onClick={onSwitchToLocalAndRetry}
                  className="bg-emerald-700 text-white px-3 py-1 rounded text-[13px] font-medium hover:bg-emerald-800 cursor-pointer"
                >
                  Parse Locally Instead (0 AI)
                </button>
              )}
              {onRetryFailedBatches && (
                <button
                  type="button"
                  onClick={onRetryFailedBatches}
                  className="bg-amber-700 text-white px-3 py-1 rounded text-[13px] font-medium hover:bg-amber-800 cursor-pointer"
                >
                  Retry Failed
                </button>
              )}
            </div>
          </div>
        )}

        {/* Smart Vendor Rule Learned Notification Banner */}
        {learnedNotice && (
          <div className="bg-emerald-50 border-b border-emerald-200 px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-emerald-900 text-[13.5px] shrink-0">
            <div>
              <strong>Smart Rule Saved:</strong>{" "}
              <span className="font-medium">&ldquo;{learnedNotice.vendorName}&rdquo;</span>{" "}
              &rarr;{" "}
              <strong>
                {learnedNotice.scheduleCLine
                  ? `Line ${learnedNotice.scheduleCLine} · ${getScheduleCSectionInfo(learnedNotice.scheduleCLine).name}`
                  : learnedNotice.category}
              </strong>
              {learnedNotice.scheduleCLine ? ` (${learnedNotice.category})` : ""}
              {learnedNotice.updatedCount > 0
                ? ` · Auto-updated ${learnedNotice.updatedCount} matching ${
                    learnedNotice.updatedCount === 1 ? "receipt" : "receipts"
                  } and future uploads`
                : " · Future receipts from this vendor will auto-categorize here"}
            </div>
            <div className="flex items-center gap-3 shrink-0">
              {onRevertLearnedNotice && (
                <button
                  type="button"
                  onClick={onRevertLearnedNotice}
                  className="text-emerald-800 hover:text-emerald-950 underline text-[12.5px] font-medium cursor-pointer"
                >
                  Undo (Just this receipt)
                </button>
              )}
              {onDismissLearnedNotice && (
                <button
                  type="button"
                  onClick={onDismissLearnedNotice}
                  className="text-emerald-700 hover:text-emerald-900 text-[12.5px] font-medium cursor-pointer"
                >
                  Dismiss
                </button>
              )}
            </div>
          </div>
        )}

        {/* Bulk Verification / Persistence Confirmation Banner */}
        {bulkActionNotice && (
          <div
            className={`border-b px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[13.5px] shrink-0 ${
              bulkNoticeIsError
                ? "bg-red-50 border-red-200 text-red-900"
                : "bg-emerald-50 border-emerald-200 text-emerald-900"
            }`}
          >
            <div className="font-medium">{bulkActionNotice}</div>
            <button
              type="button"
              onClick={() => setBulkActionNotice(null)}
              className={`text-[12.5px] font-medium cursor-pointer ${
                bulkNoticeIsError
                  ? "text-red-700 hover:text-red-950"
                  : "text-emerald-700 hover:text-emerald-950"
              }`}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* SaaS Dashboard Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-6 bg-[#F2F7FF]/30">
          {activeSaasTab === "overview" && (
            <SaaSOverview
              photos={photos}
              computedRows={filteredRows}
              allRowsCount={computedRows.length}
              reconciliation={reconciliation}
              selectedTaxYear={selectedTaxYear}
              localParsedCount={localParsedCount}
              aiParsedCount={aiParsedCount}
              allowAiFallback={allowAiFallback}
              onSelectTab={(tab) => {
                if (tab === "schedule_c") {
                  setIsScheduleCModalOpen(true);
                } else if (tab === "reports") {
                  setIsTaxReportModalOpen(true);
                } else {
                  setActiveSaasTab(tab);
                }
              }}
              onSnapReceiptClick={() => addFilesInputRef.current?.click()}
              onCameraClick={() => cameraInputRef.current?.click()}
              onSelectReceipt={(rowNum) => setSelectedRowNumber(rowNum)}
              onInspectPhoto={handleInspectPhoto}
              onPreviewPhoto={(photoId) => setPreviewPhotoId(photoId)}
              onRotatePhoto={onRotatePhoto}
              onDeletePhoto={onDeletePhoto}
              onOpenNeedsCheck={() => {
                setReceiptsFilter("needs_check");
                setCategoryFilter("all");
                setSectionFilter("all");
                setActiveSaasTab("receipts");
              }}
              duplicateReviewCount={duplicateReviewPhotosCount}
              onOpenDuplicatesReview={() => {
                setReceiptsFilter("duplicates_review");
                setCategoryFilter("all");
                setSectionFilter("all");
                setActiveSaasTab("receipts");
              }}
              unparsedCount={unparsedOrParsingPhotos.length}
              isReading={isReading}
              onParseUnparsed={
                onReparsePhotos
                  ? (forceAi) => {
                      const ids = unparsedOrParsingPhotos.map((i) => i.photo.id);
                      if (ids.length > 0) {
                        onReparsePhotos(ids, { forceAi });
                      }
                    }
                  : undefined
              }
            />
          )}

          {activeSaasTab === "receipts" && (
            <div className="bg-white rounded-[16px] border border-[#006EFF]/15 shadow-sm overflow-hidden">
              <div className="px-6 py-4 border-b border-[#006EFF]/15 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-[20px] font-medium text-[#006EFF] m-0">
                    All Receipts (
                    {selectedTaxYear === "all"
                      ? `${photos.length} files`
                      : `Tax Year ${selectedTaxYear}`}
                    )
                  </h2>
                  <p className="m-0 text-[13px] text-[#006EFF]/70 mt-0.5">
                    Click any receipt — parsed, parsing, or unparsed — to zoom, rotate, or edit details.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="inline-flex items-center bg-[#F2F7FF] p-1 rounded-[8px] border border-[#006EFF]/20">
                    <button
                      type="button"
                      onClick={() => setReceiptsViewMode("gallery")}
                      className={`px-3 py-1.5 rounded-[6px] text-[13px] font-medium transition cursor-pointer whitespace-nowrap ${
                        receiptsViewMode === "gallery"
                          ? "bg-[#006EFF] text-white shadow-xs"
                          : "text-[#006EFF] hover:bg-white/70"
                      }`}
                    >
                      Gallery View
                    </button>
                    <button
                      type="button"
                      onClick={() => setReceiptsViewMode("table")}
                      className={`px-3 py-1.5 rounded-[6px] text-[13px] font-medium transition cursor-pointer whitespace-nowrap ${
                        receiptsViewMode === "table"
                          ? "bg-[#006EFF] text-white shadow-xs"
                          : "text-[#006EFF] hover:bg-white/70"
                      }`}
                    >
                      Table View
                    </button>
                  </div>

                  {onRecategorizeAll && computedRows.length > 0 && (
                    <button
                      type="button"
                      onClick={onRecategorizeAll}
                      title="Re-classify all receipts using merchant rules"
                      className="bg-[#F2F7FF] hover:bg-[#E5F0FF] text-[#006EFF] border border-[#006EFF]/30 px-3.5 py-2 rounded-[8px] text-[13px] font-medium cursor-pointer whitespace-nowrap"
                    >
                      Auto-Categorize All
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => addFilesInputRef.current?.click()}
                    className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[13.5px] font-medium hover:bg-[#0052cc] cursor-pointer whitespace-nowrap"
                  >
                    + Upload More Receipts
                  </button>
                </div>
              </div>

              {/* Filter Toolbar */}
              <div className="px-6 py-3 bg-[#F2F7FF]/60 border-b border-[#006EFF]/10 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setReceiptsFilter("all")}
                    className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium border transition cursor-pointer whitespace-nowrap ${
                      receiptsFilter === "all"
                        ? "bg-[#006EFF] text-white border-[#006EFF]"
                        : "bg-white text-[#006EFF] border-[#006EFF]/25 hover:bg-[#F2F7FF]"
                    }`}
                  >
                    All ({photos.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setReceiptsFilter("needs_check")}
                    className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium border transition cursor-pointer whitespace-nowrap ${
                      receiptsFilter === "needs_check"
                        ? "bg-[#006EFF] text-white border-[#006EFF]"
                        : "bg-white text-[#006EFF] border-[#006EFF]/25 hover:bg-[#F2F7FF]"
                    }`}
                  >
                    Needs Check ({needsCheckPhotosCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setReceiptsFilter("duplicates_review")}
                    title="Filter active unresolved duplicates and photos with repeated overlapping scans"
                    className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium border transition cursor-pointer whitespace-nowrap ${
                      receiptsFilter === "duplicates_review"
                        ? "bg-amber-600 text-white border-amber-600 shadow-xs"
                        : duplicateReviewPhotosCount > 0
                        ? "bg-amber-50 text-amber-900 border-amber-400 hover:bg-amber-100"
                        : "bg-white text-amber-800 border-amber-300 hover:bg-amber-50"
                    }`}
                  >
                    ⚠ Duplicates / Review ({duplicateReviewPhotosCount})
                  </button>
                  {excludedPhotosCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setReceiptsFilter("excluded_restorable")}
                      title="Inspect excluded duplicate entries safely preserved out of totals — compare or restore anytime"
                      className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium border transition cursor-pointer whitespace-nowrap ${
                        receiptsFilter === "excluded_restorable"
                          ? "bg-slate-700 text-white border-slate-700 shadow-xs"
                          : "bg-white text-slate-700 border-slate-300 hover:bg-slate-50"
                      }`}
                    >
                      Excluded / Restorable ({excludedPhotosCount})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setReceiptsFilter("verified")}
                    className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium border transition cursor-pointer whitespace-nowrap ${
                      receiptsFilter === "verified"
                        ? "bg-emerald-600 text-white border-emerald-600"
                        : "bg-white text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                    }`}
                  >
                    ✓ Verified ({verifiedPhotosCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setReceiptsFilter("parsing_unparsed")}
                    className={`px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium border transition cursor-pointer whitespace-nowrap ${
                      receiptsFilter === "parsing_unparsed"
                        ? "bg-[#006EFF] text-white border-[#006EFF]"
                        : "bg-white text-[#006EFF] border-[#006EFF]/25 hover:bg-[#F2F7FF]"
                    }`}
                  >
                    Parsing / Unparsed ({unparsedOrParsingPhotos.length})
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <select
                    value={categoryFilter}
                    onChange={(e) => setCategoryFilter(e.target.value)}
                    className="bg-white text-[#006EFF] border border-[#006EFF]/25 rounded-[8px] px-2.5 py-1.5 text-[12.5px] font-medium outline-none"
                  >
                    <option value="all">All Categories</option>
                    {CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>

                  <select
                    value={sectionFilter}
                    onChange={(e) => setSectionFilter(e.target.value)}
                    className="bg-white text-[#006EFF] border border-[#006EFF]/25 rounded-[8px] px-2.5 py-1.5 text-[12.5px] font-medium outline-none max-w-[210px]"
                  >
                    <option value="all">All Schedule C Sections</option>
                    {SCHEDULE_C_SECTIONS.map((sec) => (
                      <option key={sec.line} value={String(sec.line)}>
                        {sec.line}. {sec.name}
                      </option>
                    ))}
                  </select>

                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search merchant or file…"
                    className="bg-white text-[#006EFF] placeholder:text-[#006EFF]/45 border border-[#006EFF]/25 rounded-[8px] px-3 py-1.5 text-[12.5px] outline-none focus:border-[#006EFF] w-48 sm:w-56"
                  />
                </div>
              </div>

              {/* Bulk Selection, Verify & Re-parse Action Bar */}
              {photos.length > 0 && (
                <div className="px-6 py-3 bg-white border-b border-[#006EFF]/15 flex flex-col gap-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-[8px] bg-[#F2F7FF] border border-[#006EFF]/25 text-[#006EFF] text-[12.5px] font-medium cursor-pointer select-none hover:bg-[#E5F0FF] transition">
                        <input
                          type="checkbox"
                          checked={allVisibleSelected}
                          onChange={handleToggleSelectAllVisible}
                          className="w-3.5 h-3.5 accent-[#006EFF] cursor-pointer"
                        />
                        <span>
                          {allVisibleSelected
                            ? `Deselect All (${visiblePhotoIds.length})`
                            : `Select All (${visiblePhotoIds.length})`}
                        </span>
                      </label>

                      {needsCheckPhotosCount > 0 && (
                        <button
                          type="button"
                          onClick={handleSelectNeedsCheck}
                          className="px-3 py-1.5 rounded-[8px] bg-white hover:bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/25 text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                        >
                          Select Needs Check ({needsCheckPhotosCount})
                        </button>
                      )}

                      {duplicateReviewPhotosCount > 0 && (
                        <button
                          type="button"
                          onClick={handleSelectDuplicates}
                          className="px-3 py-1.5 rounded-[8px] bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                        >
                          Select Duplicates ({duplicateReviewPhotosCount})
                        </button>
                      )}

                      {unparsedOrParsingPhotos.length > 0 && (
                        <button
                          type="button"
                          onClick={handleSelectUnparsed}
                          className="px-3 py-1.5 rounded-[8px] bg-white hover:bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/25 text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                        >
                          Select Unparsed ({unparsedOrParsingPhotos.length})
                        </button>
                      )}

                      {activeSelectedIds.length > 0 && (
                        <div className="inline-flex items-center gap-2 pl-1">
                          <span className="text-[12.5px] font-semibold text-[#006EFF] bg-[#E5F0FF] px-2.5 py-1 rounded-[7px]">
                            {activeSelectedIds.length} selected
                          </span>
                          <button
                            type="button"
                            onClick={handleClearSelection}
                            className="text-[12.5px] text-[#006EFF]/70 hover:text-[#006EFF] underline cursor-pointer"
                          >
                            Clear
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {activeSelectedIds.length > 0 ? (
                        <>
                          {onDeduplicatePhotos && selectedMultiEntryIds.length > 0 && (
                            <button
                              type="button"
                              disabled={isPersistingAction}
                              onClick={async () => {
                                if (isPersistingAction) return;
                                setIsPersistingAction(true);
                                try {
                                  const res = await onDeduplicatePhotos(
                                    selectedMultiEntryIds
                                  );
                                  if (!res.persisted) {
                                    showActionNotice(
                                      "Failed to confirm deduplication save on server.",
                                      true
                                    );
                                    return;
                                  }
                                  if (res.excludedCount > 0) {
                                    showActionNotice(
                                      `Kept 1 best entry per file and excluded ${res.excludedCount} repeated ${
                                        res.excludedCount === 1 ? "entry" : "entries"
                                      } from totals (saved to server).`
                                    );
                                  }
                                  handleClearSelection();
                                } finally {
                                  setIsPersistingAction(false);
                                }
                              }}
                              className="bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white px-3.5 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                            >
                              Keep Best 1 &amp; Exclude Extras ({selectedMultiEntryIds.length})
                            </button>
                          )}
                          {onBulkUpdatePhotos && selectedParsedIds.length > 0 && (
                            <>
                              <button
                                type="button"
                                disabled={isPersistingAction}
                                onClick={async () => {
                                  if (isPersistingAction) return;
                                  setIsPersistingAction(true);
                                  try {
                                    const res = await onBulkUpdatePhotos(
                                      selectedParsedIds,
                                      { checked: false, verified: false, markForReview: true }
                                    );
                                    if (!res.persisted) {
                                      showActionNotice(
                                        "Failed to confirm manual review status on server.",
                                        true
                                      );
                                      return;
                                    }
                                    if (res.updatedCount > 0) {
                                      showActionNotice(
                                        `Flagged ${res.updatedCount} ${
                                          res.updatedCount === 1 ? "entry" : "entries"
                                        } for manual review with persistent override (saved to server).`
                                      );
                                    }
                                    handleClearSelection();
                                  } finally {
                                    setIsPersistingAction(false);
                                  }
                                }}
                                className="bg-amber-100 hover:bg-amber-200 disabled:opacity-50 text-amber-950 border border-amber-400 px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                              >
                                ⚑ Mark for Review ({selectedParsedIds.length})
                              </button>
                              <button
                                type="button"
                                disabled={isPersistingAction}
                                onClick={() => void handleBulkVerify(true, false)}
                                className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white px-3.5 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                              >
                                ✓ Mark Verified ({selectedParsedIds.length})
                              </button>
                              {selectedHasVerified && (
                                <button
                                  type="button"
                                  disabled={isPersistingAction}
                                  onClick={() => void handleBulkVerify(false, false)}
                                  className="bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-700 border border-slate-300 px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                                >
                                  Unverify Selected
                                </button>
                              )}
                            </>
                          )}
                          {onReparsePhotos && (
                            <>
                              <button
                                type="button"
                                disabled={isReading}
                                onClick={() =>
                                  onReparsePhotos(activeSelectedIds, { forceAi: true })
                                }
                                className="bg-[#006EFF] hover:bg-[#0052cc] disabled:opacity-50 disabled:cursor-not-allowed text-white px-3.5 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                              >
                                {isReading
                                  ? "Parsing…"
                                  : `Re-parse Selected with AI (${activeSelectedIds.length})`}
                              </button>
                              <button
                                type="button"
                                disabled={isReading}
                                onClick={() =>
                                  onReparsePhotos(activeSelectedIds, { forceAi: false })
                                }
                                className="bg-[#F2F7FF] hover:bg-[#E5F0FF] disabled:opacity-50 disabled:cursor-not-allowed text-[#006EFF] border border-[#006EFF]/30 px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                              >
                                Re-parse Locally ({activeSelectedIds.length})
                              </button>
                            </>
                          )}
                          {onDeletePhotosBatch &&
                            (confirmDeleteSelected ? (
                              <span className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => {
                                    onDeletePhotosBatch(activeSelectedIds);
                                    handleClearSelection();
                                  }}
                                  className="bg-red-600 hover:bg-red-700 text-white px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer whitespace-nowrap"
                                >
                                  Confirm Delete ({activeSelectedIds.length})
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteSelected(false)}
                                  className="text-[12.5px] text-[#006EFF]/75 hover:text-[#006EFF] px-2 py-1.5 cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteSelected(true)}
                                className="bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                              >
                                Delete Selected ({activeSelectedIds.length})
                              </button>
                            ))}
                        </>
                      ) : unparsedOrParsingPhotos.length > 0 && onReparsePhotos ? (
                        <>
                          <button
                            type="button"
                            disabled={isReading}
                            onClick={() =>
                              onReparsePhotos(
                                unparsedOrParsingPhotos.map((item) => item.photo.id),
                                { forceAi: true }
                              )
                            }
                            className="bg-[#006EFF] hover:bg-[#0052cc] disabled:opacity-50 disabled:cursor-not-allowed text-white px-3.5 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                          >
                            {isReading
                              ? "Parsing…"
                              : `Parse Unparsed with AI (${unparsedOrParsingPhotos.length})`}
                          </button>
                          <button
                            type="button"
                            disabled={isReading}
                            onClick={() =>
                              onReparsePhotos(
                                unparsedOrParsingPhotos.map((item) => item.photo.id),
                                { forceAi: false }
                              )
                            }
                            className="bg-[#F2F7FF] hover:bg-[#E5F0FF] disabled:opacity-50 disabled:cursor-not-allowed text-[#006EFF] border border-[#006EFF]/30 px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer transition whitespace-nowrap"
                          >
                            Parse Unparsed Locally ({unparsedOrParsingPhotos.length})
                          </button>
                        </>
                      ) : onReparsePhotos ? (
                        <button
                          type="button"
                          disabled={isReading}
                          onClick={() =>
                            onReparsePhotos(
                              photos.map((p) => p.id),
                              { forceAi: true }
                            )
                          }
                          className="bg-[#006EFF] hover:bg-[#0052cc] disabled:opacity-50 disabled:cursor-not-allowed text-white px-3.5 py-1.5 rounded-[8px] text-[12.5px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                        >
                          {isReading
                            ? "Parsing…"
                            : `Re-parse All with AI (${photos.length})`}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {/* Batch Category / Schedule C Section + Mark Verified Row */}
                  {onBulkUpdatePhotos && selectedParsedIds.length > 0 && (
                    <div className="pt-2 border-t border-[#006EFF]/10 flex flex-wrap items-center gap-2 bg-emerald-50/50 -mx-6 px-6 py-2 -mb-3">
                      <span className="text-[12px] font-medium text-emerald-900">
                        Bulk set category &amp; verify ({selectedParsedIds.length} parsed):
                      </span>
                      <select
                        value={bulkCategory}
                        onChange={(e) => setBulkCategory(e.target.value)}
                        aria-label="Bulk assign category"
                        className="bg-white text-[#006EFF] border border-[#006EFF]/25 rounded-[7px] px-2.5 py-1 text-[12px] font-medium outline-none"
                      >
                        <option value="">Keep current category</option>
                        {CATEGORIES.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                      <select
                        value={bulkScheduleCLine}
                        onChange={(e) => setBulkScheduleCLine(e.target.value)}
                        aria-label="Bulk assign Schedule C section"
                        className="bg-white text-[#006EFF] border border-[#006EFF]/25 rounded-[7px] px-2.5 py-1 text-[12px] font-medium outline-none max-w-[230px]"
                      >
                        <option value="">Keep current Schedule C section</option>
                        {SCHEDULE_C_SECTIONS.map((sec) => (
                          <option key={sec.line} value={String(sec.line)}>
                            {sec.line}. {sec.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={isPersistingAction || (!bulkCategory && !bulkScheduleCLine)}
                        onClick={() => void handleBulkVerify(true, true)}
                        className="bg-emerald-700 hover:bg-emerald-800 disabled:opacity-45 disabled:cursor-not-allowed text-white px-3 py-1 rounded-[7px] text-[12px] font-medium cursor-pointer transition whitespace-nowrap"
                      >
                        Apply Category &amp; Mark Verified ({selectedParsedIds.length})
                      </button>
                    </div>
                  )}
                  {/* Special Manual Review Context Strip for Duplicates / Multi-Entry Filter */}
                  {receiptsFilter === "duplicates_review" && (
                    <div className="pt-2 border-t border-amber-200 flex flex-wrap items-center justify-between gap-3 bg-amber-50 -mx-6 px-6 py-2.5 -mb-3">
                      <div className="text-[12.5px] text-amber-950">
                        <strong>Active Duplicate &amp; Repeated-Scan Review:</strong>{" "}
                        {multiEntryDuplicatePhotoIds.length > 0 && (
                          <span>
                            <strong>{multiEntryDuplicatePhotoIds.length}</strong>{" "}
                            {multiEntryDuplicatePhotoIds.length === 1 ? "file has" : "files have"}{" "}
                            repeated overlapping OCR scans on the same photo
                          </span>
                        )}
                        {multiEntryDuplicatePhotoIds.length > 0 && crossPhotoDuplicatePhotosCount > 0 && " · "}
                        {crossPhotoDuplicatePhotosCount > 0 && (
                          <span>
                            <strong>{crossPhotoDuplicatePhotosCount}</strong> cross-photo{" "}
                            {crossPhotoDuplicatePhotosCount === 1 ? "match" : "matches"}
                          </span>
                        )}
                        {multiEntryDuplicatePhotoIds.length === 0 && crossPhotoDuplicatePhotosCount === 0 && (
                          <span>No active unresolved duplicates remain.</span>
                        )}
                        . Already-excluded duplicates live in <em>Excluded / Restorable</em> and never inflate totals.
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {duplicatePairs.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setComparePair(duplicatePairs[0])}
                            className="bg-[#006EFF] hover:bg-[#0052cc] text-white px-3.5 py-1.5 rounded-[8px] text-[12px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                          >
                            ⚖ Open Side-by-Side Review ({duplicatePairs.length}{" "}
                            {duplicatePairs.length === 1 ? "pair" : "pairs"})
                          </button>
                        )}
                        {onBulkUpdatePhotos && duplicateReviewPhotos.length > 0 && (
                          <button
                            type="button"
                            disabled={isPersistingAction}
                            onClick={async () => {
                              if (isPersistingAction) return;
                              setIsPersistingAction(true);
                              try {
                                const ids = duplicateReviewPhotos.map(
                                  (item) => item.photo.id
                                );
                                const res = await onBulkUpdatePhotos(ids, {
                                  checked: false,
                                  verified: false,
                                  markForReview: true,
                                });
                                if (!res.persisted) {
                                  showActionNotice(
                                    "Could not confirm server save when marking files for review.",
                                    true
                                  );
                                  return;
                                }
                                if (res.updatedCount > 0) {
                                  showActionNotice(
                                    `Marked ${ids.length} ${
                                      ids.length === 1 ? "file" : "files"
                                    } (${res.updatedCount} entries) for manual review (saved to server).`
                                  );
                                }
                              } finally {
                                setIsPersistingAction(false);
                              }
                            }}
                            className="bg-white hover:bg-amber-100 disabled:opacity-50 text-amber-950 border border-amber-400 px-3 py-1.5 rounded-[8px] text-[12px] font-medium cursor-pointer transition whitespace-nowrap"
                          >
                            ⚑ Mark All for Review ({duplicateReviewPhotos.length})
                          </button>
                        )}
                        {onDeduplicatePhotos && multiEntryDuplicatePhotoIds.length > 0 && (
                          <button
                            type="button"
                            disabled={isPersistingAction}
                            onClick={async () => {
                              if (isPersistingAction) return;
                              setIsPersistingAction(true);
                              try {
                                const res = await onDeduplicatePhotos(
                                  multiEntryDuplicatePhotoIds
                                );
                                if (!res.persisted) {
                                  showActionNotice(
                                    "Could not confirm deduplication save on server.",
                                    true
                                  );
                                  return;
                                }
                                if (res.excludedCount > 0) {
                                  showActionNotice(
                                    `Kept 1 best entry on ${multiEntryDuplicatePhotoIds.length} overlapping ${
                                      multiEntryDuplicatePhotoIds.length === 1 ? "file" : "files"
                                    } and excluded ${res.excludedCount} extra ${
                                      res.excludedCount === 1 ? "entry" : "entries"
                                    } from totals (saved to server).`
                                  );
                                }
                              } finally {
                                setIsPersistingAction(false);
                              }
                            }}
                            className="bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white px-3.5 py-1.5 rounded-[8px] text-[12px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                          >
                            Keep Best 1 on Overlapping Files ({multiEntryDuplicatePhotoIds.length})
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  {receiptsFilter === "excluded_restorable" && (
                    <div className="pt-2 border-t border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50 -mx-6 px-6 py-2.5 -mb-3">
                      <div className="text-[12.5px] text-slate-800">
                        <strong>Excluded / Restorable Entries ({excludedPhotosCount} files):</strong>{" "}
                        Previously excluded duplicate scans are kept safely out of your totals (never deleted). Compare side-by-side or restore any entry whenever needed.
                      </div>
                      {excludedRestorePairs.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setComparePair(excludedRestorePairs[0])}
                          className="bg-slate-700 hover:bg-slate-800 text-white px-3.5 py-1.5 rounded-[8px] text-[12px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
                        >
                          ⚖ Compare / Restore ({excludedRestorePairs.length})
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {photos.length === 0 && filteredRows.length === 0 ? (
                <div className="p-12 text-center text-[#006EFF]/70 space-y-3">
                  <p className="m-0 text-[15px]">
                    No receipts found for{" "}
                    {selectedTaxYear === "all"
                      ? "any year yet"
                      : `Tax Year ${selectedTaxYear}`}
                    .
                  </p>
                  <button
                    type="button"
                    onClick={() => addFilesInputRef.current?.click()}
                    className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[14px] font-medium cursor-pointer"
                  >
                    Upload Receipts or PDFs
                  </button>
                </div>
              ) : receiptsViewMode === "gallery" ? (
                filteredGalleryItems.length === 0 ? (
                  <div className="p-10 text-center text-[#006EFF]/70 space-y-2">
                    <p className="m-0 text-[15px]">
                      No receipts match the current filter.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        setReceiptsFilter("all");
                        setCategoryFilter("all");
                        setSectionFilter("all");
                        setSearchQuery("");
                      }}
                      className="shoebox-link text-[13.5px] text-[#006EFF] cursor-pointer"
                    >
                      Clear filters
                    </button>
                  </div>
                ) : (
                  <div className="p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                    {filteredGalleryItems.map(
                      ({
                        photo,
                        matchedForYear,
                        excludedRowsForYear,
                        activeEntryCount,
                        hasDuplicateFlag,
                        hasOverlappingMultiEntry,
                        hasExcludedRows,
                        needsDuplicateReview,
                        firstComparePair,
                        firstExcludedPair,
                        primaryRow,
                        isParsing,
                        isError,
                        isUnparsed,
                        isVerified,
                        hasManualReviewOverride,
                        photoTotal,
                      }) => {
                        const isPdf =
                          photo.mimeType === "application/pdf" ||
                          photo.name.toLowerCase().endsWith(".pdf");
                        const firstMethod = primaryRow?.parse_method;
                        const isSelected = selectedPhotoIds.has(photo.id);

                        return (
                          <div
                            key={photo.id}
                            onClick={() => handleInspectPhoto(photo)}
                            className={`group bg-[#F2F7FF]/70 rounded-[12px] border overflow-hidden cursor-pointer transition shadow-xs flex flex-col ${
                              isSelected
                                ? "border-[#006EFF] ring-2 ring-[#006EFF]"
                                : needsDuplicateReview
                                ? "border-amber-400 hover:border-amber-600 ring-1 ring-amber-300/70"
                                : isVerified
                                ? "border-emerald-300 hover:border-emerald-500"
                                : "border-[#006EFF]/20 hover:border-[#006EFF]"
                            }`}
                          >
                            {/* Thumbnail Preview Area */}
                            <div className="w-full h-44 shrink-0 bg-black/5 relative overflow-hidden flex items-center justify-center">
                              {isPdf ? (
                                <div className="flex flex-col items-center justify-center text-[#006EFF] px-3 text-center">
                                  <span className="font-mono text-[12px] bg-[#006EFF] text-white px-2.5 py-0.5 rounded">
                                    PDF
                                  </span>
                                  <span className="text-[12px] mt-2 truncate max-w-[180px]">
                                    {photo.displayName}
                                  </span>
                                </div>
                              ) : (
                                <GalleryImageThumb photo={photo} />
                              )}

                              <div
                                className="absolute top-2 left-2 flex items-center gap-1.5"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <label
                                  title={
                                    isSelected
                                      ? "Deselect receipt"
                                      : "Select receipt for batch action"
                                  }
                                  className="inline-flex items-center justify-center w-6 h-6 rounded bg-white/95 hover:bg-white border border-[#006EFF]/35 shadow-sm cursor-pointer"
                                >
                                  <input
                                    type="checkbox"
                                    checked={isSelected}
                                    onChange={() => toggleSelectPhoto(photo.id)}
                                    className="w-3.5 h-3.5 accent-[#006EFF] cursor-pointer"
                                  />
                                </label>
                                <span className="bg-[#006EFF] text-white text-[11px] px-2 py-0.5 rounded font-mono shadow-xs">
                                  #{photo.globalIndex}
                                </span>
                              </div>

                              <div className="absolute top-2 right-2 flex flex-wrap justify-end items-center gap-1 max-w-[70%]">
                                {hasOverlappingMultiEntry ? (
                                  <span
                                    title={`This photo has ${activeEntryCount} overlapping OCR scans — click Keep 1 or Compare`}
                                    className="text-[10.5px] px-2 py-0.5 rounded font-semibold bg-amber-600 text-white shadow-xs"
                                  >
                                    ⚠ {activeEntryCount}× scans
                                  </span>
                                ) : hasDuplicateFlag ? (
                                  <span
                                    title="Flagged for duplicate review — click Compare to review side-by-side"
                                    className="text-[10.5px] px-2 py-0.5 rounded font-semibold bg-amber-600 text-white shadow-xs"
                                  >
                                    ⚠ Duplicate
                                  </span>
                                ) : receiptsFilter === "excluded_restorable" && hasExcludedRows ? (
                                  <span
                                    title={`${excludedRowsForYear.length} excluded duplicate ${excludedRowsForYear.length === 1 ? "entry" : "entries"} preserved — click Compare or Inspect to restore`}
                                    className="text-[10.5px] px-2 py-0.5 rounded font-semibold bg-slate-600 text-white shadow-xs"
                                  >
                                    {excludedRowsForYear.length} excluded
                                  </span>
                                ) : activeEntryCount > 1 ? (
                                  <span
                                    title={`${activeEntryCount} distinct receipts detected on this photo`}
                                    className="text-[10.5px] px-2 py-0.5 rounded font-medium bg-sky-600 text-white shadow-xs"
                                  >
                                    {activeEntryCount} receipts
                                  </span>
                                ) : null}
                                {isVerified ? (
                                  <span className="text-[10.5px] px-2 py-0.5 rounded font-medium bg-emerald-600 text-white shadow-xs">
                                    ✓ Verified
                                  </span>
                                ) : hasManualReviewOverride ? (
                                  <span className="text-[10.5px] px-2 py-0.5 rounded font-medium bg-amber-500 text-white shadow-xs">
                                    ⚑ Review
                                  </span>
                                ) : null}
                                {isParsing ? (
                                  <span className="text-[10.5px] px-2 py-0.5 rounded font-medium bg-amber-500 text-white">
                                    Parsing…
                                  </span>
                                ) : isError ? (
                                  <span className="text-[10.5px] px-2 py-0.5 rounded font-medium bg-red-600 text-white">
                                    Parse Error
                                  </span>
                                ) : isUnparsed ? (
                                  <span className="text-[10.5px] px-2 py-0.5 rounded font-medium bg-slate-700 text-white">
                                    Unparsed
                                  </span>
                                ) : firstMethod ? (
                                  <span
                                    className={`text-[10.5px] px-2 py-0.5 rounded font-medium ${
                                      firstMethod === "ai_fallback"
                                        ? "bg-blue-600 text-white"
                                        : "bg-emerald-700 text-white"
                                    }`}
                                  >
                                    {firstMethod === "ai_fallback" ? "AI Free" : "Local"}
                                  </span>
                                ) : null}
                              </div>

                              {/* Zoom & Rotate overlay controls */}
                              <div
                                className="absolute bottom-2 right-2 flex items-center gap-1.5"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {!isPdf &&
                                  ((photo.rotation ?? 0) % 360 + 360) % 360 !== 0 &&
                                  onSavePhotoAndVerify && (
                                    <button
                                      type="button"
                                      title="Save rotated picture & verify"
                                      onClick={() => {
                                        void onSavePhotoAndVerify(photo.id, {
                                          markVerified: matchedForYear.length > 0,
                                          markAllRowsOnPhoto: true,
                                        });
                                      }}
                                      className="bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] px-2 py-1 rounded shadow-sm cursor-pointer font-medium"
                                    >
                                      Save ↻
                                    </button>
                                  )}
                                {!isPdf && onRotatePhoto && (
                                  <button
                                    type="button"
                                    title="Rotate 90°"
                                    onClick={() => onRotatePhoto(photo.id, 90)}
                                    className="bg-white/95 hover:bg-white text-[#006EFF] border border-[#006EFF]/30 text-[12px] px-2 py-1 rounded shadow-sm cursor-pointer font-medium"
                                  >
                                    ↻
                                  </button>
                                )}
                                <button
                                  type="button"
                                  title="Zoom & Preview"
                                  onClick={() => setPreviewPhotoId(photo.id)}
                                  className="bg-[#006EFF] hover:bg-[#0052cc] text-white text-[11.5px] px-2.5 py-1 rounded shadow-sm cursor-pointer font-medium"
                                >
                                  ⤢ Zoom
                                </button>
                              </div>
                            </div>

                            {/* Metadata & Quick Actions */}
                            <div className="p-3.5 flex flex-col justify-between flex-1 gap-2 bg-white">
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="text-[14px] font-medium text-[#006EFF] truncate">
                                    {primaryRow?.merchant || photo.displayName}
                                  </div>
                                  <div className="text-[12px] text-[#006EFF]/70 tabular-nums mt-0.5">
                                    {primaryRow?.date
                                      ? formatDisplayDate(primaryRow.date)
                                      : isParsing
                                      ? "Parsing in progress…"
                                      : "No date extracted yet"}
                                  </div>
                                </div>
                                <div className="text-[15px] font-semibold text-[#006EFF] tabular-nums shrink-0">
                                  {formatCurrencyAmount(
                                    photoTotal,
                                    reconciliation.mainCurrency
                                  )}
                                </div>
                              </div>

                              {/* Inline Category + Schedule C Section + Actions */}
                              <div
                                className="flex flex-col gap-2 pt-2 border-t border-[#006EFF]/10"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {primaryRow ? (
                                  <div className="grid grid-cols-2 gap-1.5">
                                    <select
                                      value={primaryRow.category}
                                      aria-label="Receipt category"
                                      onChange={(e) =>
                                        onUpdateRow(primaryRow.row, (prev) => ({
                                          ...prev,
                                          category: e.target.value as ReceiptCategory,
                                        }))
                                      }
                                      className="bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/20 rounded px-2 py-1 text-[11.5px] font-medium outline-none w-full"
                                    >
                                      {CATEGORIES.map((c) => (
                                        <option key={c} value={c}>
                                          {c}
                                        </option>
                                      ))}
                                    </select>
                                    <select
                                      value={resolveScheduleCLine(
                                        primaryRow.schedule_c_line,
                                        primaryRow.merchant,
                                        primaryRow.category
                                      )}
                                      aria-label="Schedule C section"
                                      onChange={(e) => {
                                        const nextLine = Number(e.target.value);
                                        onUpdateRow(primaryRow.row, (prev) => ({
                                          ...prev,
                                          schedule_c_line: nextLine,
                                        }));
                                      }}
                                      className="bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/20 rounded px-2 py-1 text-[11.5px] font-medium outline-none w-full"
                                    >
                                      {SCHEDULE_C_SECTIONS.map((sec) => (
                                        <option key={sec.line} value={sec.line}>
                                          {sec.line}. {sec.name}
                                        </option>
                                      ))}
                                    </select>
                                  </div>
                                ) : (
                                  <span className="text-[11.5px] text-[#006EFF]/75">
                                    {matchedForYear.length} items
                                  </span>
                                )}

                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => handleInspectPhoto(photo)}
                                      className="shoebox-link text-[12px] text-[#006EFF] font-medium cursor-pointer"
                                    >
                                      Inspect
                                    </button>
                                      {firstComparePair ? (
                                        <button
                                          type="button"
                                          title="Open side-by-side duplicate comparison"
                                          onClick={() => setComparePair(firstComparePair)}
                                          className="text-[11px] bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 px-2 py-0.5 rounded font-medium cursor-pointer transition"
                                        >
                                          ⚖ Compare
                                        </button>
                                      ) : receiptsFilter === "excluded_restorable" &&
                                        firstExcludedPair ? (
                                        <button
                                          type="button"
                                          title="Compare excluded duplicate entry side-by-side or restore it"
                                          onClick={() => setComparePair(firstExcludedPair)}
                                          className="text-[11px] bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 px-2 py-0.5 rounded font-medium cursor-pointer transition"
                                        >
                                          ⚖ Compare / Restore
                                        </button>
                                      ) : null}
                                      {hasOverlappingMultiEntry && onKeepOnlyRowOnPhoto && (
                                        <button
                                          type="button"
                                          disabled={isPersistingAction}
                                          title={`Keep 1 best entry and exclude ${activeEntryCount - 1} overlapping repeated entries from totals`}
                                          onClick={async () => {
                                            if (isPersistingAction) return;
                                            setIsPersistingAction(true);
                                            try {
                                              const res = await onKeepOnlyRowOnPhoto(photo.id);
                                              if (!res.persisted) {
                                                showActionNotice(
                                                  `Photo #${photo.globalIndex}: server did not confirm deduplication save.`,
                                                  true
                                                );
                                                return;
                                              }
                                              if (res.excludedCount > 0) {
                                                showActionNotice(
                                                  `Photo #${photo.globalIndex}: kept 1 entry and excluded ${res.excludedCount} repeated ${
                                                    res.excludedCount === 1
                                                      ? "entry"
                                                      : "entries"
                                                  } (saved to server).`
                                                );
                                              }
                                            } finally {
                                              setIsPersistingAction(false);
                                            }
                                          }}
                                          className="text-[11px] bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white px-2 py-0.5 rounded font-medium cursor-pointer transition"
                                        >
                                          Keep 1
                                        </button>
                                      )}
                                      {primaryRow && onBulkUpdatePhotos && (
                                        <button
                                          type="button"
                                          disabled={isPersistingAction}
                                          onClick={async () => {
                                            if (isPersistingAction) return;
                                            setIsPersistingAction(true);
                                            try {
                                              const targetVerified = !isVerified;
                                              const res = await onBulkUpdatePhotos([photo.id], {
                                                checked: targetVerified,
                                                verified: targetVerified,
                                              });
                                              if (!res.persisted) {
                                                showActionNotice(
                                                  `Photo #${photo.globalIndex}: could not confirm server save.`,
                                                  true
                                                );
                                              } else {
                                                showActionNotice(
                                                  targetVerified
                                                    ? `Photo #${photo.globalIndex} verified (saved to server) ✓`
                                                    : `Photo #${photo.globalIndex} unverified with manual override (saved to server).`
                                                );
                                              }
                                            } finally {
                                              setIsPersistingAction(false);
                                            }
                                          }}
                                          className={`text-[11px] px-2 py-0.5 rounded font-medium cursor-pointer transition border disabled:opacity-50 ${
                                            isVerified
                                              ? "bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-amber-50 hover:text-amber-900 hover:border-amber-400"
                                              : "bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600"
                                          }`}
                                          title={
                                            isVerified
                                              ? "Click to Unverify (persists manual review override)"
                                              : "Click to mark Verified"
                                          }
                                        >
                                          {isVerified ? "✓ Verified" : "✓ Verify"}
                                        </button>
                                      )}
                                      {onReparsePhotos && (
                                        <button
                                          type="button"
                                          disabled={isReading}
                                          onClick={() =>
                                            onReparsePhotos([photo.id], { forceAi: true })
                                          }
                                          className="text-[11px] bg-[#F2F7FF] hover:bg-[#E5F0FF] disabled:opacity-50 text-[#006EFF] border border-[#006EFF]/25 px-2 py-0.5 rounded font-medium cursor-pointer transition"
                                        >
                                          {isUnparsed ? "Parse AI" : "Re-parse"}
                                        </button>
                                      )}
                                    </div>

                                  {onDeletePhoto &&
                                    (confirmDeletePhotoId === photo.id ? (
                                      <span className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          onClick={() => {
                                            onDeletePhoto(photo.id);
                                            setConfirmDeletePhotoId(null);
                                          }}
                                          className="bg-red-600 text-white px-1.5 py-0.5 rounded text-[11px] font-medium cursor-pointer"
                                        >
                                          Confirm
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeletePhotoId(null)}
                                          className="text-[11px] text-[#006EFF]/70 cursor-pointer"
                                        >
                                          Cancel
                                        </button>
                                      </span>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeletePhotoId(photo.id)}
                                        className="text-[12px] text-red-600 hover:text-red-700 font-medium cursor-pointer"
                                      >
                                        Delete
                                      </button>
                                    ))}
                                </div>
                              </div>
                            </div>
                          </div>
                        );
                      }
                    )}
                  </div>
                )
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[13.5px]">
                    <thead>
                      <tr className="bg-[#F2F7FF] text-[#006EFF] border-b border-[#006EFF]/15">
                        <th className="py-3 pl-4 pr-2 w-10">
                          <input
                            type="checkbox"
                            aria-label="Select all visible receipts"
                            checked={allVisibleSelected}
                            onChange={handleToggleSelectAllVisible}
                            className="w-3.5 h-3.5 accent-[#006EFF] cursor-pointer align-middle"
                          />
                        </th>
                        <th className="py-3 px-4 font-medium">#</th>
                        <th className="py-3 px-4 font-medium">Date</th>
                        <th className="py-3 px-4 font-medium">Merchant / File</th>
                        <th className="py-3 px-4 font-medium">Category</th>
                        <th className="py-3 px-4 font-medium">Schedule C Section</th>
                        <th className="py-3 px-4 font-medium">Status</th>
                        <th className="py-3 px-4 font-medium text-right">Total</th>
                        <th className="py-3 px-4 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#006EFF]/10">
                      {filteredTableRows.map((row) => {
                        const matchedPhoto = photos.find((p) =>
                          row.source_photo_id
                            ? p.id === row.source_photo_id
                            : p.globalIndex === row.photo_index
                        );
                        const isSelected = matchedPhoto
                          ? selectedPhotoIds.has(matchedPhoto.id)
                          : false;
                        return (
                          <tr
                            key={row.id}
                            onClick={() => setSelectedRowNumber(row.row)}
                            className={`hover:bg-[#F2F7FF]/60 transition cursor-pointer ${
                              row.excluded ? "opacity-50 line-through" : ""
                            } ${isSelected ? "bg-[#E5F0FF]/55" : ""}`}
                          >
                            <td
                              className="py-3 pl-4 pr-2"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {matchedPhoto && (
                                <input
                                  type="checkbox"
                                  aria-label={`Select receipt #${row.row}`}
                                  checked={isSelected}
                                  onChange={() => toggleSelectPhoto(matchedPhoto.id)}
                                  className="w-3.5 h-3.5 accent-[#006EFF] cursor-pointer align-middle"
                                />
                              )}
                            </td>
                            <td className="py-3 px-4 font-mono text-[#006EFF]/80">
                              {row.row}
                            </td>
                            <td className="py-3 px-4 whitespace-nowrap text-[#006EFF]">
                              {formatDisplayDate(row.date)}
                            </td>
                            <td className="py-3 px-4 font-medium text-[#006EFF]">
                              <div>{row.merchant || "Needs review"}</div>
                              {row.primary_flag_label && (
                                <span className="text-[11.5px] text-amber-700 font-normal">
                                  {row.primary_flag_label}
                                </span>
                              )}
                            </td>
                            <td
                              className="py-3 px-4"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <select
                                value={row.category}
                                onChange={(e) =>
                                  onUpdateRow(row.row, (prev) => ({
                                    ...prev,
                                    category: e.target.value as ReceiptCategory,
                                  }))
                                }
                                className="bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/20 rounded px-2 py-1 text-[13px] outline-none"
                              >
                                {CATEGORIES.map((c) => (
                                  <option key={c} value={c}>
                                    {c}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td
                              className="py-3 px-4"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <select
                                value={resolveScheduleCLine(
                                  row.schedule_c_line,
                                  row.merchant,
                                  row.category
                                )}
                                onChange={(e) => {
                                  const nextLine = Number(e.target.value);
                                  onUpdateRow(row.row, (prev) => ({
                                    ...prev,
                                    schedule_c_line: nextLine,
                                  }));
                                }}
                                className="bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/20 rounded px-2 py-1 text-[12.5px] outline-none max-w-[200px]"
                              >
                                {SCHEDULE_C_SECTIONS.map((sec) => (
                                  <option key={sec.line} value={sec.line}>
                                    {sec.line}. {sec.name}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="py-3 px-4">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {row.is_verified ? (
                                  <span className="inline-block text-[11px] font-medium px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200">
                                    ✓ Verified
                                  </span>
                                ) : row.verification_status === "manual_review" ? (
                                  <span className="inline-block text-[11px] font-medium px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300">
                                    ⚑ Manual Review
                                  </span>
                                ) : (
                                  <span className="inline-block text-[11px] font-medium px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                                    Needs Check
                                  </span>
                                )}
                                {row.excluded && (
                                  <span className="inline-block text-[11px] font-medium px-2 py-0.5 rounded bg-slate-200 text-slate-700">
                                    Excluded
                                  </span>
                                )}
                                {row.duplicate_classification &&
                                  row.duplicate_classification !== "separate_purchase" && (
                                    <span className="inline-block text-[11px] font-medium px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300">
                                      {getDuplicateClassificationLabel(
                                        row.duplicate_classification
                                      )}
                                      {typeof row.duplicate_confidence === "number"
                                        ? ` ${row.duplicate_confidence}%`
                                        : ""}
                                    </span>
                                  )}
                                <span
                                  className={`inline-block text-[11px] font-medium px-2 py-0.5 rounded ${
                                    row.parse_method === "ai_fallback"
                                      ? "bg-blue-100 text-[#006EFF]"
                                      : "bg-slate-100 text-slate-700"
                                  }`}
                                >
                                  {getParseMethodLabel(row.parse_method)}
                                </span>
                              </div>
                            </td>
                            <td className="py-3 px-4 text-right font-medium tabular-nums text-[#006EFF]">
                              {formatCurrencyAmount(
                                row.converted_main_total !== null
                                  ? row.converted_main_total
                                  : row.code_calculated_total,
                                reconciliation.mainCurrency
                              )}
                            </td>
                            <td
                              className="py-3 px-4 text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {(() => {
                                  const rowPair = row.excluded
                                    ? excludedRestorePairs.find(
                                        (p) => p.candidateId === row.id
                                      )
                                    : duplicatePairs.find(
                                        (p) =>
                                          p.primaryId === row.id ||
                                          p.candidateId === row.id
                                      );
                                  return (
                                    <>
                                      {rowPair && (
                                        <button
                                          type="button"
                                          onClick={() => setComparePair(rowPair)}
                                          className={`text-[12px] px-2 py-1 rounded font-medium cursor-pointer border ${
                                            row.excluded
                                              ? "bg-slate-100 hover:bg-slate-200 text-slate-800 border-slate-300"
                                              : "bg-amber-100 hover:bg-amber-200 text-amber-950 border-amber-400"
                                          }`}
                                        >
                                          ⚖ Compare
                                        </button>
                                      )}
                                      {row.excluded && onDuplicateReviewAction && (
                                        <button
                                          type="button"
                                          disabled={isPersistingAction}
                                          onClick={async () => {
                                            if (isPersistingAction) return;
                                            setIsPersistingAction(true);
                                            try {
                                              const primaryId =
                                                rowPair?.primaryId ?? row.id;
                                              const res =
                                                await onDuplicateReviewAction(
                                                  "restore_excluded",
                                                  primaryId,
                                                  row.id
                                                );
                                              showActionNotice(
                                                res.message,
                                                !res.ok
                                              );
                                            } finally {
                                              setIsPersistingAction(false);
                                            }
                                          }}
                                          className="text-[12px] px-2 py-1 rounded font-medium cursor-pointer bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white"
                                        >
                                          ↺ Restore
                                        </button>
                                      )}
                                    </>
                                  );
                                })()}
                                <button
                                  type="button"
                                  disabled={isPersistingAction}
                                  onClick={async () => {
                                    if (isPersistingAction) return;
                                    setIsPersistingAction(true);
                                    try {
                                      const nextMode = row.is_verified
                                        ? "unverify"
                                        : "verify";
                                      if (onSetRowVerification) {
                                        const res = await onSetRowVerification(
                                          row.row,
                                          nextMode
                                        );
                                        showActionNotice(res.message, !res.ok);
                                      } else {
                                        onUpdateRow(row.row, (prev) => ({
                                          ...prev,
                                          checked: !row.is_verified,
                                        }));
                                      }
                                    } finally {
                                      setIsPersistingAction(false);
                                    }
                                  }}
                                  className={`text-[12px] px-2 py-1 rounded font-medium cursor-pointer border disabled:opacity-50 ${
                                    row.is_verified
                                      ? "bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-amber-50 hover:text-amber-900 hover:border-amber-400"
                                      : "bg-emerald-600 hover:bg-emerald-700 text-white border-emerald-600"
                                  }`}
                                >
                                  {row.is_verified ? "✓ Verified" : "✓ Verify"}
                                </button>
                                {matchedPhoto && onReparsePhotos && (
                                  <button
                                    type="button"
                                    disabled={isReading}
                                    onClick={() =>
                                      onReparsePhotos([matchedPhoto.id], { forceAi: true })
                                    }
                                    className="text-[12px] text-[#006EFF] bg-[#F2F7FF] hover:bg-[#E5F0FF] disabled:opacity-50 px-2 py-1 rounded border border-[#006EFF]/25 cursor-pointer"
                                  >
                                    Re-parse
                                  </button>
                                )}
                                {matchedPhoto && (
                                  <button
                                    type="button"
                                    onClick={() => setPreviewPhotoId(matchedPhoto.id)}
                                    className="text-[12.5px] text-[#006EFF] bg-[#F2F7FF] hover:bg-[#E5F0FF] px-2 py-1 rounded border border-[#006EFF]/25 cursor-pointer"
                                  >
                                    ⤢ Zoom
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setSelectedRowNumber(row.row)}
                                  className="shoebox-link text-[13px] text-[#006EFF] font-medium cursor-pointer"
                                >
                                  Inspect / Edit
                                </button>
                                {onDeleteRow &&
                                  (confirmDeleteRowId === row.id ? (
                                    <span className="inline-flex items-center gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          onDeleteRow(row.id);
                                          setConfirmDeleteRowId(null);
                                          if (selectedRowNumber === row.row) {
                                            setSelectedRowNumber(null);
                                          }
                                        }}
                                        className="bg-red-600 text-white px-2 py-0.5 rounded text-[12px] font-medium hover:bg-red-700 cursor-pointer"
                                      >
                                        Confirm Delete
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteRowId(null)}
                                        className="text-[12px] text-[#006EFF]/70 hover:text-[#006EFF] cursor-pointer"
                                      >
                                        Cancel
                                      </button>
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteRowId(row.id)}
                                      className="text-[13px] text-red-600 hover:text-red-700 font-medium cursor-pointer"
                                    >
                                      Delete
                                    </button>
                                  ))}
                              </div>
                            </td>
                          </tr>
                        );
                      })}

                      {/* Also include any parsing / unparsed / error photos that don't have a parsed row yet */}
                      {categoryFilter === "all" &&
                        sectionFilter === "all" &&
                        receiptsFilter !== "needs_check" &&
                        receiptsFilter !== "verified" &&
                        unparsedOrParsingPhotos
                          .filter(({ photo }) => {
                            const q = searchQuery.trim().toLowerCase();
                            if (!q) return true;
                            return (
                              photo.displayName.toLowerCase().includes(q) ||
                              photo.name.toLowerCase().includes(q) ||
                              `#${photo.globalIndex}`.includes(q)
                            );
                          })
                          .map(({ photo, isParsing, isError }) => {
                            const isSelected = selectedPhotoIds.has(photo.id);
                            return (
                              <tr
                                key={photo.id}
                                onClick={() => handleInspectPhoto(photo)}
                                className={`hover:bg-[#F2F7FF]/70 transition cursor-pointer ${
                                  isSelected ? "bg-[#E5F0FF]/65" : "bg-[#F2F7FF]/35"
                                }`}
                              >
                                <td
                                  className="py-3 pl-4 pr-2"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    aria-label={`Select file #${photo.globalIndex}`}
                                    checked={isSelected}
                                    onChange={() => toggleSelectPhoto(photo.id)}
                                    className="w-3.5 h-3.5 accent-[#006EFF] cursor-pointer align-middle"
                                  />
                                </td>
                                <td className="py-3 px-4 font-mono text-[#006EFF]/70">
                                  #{photo.globalIndex}
                                </td>
                                <td className="py-3 px-4 whitespace-nowrap text-[#006EFF]/60">
                                  —
                                </td>
                                <td className="py-3 px-4 font-medium text-[#006EFF]">
                                  <div>{photo.displayName}</div>
                                  <span className="text-[11.5px] text-[#006EFF]/65 font-normal">
                                    {isParsing
                                      ? "Parsing in progress — click to preview or edit"
                                      : isError
                                      ? photo.errorText || "Parse error — click to inspect"
                                      : "Unparsed — click Parse AI or click to preview"}
                                  </span>
                                </td>
                                <td className="py-3 px-4 text-[#006EFF]/60">—</td>
                                <td className="py-3 px-4 text-[#006EFF]/60">—</td>
                                <td className="py-3 px-4">
                                  <span
                                    className={`inline-block text-[11.5px] font-medium px-2 py-0.5 rounded ${
                                      isParsing
                                        ? "bg-amber-100 text-amber-800"
                                        : isError
                                        ? "bg-red-100 text-red-800"
                                        : "bg-slate-100 text-slate-700"
                                    }`}
                                  >
                                    {isParsing ? "Parsing…" : isError ? "Error" : "Unparsed"}
                                  </span>
                                </td>
                                <td className="py-3 px-4 text-right font-medium tabular-nums text-[#006EFF]/60">
                                  —
                                </td>
                                <td
                                  className="py-3 px-4 text-right whitespace-nowrap"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="inline-flex items-center justify-end gap-3">
                                    {onReparsePhotos && (
                                      <button
                                        type="button"
                                        disabled={isReading}
                                        onClick={() =>
                                          onReparsePhotos([photo.id], { forceAi: true })
                                        }
                                        className="text-[12px] bg-[#006EFF] hover:bg-[#0052cc] disabled:opacity-50 text-white px-2.5 py-1 rounded font-medium cursor-pointer"
                                      >
                                        Parse AI
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => setPreviewPhotoId(photo.id)}
                                      className="text-[12.5px] text-[#006EFF] bg-[#F2F7FF] hover:bg-[#E5F0FF] px-2 py-1 rounded border border-[#006EFF]/25 cursor-pointer"
                                    >
                                      ⤢ Zoom
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleInspectPhoto(photo)}
                                      className="shoebox-link text-[13px] text-[#006EFF] font-medium cursor-pointer"
                                    >
                                      Inspect / Edit
                                    </button>
                                    {onDeletePhoto && (
                                      <button
                                        type="button"
                                        onClick={() => onDeletePhoto(photo.id)}
                                        className="text-[13px] text-red-600 hover:text-red-700 font-medium cursor-pointer"
                                      >
                                        Delete
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {activeSaasTab === "categories" && (
            <div className="space-y-6">
              <div className="bg-white p-6 rounded-[16px] border border-[#006EFF]/15 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
                  <div>
                    <h2 className="text-[20px] font-medium text-[#006EFF] m-0">
                      Expense Categories (
                      {selectedTaxYear === "all"
                        ? "All Years"
                        : `Tax Year ${selectedTaxYear}`}
                      )
                    </h2>
                    <p className="m-0 text-[13px] text-[#006EFF]/70 mt-0.5">
                      Automatically grouped into 7 IRS Schedule C categories. Click any card to view those receipts.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    {onRecategorizeAll && computedRows.length > 0 && (
                      <button
                        type="button"
                        onClick={onRecategorizeAll}
                        className="bg-[#F2F7FF] hover:bg-[#E5F0FF] text-[#006EFF] border border-[#006EFF]/30 px-4 py-2 rounded-[8px] text-[13.5px] font-medium cursor-pointer"
                      >
                        Auto-Categorize All
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setIsScheduleCModalOpen(true)}
                      className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[13.5px] font-medium hover:bg-[#0052cc] cursor-pointer"
                    >
                      Open Schedule C Form
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                  {CATEGORIES.map((cat) => {
                    const catRows = filteredRows.filter(
                      (r) => !r.excluded && r.category === cat
                    );
                    const verifiedCatRows = catRows.filter((r) => r.is_verified);
                    const unverifiedCatRows = catRows.filter((r) => !r.is_verified);
                    const verifiedCatCount = verifiedCatRows.length;
                    const needsCheckCatCount = unverifiedCatRows.length;
                    const verifiedCatTotal = verifiedCatRows.reduce(
                      (sum, r) =>
                        sum +
                        (r.converted_main_total !== null
                          ? r.converted_main_total
                          : r.code_calculated_total),
                      0
                    );
                    const unverifiedCatTotal = unverifiedCatRows.reduce(
                      (sum, r) =>
                        sum +
                        (r.converted_main_total !== null
                          ? r.converted_main_total
                          : r.code_calculated_total),
                      0
                    );
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => {
                          setCategoryFilter(cat);
                          setReceiptsFilter("all");
                          setActiveSaasTab("receipts");
                        }}
                        className="text-left bg-[#F2F7FF]/60 hover:bg-[#E5F0FF] p-5 rounded-[12px] border border-[#006EFF]/15 hover:border-[#006EFF]/40 flex flex-col justify-between transition cursor-pointer"
                      >
                        <div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[12px] font-mono-badge text-[#006EFF]/70 uppercase">
                              {cat}
                            </span>
                            {catRows.length > 0 && needsCheckCatCount === 0 && (
                              <span className="text-[10.5px] font-medium bg-emerald-100 text-emerald-800 px-1.5 py-0.5 rounded">
                                ✓ All verified
                              </span>
                            )}
                          </div>
                          <div className="text-[26px] font-medium text-[#006EFF] mt-1 tabular-nums">
                            {formatCurrencyAmount(
                              verifiedCatTotal,
                              reconciliation.mainCurrency
                            )}
                          </div>
                          <div className="text-[11px] text-emerald-700 font-medium">
                            Verified total
                          </div>
                          {unverifiedCatTotal > 0 && (
                            <div className="text-[11.5px] text-amber-700 font-medium mt-0.5 tabular-nums">
                              +{formatCurrencyAmount(unverifiedCatTotal, reconciliation.mainCurrency)}{" "}
                              unverified pending
                            </div>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[12px] text-[#006EFF]/75 mt-2">
                          <span>
                            {catRows.length}{" "}
                            {catRows.length === 1 ? "receipt" : "receipts"} →
                          </span>
                          {catRows.length > 0 && (
                            <span
                              className={
                                needsCheckCatCount === 0
                                  ? "text-emerald-700 font-medium"
                                  : "text-amber-700 font-medium"
                              }
                            >
                              {verifiedCatCount}/{catRows.length} verified
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Learned Vendor Category Rules Panel */}
              <div className="bg-white p-6 rounded-[16px] border border-[#006EFF]/15 shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                  <div>
                    <h3 className="text-[17px] font-medium text-[#006EFF] m-0">
                      Learned Vendor Category &amp; Schedule C Rules ({Object.keys(vendorRules).length})
                    </h3>
                    <p className="m-0 text-[13px] text-[#006EFF]/70 mt-0.5">
                      Whenever you set a receipt&apos;s Category or Schedule C Section manually, SnapTax remembers that vendor and applies both across existing and future imports.
                    </p>
                  </div>
                </div>

                {Object.keys(vendorRules).length === 0 ? (
                  <p className="m-0 text-[13px] text-[#006EFF]/60 py-2">
                    No custom vendor rules yet — change any receipt&apos;s Category or Schedule C Section to teach SnapTax that vendor automatically.
                  </p>
                ) : (
                  <div className="divide-y divide-[#006EFF]/10 border border-[#006EFF]/15 rounded-[10px] overflow-hidden">
                    {Object.entries(vendorRules)
                      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
                      .map(([vKey, entry]) => {
                        const sec = getScheduleCSectionInfo(
                          entry.scheduleCLine ??
                            resolveScheduleCLine(
                              null,
                              entry.vendorName,
                              entry.category
                            )
                        );
                        return (
                          <div
                            key={vKey}
                            className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[13.5px] bg-[#F2F7FF]/40"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="font-medium text-[#006EFF] truncate">
                                {entry.vendorName}
                              </span>
                              <span className="text-[#006EFF]/50 text-[12px] font-mono">
                                ({vKey})
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              <span className="bg-[#E5F0FF] text-[#006EFF] px-2.5 py-0.5 rounded font-medium text-[12px]">
                                Line {sec.line} · {sec.name}
                              </span>
                              <span className="bg-white border border-[#006EFF]/20 text-[#006EFF] px-2.5 py-0.5 rounded font-medium text-[12px]">
                                {entry.category}
                              </span>
                              {onDeleteVendorRule && (
                                <button
                                  type="button"
                                  onClick={() => onDeleteVendorRule(vKey)}
                                  className="text-[12.5px] text-red-600 hover:text-red-700 font-medium cursor-pointer ml-1"
                                >
                                  Remove Rule
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            </div>
          )}

          {activeSaasTab === "bank_statements" && (
            <BankStatementsView
              statements={bankStatements}
              transactions={bankTransactions}
              receiptRows={computedRows}
              checkAmountRules={checkAmountRules}
              contractor1099Expenses={contractor1099Expenses}
              dbSync={dbSync}
              onSignInDbSync={onSignInDbSync}
              onManualDbSync={onManualDbSync}
              onRepairMisreadDebits={onRepairMisreadDebits}
              onUpsertCheckAmountRule={onUpsertCheckAmountRule}
              onDeleteCheckAmountRule={onDeleteCheckAmountRule}
              onApplyAllCheckRules={onApplyAllCheckRules}
              onUpsertContractor1099={onUpsertContractor1099}
              onDeleteContractor1099={onDeleteContractor1099}
              isParsing={isParsingBankStatements}
              parseStatusText={bankParseStatusText}
              parseWarnings={bankParseWarnings}
              parseError={bankParseError}
              onDismissNotice={() => onDismissBankNotice?.()}
              onUploadStatements={async (files) => {
                await onUploadBankStatements?.(files);
              }}
              onLoadSampleStatement={async () => {
                await onLoadSampleBankStatement?.();
              }}
              onUpdateTransaction={(txId, patch, opts) =>
                onUpdateBankTransaction?.(txId, patch, opts)
              }
              onBulkUpdateTransactions={(txIds, patch, opts) =>
                onBulkUpdateBankTransactions?.(txIds, patch, opts)
              }
              onDeleteStatement={(stmtId) => onDeleteBankStatement?.(stmtId)}
              onDeleteStatements={(stmtIds) => {
                if (onDeleteBankStatements) {
                  onDeleteBankStatements(stmtIds);
                } else {
                  stmtIds.forEach((id) => onDeleteBankStatement?.(id));
                }
              }}
              onOpenScheduleC={(yr) => {
                setSelectedTaxYear(yr);
                setIsScheduleCModalOpen(true);
              }}
            />
          )}

          {activeSaasTab === "ai_settings" && tokenMeter && (
            <AiSettingsPanel
              tokenMeter={tokenMeter}
              preferredModel={preferredModel}
              allowAiFallback={allowAiFallback}
              onChangePreferredModel={(m) => onChangePreferredModel?.(m)}
              onToggleAiFallback={() => onToggleAiFallback?.()}
              onRecordUsage={(delta, modelUsed, latencyMs) =>
                onRecordTokenUsage?.(delta, modelUsed, latencyMs)
              }
              onResetMeter={() => onResetTokenMeter?.()}
            />
          )}
        </div>
      </div>

      {/* Receipt Inspection / Editing Proof Drawer */}
      {selectedRow && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex justify-end">
          <div className="w-full max-w-3xl h-full shadow-2xl">
            <ProofPanel
              row={selectedRow}
              allRowsInPhoto={selectedPhotoRows}
              navigableRows={filteredRows}
              allRows={computedRows}
              photo={selectedRowPhoto}
              mainCurrency={reconciliation.mainCurrency}
              phase="active"
              onSelectRow={(rowNum) => setSelectedRowNumber(rowNum)}
              onUpdateRow={onUpdateRow}
              onSetRowVerification={onSetRowVerification}
              onOpenDuplicateCompare={(primaryId, candidateId) =>
                setComparePair({ primaryId, candidateId })
              }
              onRotatePhoto={onRotatePhoto}
              onSavePhotoAndVerify={onSavePhotoAndVerify}
              onUndoCropPhoto={onUndoCropPhoto}
              canUndoCrop={Boolean(
                selectedRowPhoto &&
                  undoableCropPhotoIds.includes(selectedRowPhoto.id)
              )}
              onKeepOnlyRowOnPhoto={onKeepOnlyRowOnPhoto}
              onOpenLightbox={
                selectedRowPhoto
                  ? () => setPreviewPhotoId(selectedRowPhoto.id)
                  : undefined
              }
              onDeleteRow={
                onDeleteRow
                  ? (rowId) => {
                      onDeleteRow(rowId);
                      setSelectedRowNumber(null);
                    }
                  : undefined
              }
              onClose={() => setSelectedRowNumber(null)}
            />
          </div>
        </div>
      )}

      {/* Side-by-Side Duplicate Comparison & Resolution Modal */}
      {comparePair &&
        (() => {
          const primaryRow = computedRows.find((r) => r.id === comparePair.primaryId);
          const candidateRow = computedRows.find(
            (r) => r.id === comparePair.candidateId
          );
          if (!primaryRow || !candidateRow) return null;
          const primaryPhoto = photos.find((p) =>
            primaryRow.source_photo_id
              ? p.id === primaryRow.source_photo_id
              : p.globalIndex === primaryRow.photo_index
          );
          const candidatePhoto = photos.find((p) =>
            candidateRow.source_photo_id
              ? p.id === candidateRow.source_photo_id
              : p.globalIndex === candidateRow.photo_index
          );
          const activeIdx = duplicatePairs.findIndex(
            (p) =>
              (p.primaryId === comparePair.primaryId &&
                p.candidateId === comparePair.candidateId) ||
              (p.primaryId === comparePair.candidateId &&
                p.candidateId === comparePair.primaryId)
          );
          const navList =
            activeIdx >= 0
              ? duplicatePairs
              : excludedRestorePairs.length > 0
              ? excludedRestorePairs
              : duplicatePairs;
          const pairIdx = navList.findIndex(
            (p) =>
              (p.primaryId === comparePair.primaryId &&
                p.candidateId === comparePair.candidateId) ||
              (p.primaryId === comparePair.candidateId &&
                p.candidateId === comparePair.primaryId)
          );
          return (
            <DuplicateReviewModal
              primaryRow={primaryRow}
              candidateRow={candidateRow}
              primaryPhoto={primaryPhoto}
              candidatePhoto={candidatePhoto}
              mainCurrency={reconciliation.mainCurrency}
              pairIndex={pairIdx >= 0 ? pairIdx : 0}
              totalPairs={Math.max(1, navList.length)}
              onPrevPair={
                navList.length > 1
                  ? () => {
                      const curr = pairIdx >= 0 ? pairIdx : 0;
                      const prev =
                        (curr - 1 + navList.length) % navList.length;
                      setComparePair(navList[prev]);
                    }
                  : undefined
              }
              onNextPair={
                navList.length > 1
                  ? () => {
                      const curr = pairIdx >= 0 ? pairIdx : 0;
                      const next = (curr + 1) % navList.length;
                      setComparePair(navList[next]);
                    }
                  : undefined
              }
              onAction={async (action, pId, cId) => {
                if (!onDuplicateReviewAction) {
                  return {
                    ok: false,
                    message: "Duplicate action handler unavailable.",
                  };
                }
                const res = await onDuplicateReviewAction(action, pId, cId);
                if (res.ok) {
                  showActionNotice(res.message, false);
                }
                return res;
              }}
              onInspectRow={(rowNum) => {
                setComparePair(null);
                setSelectedRowNumber(rowNum);
              }}
              onClose={() => setComparePair(null)}
            />
          );
        })()}

      {/* Fullscreen Zoom & Rotate Preview Modal */}
      {previewPhoto && (
        <ReceiptPreviewModal
          photo={previewPhoto}
          photos={photos}
          matchedRows={previewPhotoMatchedRows}
          mainCurrency={reconciliation.mainCurrency}
          onSelectPhoto={(photoId) => setPreviewPhotoId(photoId)}
          onRotatePhoto={onRotatePhoto}
          onSavePhotoAndVerify={onSavePhotoAndVerify}
          onInspectPhoto={(photo) => {
            setPreviewPhotoId(null);
            handleInspectPhoto(photo);
          }}
          onClose={() => setPreviewPhotoId(null)}
        />
      )}

      <TaxReportModal
        computedRows={computedRows}
        reconciliation={reconciliation}
        initialYear={selectedTaxYear === "all" ? "all" : selectedTaxYear}
        isOpen={isTaxReportModalOpen}
        onClose={() => setIsTaxReportModalOpen(false)}
      />

      <ScheduleCFormModal
        computedRows={computedRows}
        reconciliation={reconciliation}
        statements={bankStatements}
        bankTransactions={bankTransactions}
        contractor1099Expenses={contractor1099Expenses}
        initialYear={selectedTaxYear}
        isOpen={isScheduleCModalOpen}
        onClose={() => setIsScheduleCModalOpen(false)}
        onSelectScheduleCLine={(line) => {
          setSectionFilter(String(line));
          setCategoryFilter("all");
          setReceiptsFilter("all");
          setActiveSaasTab("receipts");
        }}
        onOpenBankStatements={() => setActiveSaasTab("bank_statements")}
      />
    </div>
  );
};
