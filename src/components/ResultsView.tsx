import React, { useMemo, useRef, useState } from "react";
import type {
  ComputedRow,
  FailedBatchInfo,
  MerchantTileData,
  ReceiptCategory,
  ReceiptRow,
  ReconciliationResult,
  UploadedPhoto,
} from "../types";
import {
  computeDuplicateCleanupPlan,
  formatCurrencyAmount,
  formatDisplayDate,
} from "../utils/engine";
import type {
  FreeGeminiModel,
  TokenMeterState,
  TokenUsageDelta,
} from "../utils/tokenMeter";
import { AiSettingsPanel } from "./AiSettingsPanel";
import type { ReadingPhase } from "./LandingView";
import { ProofPanel } from "./ProofPanel";
import { SaaSOverview } from "./SaaSOverview";
import { ScheduleCFormModal } from "./ScheduleCFormModal";
import { TaxReportModal } from "./TaxReportModal";

interface ResultsViewProps {
  photos: UploadedPhoto[];
  computedRows: ComputedRow[];
  merchantTiles: MerchantTileData[];
  reconciliation: ReconciliationResult;
  readingPhase?: ReadingPhase;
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
  onDeleteRow?: (rowId: string) => void;
  onDeleteRows?: (rowIds: string[]) => void;
  onDeletePhoto?: (photoId: string) => void;
  onChangeCostCenter?: (rowId: string, newCostCenter: string) => void;
  onAddFiles?: (files: FileList | File[]) => void;
  onOpenWorkspaceModal?: () => void;
  onNewPile: () => void;
  onLogout?: () => void;
  loggedInUsername?: string | null;
}

const CATEGORIES: ReceiptCategory[] = [
  "Meals",
  "Travel",
  "Lodging",
  "Office",
  "Other",
];

function getParseMethodLabel(method?: string): string {
  if (method === "local_pdf") return "Local PDF (0 AI)";
  if (method === "local_ocr") return "Local OCR (0 AI)";
  if (method === "ai_fallback") return "Gemini Free Tier";
  return "Local";
}

