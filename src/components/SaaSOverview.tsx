import React, { useMemo, useState } from "react";
import type { ComputedRow, ReconciliationResult, UploadedPhoto } from "../types";
import { ALL_RECEIPT_CATEGORIES } from "../utils/categorizer";
import { formatCurrencyAmount } from "../utils/engine";

interface SaaSOverviewProps {
  photos: UploadedPhoto[];
  computedRows: ComputedRow[];
  allRowsCount: number;
  reconciliation: ReconciliationResult;
  selectedTaxYear: string;
  localParsedCount: number;
  aiParsedCount: number;
  allowAiFallback: boolean;
  onSelectTab: (
    tab: "overview" | "receipts" | "categories" | "schedule_c" | "reports"
  ) => void;
  onSnapReceiptClick: () => void;
  onCameraClick: () => void;
  onSelectReceipt: (rowNum: number) => void;
  onInspectPhoto?: (photo: UploadedPhoto) => void;
  onPreviewPhoto?: (photoId: string) => void;
  onRotatePhoto?: (photoId: string, deltaDeg: 90 | -90) => void;
  onDeletePhoto?: (photoId: string) => void;
  onOpenNeedsCheck?: () => void;
  duplicateReviewCount?: number;
  onOpenDuplicatesReview?: () => void;
  unparsedCount?: number;
  isReading?: boolean;
  onParseUnparsed?: (forceAi: boolean) => void;
}

const PhotoThumb: React.FC<{ photo: UploadedPhoto }> = ({ photo }) => {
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
      <span className="text-[12px] text-[#006EFF]/60">
        Receipt #{photo.globalIndex}
      </span>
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

export const SaaSOverview: React.FC<SaaSOverviewProps> = ({
  photos,
  computedRows,
  allRowsCount,
  reconciliation,
  selectedTaxYear,
  localParsedCount,
  aiParsedCount,
  allowAiFallback,
  onSelectTab,
  onSnapReceiptClick,
  onCameraClick,
  onSelectReceipt,
  onInspectPhoto,
  onPreviewPhoto,
  onRotatePhoto,
  onDeletePhoto,
  onOpenNeedsCheck,
  duplicateReviewCount = 0,
  onOpenDuplicatesReview,
  unparsedCount = 0,
  isReading = false,
  onParseUnparsed,
}) => {
  const [confirmDeletePhotoId, setConfirmDeletePhotoId] = useState<string | null>(null);
  const activeRows = useMemo(
    () => computedRows.filter((r) => !r.excluded),
    [computedRows]
  );

  const verifiedRows = useMemo(
    () => activeRows.filter((r) => r.is_verified),
    [activeRows]
  );

  const unverifiedRows = useMemo(
    () => activeRows.filter((r) => !r.is_verified),
    [activeRows]
  );

  const verifiedTotal = useMemo(
    () =>
      verifiedRows.reduce(
        (sum, r) =>
          sum +
          (r.converted_main_total !== null
            ? r.converted_main_total
            : r.code_calculated_total),
        0
      ),
    [verifiedRows]
  );

  const unverifiedTotal = useMemo(
    () =>
      unverifiedRows.reduce(
        (sum, r) =>
          sum +
          (r.converted_main_total !== null
            ? r.converted_main_total
            : r.code_calculated_total),
        0
      ),
    [unverifiedRows]
  );

  const toCheckCount = unverifiedRows.length;

  const categoryTotals = useMemo(() => {
    const verifiedByCat: Record<string, number> = {};
    const unverifiedByCat: Record<string, number> = {};
    for (const cat of ALL_RECEIPT_CATEGORIES) {
      verifiedByCat[cat] = 0;
      unverifiedByCat[cat] = 0;
    }
    for (const r of activeRows) {
      const amt =
        r.converted_main_total !== null
          ? r.converted_main_total
          : r.code_calculated_total;
      if (r.is_verified) {
        verifiedByCat[r.category] = (verifiedByCat[r.category] || 0) + amt;
      } else {
        unverifiedByCat[r.category] = (unverifiedByCat[r.category] || 0) + amt;
      }
    }
    return { verifiedByCat, unverifiedByCat };
  }, [activeRows]);

  const yearLabel =
    selectedTaxYear === "all" ? "All Tax Years (2020–2026)" : `Tax Year ${selectedTaxYear}`;

  return (
    <div className="space-y-6 pb-12">
      {/* Welcome Banner / Quick Upload Action */}
      <div className="bg-gradient-to-r from-[#006EFF] to-[#3389FF] text-white rounded-[16px] p-6 shadow-md flex flex-col lg:flex-row items-start lg:items-center justify-between gap-5">
        <div>
          <span className="font-mono-badge bg-white/20 px-2.5 py-1 rounded text-white text-[12px] uppercase">
            {yearLabel}
          </span>
          <h2 className="text-[26px] font-medium tracking-tight m-0 mt-2">
            SnapTax Dashboard Home
          </h2>
          <p className="m-0 text-white/90 text-[14px] mt-1 max-w-xl">
            Drop receipt photos or PDFs below. SnapTax parses PDFs and receipts{" "}
            <strong>locally first (0 AI tokens)</strong>
            {allowAiFallback
              ? " and only falls back to Google Gemini Free Tier when a receipt is blurry or handwritten."
              : " in 100% Local-Only Mode (zero AI calls)."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={onSnapReceiptClick}
            className="bg-white text-[#006EFF] px-5 py-2.5 rounded-[10px] font-medium text-[14.5px] shadow-sm hover:bg-white/90 transition cursor-pointer"
          >
            Upload Photos / PDFs
          </button>
          <button
            type="button"
            onClick={onCameraClick}
            className="bg-white/15 text-white border border-white/30 px-4 py-2.5 rounded-[10px] font-medium text-[14.5px] hover:bg-white/25 transition cursor-pointer"
          >
            Take Photo
          </button>
          <button
            type="button"
            onClick={() => onSelectTab("schedule_c")}
            className="bg-white/15 text-white border border-white/30 px-4 py-2.5 rounded-[10px] font-medium text-[14.5px] hover:bg-white/25 transition cursor-pointer"
          >
            Schedule C Form
          </button>
        </div>
      </div>

      {/* Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-5 rounded-[14px] border border-[#006EFF]/15 shadow-sm">
          <span className="text-[12px] font-mono-badge text-emerald-700 uppercase">
            Verified Business Expenses
          </span>
          <div className="text-[30px] font-medium text-[#006EFF] mt-1 tabular-nums">
            {formatCurrencyAmount(verifiedTotal, reconciliation.mainCurrency)}
          </div>
          <span className="text-[12px] text-[#006EFF]/75 mt-1 block tabular-nums">
            {verifiedRows.length} verified{" "}
            {verifiedRows.length === 1 ? "receipt" : "receipts"} in{" "}
            {selectedTaxYear === "all" ? "all years" : selectedTaxYear}
          </span>
          {unverifiedRows.length > 0 && (
            <span className="text-[11.5px] text-amber-700 mt-0.5 block tabular-nums">
              Unverified pending:{" "}
              {formatCurrencyAmount(unverifiedTotal, reconciliation.mainCurrency)}{" "}
              ({unverifiedRows.length})
            </span>
          )}
        </div>

        <div className="bg-white p-5 rounded-[14px] border border-[#006EFF]/15 shadow-sm">
          <span className="text-[12px] font-mono-badge text-[#006EFF]/70 uppercase">
            Parsed Locally (0 Tokens)
          </span>
          <div className="text-[30px] font-medium text-emerald-700 mt-1 tabular-nums">
            {localParsedCount}
            <span className="text-[16px] text-[#006EFF]/60 font-normal">
              {" "}
              / {allRowsCount}
            </span>
          </div>
          <span className="text-[12px] text-[#006EFF]/70 mt-1 block">
            {aiParsedCount === 0
              ? "Zero Gemini tokens used"
              : `${aiParsedCount} used Gemini Free Tier fallback`}
          </span>
        </div>

        <button
          type="button"
          onClick={() =>
            onOpenNeedsCheck ? onOpenNeedsCheck() : onSelectTab("receipts")
          }
          className="text-left bg-white p-5 rounded-[14px] border border-[#006EFF]/15 hover:border-[#006EFF]/45 shadow-sm transition cursor-pointer"
        >
          <span className="text-[12px] font-mono-badge text-[#006EFF]/70 uppercase">
            Items to Check
          </span>
          <div className="text-[30px] font-medium text-[#006EFF] mt-1 tabular-nums">
            {toCheckCount}
          </div>
          <span className="text-[12px] text-[#006EFF]/70 mt-1 block">
            {toCheckCount === 0
              ? "All receipts verified ✓"
              : "Click to review & bulk verify →"}
          </span>
        </button>

        <div className="bg-white p-5 rounded-[14px] border border-[#006EFF]/15 shadow-sm">
          <span className="text-[12px] font-mono-badge text-[#006EFF]/70 uppercase">
            Files Imported
          </span>
          <div className="text-[30px] font-medium text-[#006EFF] mt-1 tabular-nums">
            {photos.length}
          </div>
          <span className="text-[12px] text-[#006EFF]/70 mt-1 block">
            Photos &amp; PDFs ready for Schedule C
          </span>
        </div>
      </div>

      {/* Repeated / Multi-Entry Manual Review Alert Banner */}
      {duplicateReviewCount > 0 && onOpenDuplicatesReview && (
        <div className="bg-amber-50 border border-amber-300 rounded-[14px] px-5 py-4 flex flex-wrap items-center justify-between gap-4 shadow-xs">
          <div>
            <div className="text-[15px] font-semibold text-amber-950">
              ⚠ {duplicateReviewCount}{" "}
              {duplicateReviewCount === 1
                ? "receipt file flagged as duplicate / multi-entry"
                : "receipt files flagged as duplicates / multi-entry"}
            </div>
            <p className="m-0 text-[13px] text-amber-900 mt-0.5">
              Some receipt photos have multiple repeated entries attached or match another receipt. Open the Duplicates / Review filter to inspect them, mark them for review, or keep only 1 entry per file.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenDuplicatesReview}
            className="bg-amber-600 hover:bg-amber-700 text-white px-4 py-2 rounded-[8px] text-[13.5px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap shrink-0"
          >
            Open Duplicates / Review ({duplicateReviewCount}) →
          </button>
        </div>
      )}

      {/* Unparsed Receipts Quick-Action Banner */}
      {unparsedCount > 0 && !isReading && onParseUnparsed && (
        <div className="bg-amber-50 border border-amber-200 rounded-[14px] px-5 py-4 flex flex-wrap items-center justify-between gap-4 shadow-xs">
          <div>
            <div className="text-[15px] font-medium text-amber-950">
              {unparsedCount}{" "}
              {unparsedCount === 1
                ? "uploaded receipt hasn't been parsed yet"
                : "uploaded receipts haven't been parsed yet"}
            </div>
            <p className="m-0 text-[13px] text-amber-800 mt-0.5">
              Start parsing in fast streaming batches — every batch saves automatically as it completes.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => onParseUnparsed(true)}
              className="bg-[#006EFF] hover:bg-[#0052cc] text-white px-4 py-2 rounded-[8px] text-[13.5px] font-medium cursor-pointer shadow-xs transition whitespace-nowrap"
            >
              Parse All with AI ({unparsedCount})
            </button>
            <button
              type="button"
              onClick={() => onParseUnparsed(false)}
              className="bg-white hover:bg-amber-100/70 text-amber-950 border border-amber-300 px-3.5 py-2 rounded-[8px] text-[13px] font-medium cursor-pointer transition whitespace-nowrap"
            >
              Parse Locally (0 AI)
            </button>
          </div>
        </div>
      )}

      {/* Main Grid: Imported Receipts Gallery (Left) & Category Breakdown (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Imported Receipts Gallery */}
        <div className="lg:col-span-7 bg-white p-6 rounded-[16px] border border-[#006EFF]/15 shadow-sm flex flex-col">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-[18px] font-medium text-[#006EFF] m-0">
              Imported Receipts Gallery ({photos.length})
            </h3>
            <button
              type="button"
              onClick={() => onSelectTab("receipts")}
              className="shoebox-link text-[13.5px] text-[#006EFF] cursor-pointer"
            >
              View all receipts →
            </button>
          </div>

          {photos.length === 0 ? (
            <div
              onClick={onSnapReceiptClick}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") onSnapReceiptClick();
              }}
              className="border-2 border-dashed border-[#006EFF]/30 rounded-[14px] bg-[#F2F7FF]/50 hover:bg-[#F2F7FF] transition p-10 text-center cursor-pointer flex flex-col items-center justify-center gap-3"
            >
              <div className="text-[17px] font-medium text-[#006EFF]">
                Drop receipt photos or PDFs here, or click to upload
              </div>
              <p className="m-0 text-[13.5px] text-[#006EFF]/70 max-w-md">
                Supports JPG, PNG, HEIC phone photos, and PDF invoices. Automatically
                sorted into tax years 2020–2026 for IRS Schedule C.
              </p>
              <span className="mt-1 inline-block bg-[#006EFF] text-white px-5 py-2 rounded-[8px] text-[14px] font-medium">
                Choose Files or Photos
              </span>
            </div>
          ) : (
            <div className="max-h-[480px] overflow-y-auto pr-1">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 items-start">
                {photos.map((photo) => {
                  const matchedRows = computedRows.filter((r) =>
                    r.source_photo_id
                      ? r.source_photo_id === photo.id
                      : r.photo_index === photo.globalIndex
                  );
                  const activeMatchedRows = matchedRows.filter((r) => !r.excluded);
                  const displayRow = activeMatchedRows[0] ?? matchedRows[0];
                  const photoTotal = activeMatchedRows.reduce(
                    (acc, r) =>
                      acc +
                      (r.converted_main_total !== null
                        ? r.converted_main_total
                        : r.code_calculated_total || 0),
                    0
                  );
                  const isPdf =
                    photo.mimeType === "application/pdf" ||
                    photo.name.toLowerCase().endsWith(".pdf");
                  const firstMethod = displayRow?.parse_method;
                  const isVerified =
                    activeMatchedRows.length > 0 &&
                    activeMatchedRows.every((r) => r.is_verified);
                  const hasDuplicateFlag = activeMatchedRows.some(
                    (r) =>
                      Boolean(r.duplicate_of) ||
                      Boolean(r.duplicate_of_id) ||
                      r.all_flags.some(
                        (f) =>
                          f.type === "possible_duplicate" ||
                          f.type === "cross_source_duplicate"
                      )
                  );

                  return (
                    <div
                      key={photo.id}
                      onClick={() => {
                        if (displayRow) {
                          onSelectReceipt(displayRow.row);
                        } else if (onInspectPhoto) {
                          onInspectPhoto(photo);
                        } else if (onPreviewPhoto) {
                          onPreviewPhoto(photo.id);
                        }
                      }}
                      className={`group relative bg-[#F2F7FF] rounded-[10px] border overflow-hidden cursor-pointer transition shadow-xs flex flex-col min-h-[184px] ${
                        activeMatchedRows.length > 1
                          ? "border-amber-400 hover:border-amber-600"
                          : "border-[#006EFF]/20 hover:border-[#006EFF]"
                      }`}
                    >
                      <div className="w-full h-28 shrink-0 bg-black/5 relative overflow-hidden flex items-center justify-center">
                        {isPdf ? (
                          <div className="flex flex-col items-center justify-center text-[#006EFF] px-2 text-center">
                            <span className="font-mono text-[11px] bg-[#006EFF] text-white px-2 py-0.5 rounded">
                              PDF
                            </span>
                            <span className="text-[11px] mt-1.5 truncate max-w-full">
                              {photo.displayName}
                            </span>
                          </div>
                        ) : (
                          <PhotoThumb photo={photo} />
                        )}
                        <span className="absolute top-1 left-1 bg-[#006EFF] text-white text-[10px] px-1.5 py-0.5 rounded font-mono">
                          #{photo.globalIndex}
                        </span>
                        {hasDuplicateFlag ? (
                          <span className="absolute top-1 right-1 text-[9.5px] px-1.5 py-0.5 rounded font-semibold bg-amber-600 text-white">
                            ⚠ Review
                          </span>
                        ) : photo.status === "reading" ? (
                          <span className="absolute top-1 right-1 text-[9.5px] px-1.5 py-0.5 rounded font-medium bg-amber-500 text-white">
                            Parsing…
                          </span>
                        ) : photo.status === "error" ? (
                          <span className="absolute top-1 right-1 text-[9.5px] px-1.5 py-0.5 rounded font-medium bg-red-600 text-white">
                            Error
                          </span>
                        ) : isVerified ? (
                          <span className="absolute top-1 right-1 text-[9.5px] px-1.5 py-0.5 rounded font-medium bg-emerald-600 text-white">
                            ✓ Verified
                          </span>
                        ) : firstMethod ? (
                          <span
                            className={`absolute top-1 right-1 text-[9.5px] px-1.5 py-0.5 rounded font-medium ${
                              firstMethod === "ai_fallback"
                                ? "bg-blue-600 text-white"
                                : "bg-emerald-600 text-white"
                            }`}
                          >
                            {firstMethod === "ai_fallback" ? "AI Free" : "Local"}
                          </span>
                        ) : null}

                        {/* Quick Zoom & Rotate Controls on thumbnail */}
                        <div
                          className="absolute bottom-1 right-1 flex items-center gap-1 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {!isPdf && onRotatePhoto && (
                            <button
                              type="button"
                              title="Rotate 90°"
                              onClick={() => onRotatePhoto(photo.id, 90)}
                              className="bg-white/95 hover:bg-white text-[#006EFF] border border-[#006EFF]/30 text-[11px] px-1.5 py-0.5 rounded shadow-xs cursor-pointer font-medium"
                            >
                              ↻
                            </button>
                          )}
                          {onPreviewPhoto && (
                            <button
                              type="button"
                              title="Zoom & Preview"
                              onClick={() => onPreviewPhoto(photo.id)}
                              className="bg-[#006EFF] hover:bg-[#0052cc] text-white text-[10.5px] px-1.5 py-0.5 rounded shadow-xs cursor-pointer font-medium"
                            >
                              ⤢ Zoom
                            </button>
                          )}
                        </div>
                      </div>
                    <div className="p-2.5 flex flex-col justify-between flex-1">
                      <div className="flex items-start justify-between gap-1.5">
                        <span className="text-[12px] font-medium text-[#006EFF] truncate block">
                          {displayRow?.merchant || photo.displayName}
                        </span>
                        {onDeletePhoto &&
                          (confirmDeletePhotoId === photo.id ? (
                            <div
                              className="flex items-center gap-1 shrink-0"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  onDeletePhoto(photo.id);
                                  setConfirmDeletePhotoId(null);
                                }}
                                className="bg-red-600 text-white text-[10px] px-1.5 py-0.5 rounded font-medium hover:bg-red-700 cursor-pointer"
                              >
                                Delete
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeletePhotoId(null)}
                                className="text-[10px] text-[#006EFF]/70 hover:text-[#006EFF] cursor-pointer"
                              >
                                No
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              title="Delete receipt"
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeletePhotoId(photo.id);
                              }}
                              className="text-[11px] text-red-600/80 hover:text-red-700 font-medium shrink-0 cursor-pointer px-1"
                            >
                              Delete
                            </button>
                          ))}
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-[#006EFF]/75 mt-1 tabular-nums">
                        <span>
                          {photo.status === "reading"
                            ? "Parsing… (click to view)"
                            : matchedRows.length === 0
                            ? "Click to inspect"
                            : `${activeMatchedRows.length} ${
                                activeMatchedRows.length === 1 ? "item" : "items"
                              }`}
                        </span>
                        <span className="font-medium text-[#006EFF]">
                          {formatCurrencyAmount(
                            photoTotal,
                            reconciliation.mainCurrency
                          )}
                        </span>
                      </div>
                    </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Right: Smart Categorization Breakdown */}
        <div className="lg:col-span-5 bg-white p-6 rounded-[16px] border border-[#006EFF]/15 shadow-sm flex flex-col">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-[18px] font-medium text-[#006EFF] m-0">
              Smart Expense Categories
            </h3>
            <button
              type="button"
              onClick={() => onSelectTab("categories")}
              className="shoebox-link text-[13.5px] text-[#006EFF] cursor-pointer"
            >
              View breakdown →
            </button>
          </div>

          <div className="space-y-3 flex-1 flex flex-col justify-center">
            {Object.entries(categoryTotals.verifiedByCat).map(([cat, amount]) => {
              const pendingAmt = categoryTotals.unverifiedByCat[cat] || 0;
              const pct = verifiedTotal > 0 ? (amount / verifiedTotal) * 100 : 0;
              return (
                <div key={cat} className="space-y-1">
                  <div className="flex items-center justify-between text-[13.5px] gap-2">
                    <span className="font-medium text-[#006EFF]">{cat}</span>
                    <span className="tabular-nums font-medium text-[#006EFF] text-right">
                      {formatCurrencyAmount(amount, reconciliation.mainCurrency)}{" "}
                      ({pct.toFixed(0)}%)
                      {pendingAmt > 0 && (
                        <span className="text-[11px] font-normal text-amber-700 ml-1.5">
                          +{formatCurrencyAmount(pendingAmt, reconciliation.mainCurrency)} pending
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="w-full h-2.5 bg-[#F2F7FF] rounded-full overflow-hidden border border-[#006EFF]/10">
                    <div
                      className="h-full bg-[#006EFF] rounded-full transition-all duration-300"
                      style={{
                        width: `${amount > 0 ? Math.min(100, Math.max(3, pct)) : 0}%`,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-6 pt-4 border-t border-[#006EFF]/15 flex items-center justify-between">
            <span className="text-[13px] text-[#006EFF]/75">
              Ready to fill the yearly P&amp;L form?
            </span>
            <button
              type="button"
              onClick={() => onSelectTab("schedule_c")}
              className="shoebox-link text-[13.5px] text-[#006EFF] font-medium cursor-pointer"
            >
              Open Schedule C Form →
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