export const ResultsView: React.FC<ResultsViewProps> = ({
  photos,
  computedRows,
  reconciliation,
  readingPhase = "idle",
  failedBatches = [],
  allowAiFallback = true,
  preferredModel = "gemini-3.1-flash-lite",
  tokenMeter,
  onChangePreferredModel,
  onRecordTokenUsage,
  onResetTokenMeter,
  onToggleAiFallback,
  onRetryFailedBatches,
  onSwitchToLocalAndRetry,
  onUpdateRow,
  onDeleteRow,
  onDeleteRows,
  onDeletePhoto,
  onAddFiles,
  onNewPile,
  onLogout,
  loggedInUsername,
}) => {
  const addFilesInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const [activeSaasTab, setActiveSaasTab] = useState<
    "overview" | "receipts" | "categories" | "schedule_c" | "reports" | "ai_settings"
  >("overview");
  const [selectedTaxYear, setSelectedTaxYear] = useState<string>("all");
  const [isTaxReportModalOpen, setIsTaxReportModalOpen] = useState(false);
  const [isScheduleCModalOpen, setIsScheduleCModalOpen] = useState(false);
  const [selectedRowNumber, setSelectedRowNumber] = useState<number | null>(null);
  const [confirmDeleteRowId, setConfirmDeleteRowId] = useState<string | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<string[]>([]);
  const [showDuplicatesOnly, setShowDuplicatesOnly] = useState<boolean>(false);
  const [confirmBulkAction, setConfirmBulkAction] = useState<
    "duplicates" | "selected" | null
  >(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  const isReading = readingPhase !== "idle";

  // Filter rows for the selected tax year (or show all)
  const filteredRows = useMemo(() => {
    if (selectedTaxYear === "all") return computedRows;
    return computedRows.filter((r) => {
      if (!r.date) return false;
      return r.date.startsWith(selectedTaxYear);
    });
  }, [computedRows, selectedTaxYear]);

  // Group duplicate receipts (flagged + matching date/total with same or unreadable merchant)
  // and select the single best original row & file to keep per group.
  const duplicatePlan = useMemo(
    () => computeDuplicateCleanupPlan(filteredRows, photos),
    [filteredRows, photos]
  );

  const {
    keptOriginalIdSet,
    duplicateOfOriginalRowNumById,
    duplicateCopyIds,
    rawSameDateTotalOnlyIdSet,
    potentialDuplicateIdSet,
  } = duplicatePlan;

  const displayedReceiptRows = useMemo(() => {
    if (!showDuplicatesOnly) return filteredRows;
    return filteredRows.filter((r) => potentialDuplicateIdSet.has(r.id));
  }, [filteredRows, showDuplicatesOnly, potentialDuplicateIdSet]);

  const validSelectedIdSet = useMemo(() => {
    const validIds = new Set(filteredRows.map((r) => r.id));
    return new Set(selectedRowIds.filter((id) => validIds.has(id)));
  }, [filteredRows, selectedRowIds]);

  const allDisplayedSelected =
    displayedReceiptRows.length > 0 &&
    displayedReceiptRows.every((r) => validSelectedIdSet.has(r.id));

  const selectedRow = useMemo(
    () =>
      selectedRowNumber !== null
        ? computedRows.find((r) => r.row === selectedRowNumber) ?? null
        : null,
    [computedRows, selectedRowNumber]
  );

  const executeBulkDelete = (targetIds: string[]) => {
    if (targetIds.length === 0) return;
    const targetSet = new Set(targetIds);
    const remainingPotentialCount = Array.from(potentialDuplicateIdSet).filter(
      (id) => !targetSet.has(id)
    ).length;

    if (onDeleteRows) {
      onDeleteRows(targetIds);
    } else if (onDeleteRow) {
      targetIds.forEach((id) => onDeleteRow(id));
    }
    setSelectedRowIds((prev) => prev.filter((id) => !targetSet.has(id)));
    if (selectedRow && targetSet.has(selectedRow.id)) {
      setSelectedRowNumber(null);
    }
    if (confirmDeleteRowId && targetSet.has(confirmDeleteRowId)) {
      setConfirmDeleteRowId(null);
    }
    setConfirmBulkAction(null);
    if (showDuplicatesOnly && remainingPotentialCount <= 1) {
      setShowDuplicatesOnly(false);
    }
  };

  const selectedRowPhoto = useMemo(
    () =>
      selectedRow
        ? photos.find(
            (p) =>
              (selectedRow.source_photo_id &&
                p.id === selectedRow.source_photo_id) ||
              p.globalIndex === selectedRow.photo_index
          )
        : undefined,
    [photos, selectedRow]
  );

  const selectedPhotoRows = useMemo(
    () =>
      selectedRow
        ? computedRows.filter((r) => r.photo_index === selectedRow.photo_index)
        : [],
    [computedRows, selectedRow]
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
      onAddFiles(e.dataTransfer.files);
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
                onAddFiles(e.target.files);
                e.target.value = "";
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
                onAddFiles(e.target.files);
                e.target.value = "";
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
                {filteredRows.length}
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
          {photos.length > 0 && (
            <button
              type="button"
              onClick={onNewPile}
              className="w-full text-white/75 hover:text-white text-[13px] text-center block py-1 cursor-pointer"
            >
              Clear &amp; Start New Pile
            </button>
          )}
          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="w-full mt-2 text-white/60 hover:text-white text-[12.5px] text-center block py-1 cursor-pointer transition"
            >
              Log Out ({loggedInUsername || "admin"})
            </button>
          )}
        </div>
      </aside>

      {/* Main SaaS Content Area */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-white text-[#006EFF] relative">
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
          <div className="bg-[#E5F0FF] border-b border-[#006EFF]/20 px-6 py-3 flex items-center justify-between gap-4 text-[#006EFF] shrink-0">
            <div className="flex items-center gap-3 text-[14px] font-medium">
              <span className="inline-block w-3 h-3 rounded-full bg-[#006EFF] animate-pulse" />
              <span>
                {readingPhase === "reading_photos"
                  ? `Parsing ${completedPhotosCount} of ${photos.length} files locally first (PDF & OCR)${
                      allowAiFallback ? " — Gemini Free Tier only if needed" : ""
                    }…`
                  : readingPhase === "checking_duplicates"
                  ? "Checking duplicates in code (0 AI tokens)…"
                  : "Calculating totals & sorting by tax year…"}
              </span>
            </div>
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

        {/* SaaS Dashboard Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-6 bg-[#F2F7FF]/30">
          {activeSaasTab === "overview" && (
            <SaaSOverview
              photos={photos}
              computedRows={filteredRows}
              allComputedRows={computedRows}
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
              onDeletePhoto={onDeletePhoto}
              duplicateCount={duplicateCopyIds.length}
              onReviewDuplicates={() => {
                setShowDuplicatesOnly(true);
                setActiveSaasTab("receipts");
              }}
              onDeleteDuplicates={
                duplicateCopyIds.length > 0 && (onDeleteRows || onDeleteRow)
                  ? () => executeBulkDelete(duplicateCopyIds)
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
                      ? "All Years"
                      : `Tax Year ${selectedTaxYear}`}
                    )
                  </h2>
                  <p className="m-0 text-[13px] text-[#006EFF]/70 mt-0.5">
                    Click any row to open the original receipt picture, edit details, or recategorize it.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {potentialDuplicateIdSet.size > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowDuplicatesOnly((v) => !v);
                        setConfirmBulkAction(null);
                      }}
                      className={`px-3 py-2 rounded-[8px] text-[13px] font-medium border transition cursor-pointer ${
                        showDuplicatesOnly
                          ? "bg-amber-100 border-amber-400 text-amber-900"
                          : "bg-[#F2F7FF] border-[#006EFF]/25 text-[#006EFF] hover:bg-[#E5F0FF]"
                      }`}
                    >
                      {showDuplicatesOnly
                        ? "Show All Receipts"
                        : `Duplicates & Matches (${potentialDuplicateIdSet.size})`}
                    </button>
                  )}

                  {(onDeleteRows || onDeleteRow) &&
                    duplicateCopyIds.length > 0 &&
                    (confirmBulkAction === "duplicates" ? (
                      <div className="inline-flex items-center gap-1.5 bg-red-50 border border-red-200 px-2.5 py-1.5 rounded-[8px]">
                        <button
                          type="button"
                          onClick={() => executeBulkDelete(duplicateCopyIds)}
                          className="bg-red-600 text-white px-2.5 py-1 rounded text-[12.5px] font-medium hover:bg-red-700 cursor-pointer"
                        >
                          Keep {keptOriginalIdSet.size}{" "}
                          {keptOriginalIdSet.size === 1 ? "Original" : "Originals"}{" "}
                          &amp; Delete {duplicateCopyIds.length}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmBulkAction(null)}
                          className="text-[12.5px] text-gray-600 hover:text-gray-900 px-1.5 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="inline-flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmBulkAction("duplicates")}
                          className="bg-red-600 text-white px-3 py-2 rounded-[8px] text-[13px] font-medium hover:bg-red-700 transition cursor-pointer shadow-xs"
                        >
                          Delete {duplicateCopyIds.length}{" "}
                          {duplicateCopyIds.length === 1
                            ? "Duplicate"
                            : "Duplicates"}{" "}
                          (Keep Originals)
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedRowIds(duplicateCopyIds);
                            setShowDuplicatesOnly(true);
                            setConfirmBulkAction(null);
                          }}
                          className="bg-amber-50 border border-amber-300 text-amber-900 px-3 py-2 rounded-[8px] text-[13px] font-medium hover:bg-amber-100 transition cursor-pointer"
                        >
                          Select Duplicates ({duplicateCopyIds.length})
                        </button>
                      </div>
                    ))}

                  {(onDeleteRows || onDeleteRow) &&
                    validSelectedIdSet.size > 0 &&
                    (confirmBulkAction === "selected" ? (
                      <div className="inline-flex items-center gap-1.5 bg-red-50 border border-red-200 px-2.5 py-1.5 rounded-[8px]">
                        <button
                          type="button"
                          onClick={() =>
                            executeBulkDelete(Array.from(validSelectedIdSet))
                          }
                          className="bg-red-600 text-white px-2.5 py-1 rounded text-[12.5px] font-medium hover:bg-red-700 cursor-pointer"
                        >
                          Confirm Delete {validSelectedIdSet.size} Selected
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmBulkAction(null)}
                          className="text-[12.5px] text-gray-600 hover:text-gray-900 px-1.5 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setConfirmBulkAction("selected")}
                          className="bg-red-600 text-white px-3 py-2 rounded-[8px] text-[13px] font-medium hover:bg-red-700 transition cursor-pointer"
                        >
                          Delete Selected ({validSelectedIdSet.size})
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedRowIds([])}
                          className="text-[12.5px] text-[#006EFF]/75 hover:text-[#006EFF] px-2 py-2 cursor-pointer"
                        >
                          Clear
                        </button>
                      </div>
                    ))}

                  <button
                    type="button"
                    onClick={() => addFilesInputRef.current?.click()}
                    className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[13.5px] font-medium hover:bg-[#0052cc] cursor-pointer"
                  >
                    + Upload More Receipts
                  </button>
                </div>
              </div>

              {duplicateCopyIds.length > 0 && (
                <div className="px-6 py-2.5 bg-amber-50/70 border-b border-amber-200 flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-amber-950">
                  <span>
                    Showing{" "}
                    <strong className="text-emerald-800">
                      {keptOriginalIdSet.size}{" "}
                      {keptOriginalIdSet.size === 1 ? "original" : "originals"}
                    </strong>{" "}
                    to keep and{" "}
                    <strong className="text-amber-900">
                      {duplicateCopyIds.length} duplicate{" "}
                      {duplicateCopyIds.length === 1 ? "copy" : "copies"}
                    </strong>{" "}
                    safe to remove (original files stay in storage).
                  </span>
                </div>
              )}

              {displayedReceiptRows.length === 0 ? (
                <div className="p-12 text-center text-[#006EFF]/70 space-y-3">
                  <p className="m-0 text-[15px]">
                    {showDuplicatesOnly
                      ? "No duplicate or matching-amount receipts found."
                      : `No receipts found for ${
                          selectedTaxYear === "all"
                            ? "any year yet"
                            : `Tax Year ${selectedTaxYear}`
                        }.`}
                  </p>
                  {showDuplicatesOnly ? (
                    <button
                      type="button"
                      onClick={() => setShowDuplicatesOnly(false)}
                      className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[14px] font-medium cursor-pointer"
                    >
                      Show All Receipts
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => addFilesInputRef.current?.click()}
                      className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[14px] font-medium cursor-pointer"
                    >
                      Upload Receipts or PDFs
                    </button>
                  )}
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[13.5px]">
                    <thead>
                      <tr className="bg-[#F2F7FF] text-[#006EFF] border-b border-[#006EFF]/15">
                        <th className="py-3 pl-4 pr-2 w-10">
                          <input
                            type="checkbox"
                            aria-label="Select all visible receipts"
                            checked={allDisplayedSelected}
                            onChange={(e) => {
                              const visibleIds = displayedReceiptRows.map(
                                (r) => r.id
                              );
                              if (e.target.checked) {
                                setSelectedRowIds((prev) =>
                                  Array.from(new Set([...prev, ...visibleIds]))
                                );
                              } else {
                                const visibleSet = new Set(visibleIds);
                                setSelectedRowIds((prev) =>
                                  prev.filter((id) => !visibleSet.has(id))
                                );
                              }
                            }}
                            className="w-4 h-4 accent-[#006EFF] cursor-pointer align-middle"
                          />
                        </th>
                        <th className="py-3 px-3 font-medium">#</th>
                        <th className="py-3 px-4 font-medium">Date</th>
                        <th className="py-3 px-4 font-medium">Merchant</th>
                        <th className="py-3 px-4 font-medium">Category</th>
                        <th className="py-3 px-4 font-medium">Parsed By</th>
                        <th className="py-3 px-4 font-medium text-right">Total</th>
                        <th className="py-3 px-4 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#006EFF]/10">
                      {displayedReceiptRows.map((row) => {
                        const isChecked = validSelectedIdSet.has(row.id);
                        const isKeptOriginal = keptOriginalIdSet.has(row.id);
                        const duplicateOfOrigRowNum =
                          duplicateOfOriginalRowNumById.get(row.id);
                        const isRawSameAmountMatch =
                          rawSameDateTotalOnlyIdSet.has(row.id);

                        return (
                          <tr
                            key={row.id}
                            onClick={() => setSelectedRowNumber(row.row)}
                            className={`hover:bg-[#F2F7FF]/70 transition cursor-pointer ${
                              isChecked
                                ? "bg-[#E5F0FF]/55"
                                : duplicateOfOrigRowNum !== undefined
                                ? "bg-amber-50/45"
                                : isKeptOriginal
                                ? "bg-emerald-50/35"
                                : ""
                            } ${row.excluded ? "opacity-50 line-through" : ""}`}
                          >
                            <td
                              className="py-3 pl-4 pr-2"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                aria-label={`Select receipt #${row.row}`}
                                checked={isChecked}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedRowIds((prev) =>
                                      prev.includes(row.id)
                                        ? prev
                                        : [...prev, row.id]
                                    );
                                  } else {
                                    setSelectedRowIds((prev) =>
                                      prev.filter((id) => id !== row.id)
                                    );
                                  }
                                }}
                                className="w-4 h-4 accent-[#006EFF] cursor-pointer align-middle"
                              />
                            </td>
                            <td className="py-3 px-3 font-mono text-[#006EFF]/80">
                              {row.row}
                            </td>
                            <td className="py-3 px-4 whitespace-nowrap text-[#006EFF]">
                              {formatDisplayDate(row.date)}
                            </td>
                            <td className="py-3 px-4 font-medium text-[#006EFF]">
                              <div>{row.merchant || "Needs review"}</div>
                              {isKeptOriginal ? (
                                <>
                                  <span className="inline-block text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded mt-0.5">
                                    Original · keeping
                                  </span>
                                  {row.primary_flag_label &&
                                    !row.duplicate_of && (
                                      <span className="text-[11.5px] text-amber-700 font-normal block mt-0.5">
                                        {row.primary_flag_label}
                                      </span>
                                    )}
                                </>
                              ) : duplicateOfOrigRowNum !== undefined ? (
                                <span className="text-[11.5px] text-amber-800 font-medium block">
                                  Duplicate of #{duplicateOfOrigRowNum} · safe to remove
                                </span>
                              ) : row.primary_flag_label ? (
                                <span className="text-[11.5px] text-amber-700 font-normal block">
                                  {row.primary_flag_label}
                                </span>
                              ) : isRawSameAmountMatch ? (
                                <span className="text-[11.5px] text-amber-700 font-normal block">
                                  same date &amp; total match
                                </span>
                              ) : null}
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
                                className="bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/20 rounded px-2 py-1 text-[13px] outline-none cursor-pointer"
                              >
                                {CATEGORIES.map((c) => (
                                  <option key={c} value={c}>
                                    {c}
                                  </option>
                                ))}
                              </select>
                            </td>
                            <td className="py-3 px-4">
                              <span
                                className={`inline-block text-[11.5px] font-medium px-2 py-0.5 rounded ${
                                  row.parse_method === "ai_fallback"
                                    ? "bg-blue-100 text-[#006EFF]"
                                    : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                                }`}
                              >
                                {getParseMethodLabel(row.parse_method)}
                              </span>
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
                              <div className="inline-flex items-center justify-end gap-3">
                                {duplicateOfOrigRowNum !== undefined &&
                                  (onDeleteRows || onDeleteRow) && (
                                    <button
                                      type="button"
                                      onClick={() => executeBulkDelete([row.id])}
                                      className="bg-amber-100 hover:bg-red-600 text-amber-900 hover:text-white border border-amber-300 hover:border-red-600 px-2.5 py-1 rounded text-[12px] font-medium transition cursor-pointer"
                                    >
                                      Remove Dup
                                    </button>
                                  )}
                                <button
                                  type="button"
                                  onClick={() => setSelectedRowNumber(row.row)}
                                  className="text-[13px] text-[#006EFF] hover:underline font-medium cursor-pointer"
                                >
                                  View / Edit
                                </button>
                                {onDeleteRow &&
                                  duplicateOfOrigRowNum === undefined &&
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
                      Automatically grouped for IRS Schedule C deductions.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsScheduleCModalOpen(true)}
                    className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[13.5px] font-medium hover:bg-[#0052cc] cursor-pointer"
                  >
                    Open Schedule C Form
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {CATEGORIES.map((cat) => {
                    const catRows = filteredRows.filter(
                      (r) => !r.excluded && r.category === cat
                    );
                    const catTotal = catRows.reduce(
                      (sum, r) =>
                        sum +
                        (r.converted_main_total !== null
                          ? r.converted_main_total
                          : r.code_calculated_total),
                      0
                    );
                    return (
                      <div
                        key={cat}
                        className="bg-[#F2F7FF]/60 p-5 rounded-[12px] border border-[#006EFF]/15 flex flex-col justify-between"
                      >
                        <div>
                          <span className="text-[12px] font-mono-badge text-[#006EFF]/70 uppercase">
                            {cat}
                          </span>
                          <div className="text-[26px] font-medium text-[#006EFF] mt-1 tabular-nums">
                            {formatCurrencyAmount(
                              catTotal,
                              reconciliation.mainCurrency
                            )}
                          </div>
                        </div>
                        <span className="text-[12.5px] text-[#006EFF]/75 mt-2">
                          {catRows.length}{" "}
                          {catRows.length === 1 ? "receipt" : "receipts"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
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
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex justify-end"
          onClick={() => setSelectedRowNumber(null)}
        >
          <div
            className="w-full max-w-3xl h-full shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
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
        initialYear={selectedTaxYear === "all" ? "2025" : selectedTaxYear}
        isOpen={isScheduleCModalOpen}
        onClose={() => setIsScheduleCModalOpen(false)}
      />
    </div>
  );
};
