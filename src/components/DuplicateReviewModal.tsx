import React, { useMemo, useState } from "react";
import type { ComputedRow, UploadedPhoto } from "../types";
import {
  computeBoxOverlapRatio,
  formatCurrencyAmount,
  formatDisplayDate,
  getDuplicateClassificationLabel,
} from "../utils/engine";

export type DuplicateReviewAction =
  | "confirm_duplicate"
  | "keep_both"
  | "mark_for_review"
  | "restore_excluded"
  | "not_duplicate";

interface DuplicateReviewModalProps {
  primaryRow: ComputedRow;
  candidateRow: ComputedRow;
  primaryPhoto?: UploadedPhoto;
  candidatePhoto?: UploadedPhoto;
  mainCurrency: string;
  pairIndex?: number;
  totalPairs?: number;
  onPrevPair?: () => void;
  onNextPair?: () => void;
  onAction: (
    action: DuplicateReviewAction,
    primaryRowId: string,
    candidateRowId: string
  ) => Promise<{ ok: boolean; message: string }>;
  onInspectRow?: (rowNumber: number) => void;
  onClose: () => void;
}

const ReceiptImageBoxPreview: React.FC<{
  photo?: UploadedPhoto;
  row: ComputedRow;
  label: string;
  accentClass: string;
}> = ({ photo, row, label, accentClass }) => {
  const [fallbackBase64, setFallbackBase64] = useState(false);
  const [zoomed, setZoomed] = useState(false);

  const src = useMemo(() => {
    if (!photo) return "";
    if (!fallbackBase64 && photo.objectUrl) return photo.objectUrl;
    if (photo.base64Data) {
      return `data:${photo.mimeType || "image/jpeg"};base64,${photo.base64Data}`;
    }
    return photo.objectUrl || "";
  }, [photo, fallbackBase64]);

  const rotation = (((photo?.rotation ?? 0) % 360) + 360) % 360;
  const [ymin, xmin, ymax, xmax] = row.box_2d || [0, 0, 1000, 1000];
  const hasBox = ymax > ymin && xmax > xmin;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <span className={`font-semibold px-2 py-0.5 rounded ${accentClass}`}>
          {label} · Row #{row.row} (Photo #{row.photo_index})
        </span>
        <div className="flex items-center gap-1.5">
          {row.excluded && (
            <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700 font-medium text-[11px]">
              Excluded
            </span>
          )}
          <span
            className={`px-2 py-0.5 rounded font-medium text-[11px] ${
              row.is_verified
                ? "bg-emerald-100 text-emerald-800"
                : row.verification_status === "manual_review"
                ? "bg-amber-100 text-amber-900"
                : "bg-slate-100 text-slate-700"
            }`}
          >
            {row.is_verified
              ? "✓ Verified"
              : row.verification_status === "manual_review"
              ? "⚑ Manual Review"
              : "Unverified"}
          </span>
          {src && (
            <button
              type="button"
              onClick={() => setZoomed((z) => !z)}
              className="px-2 py-0.5 rounded border border-[#006EFF]/30 text-[#006EFF] hover:bg-[#F2F7FF] text-[11px] font-medium cursor-pointer"
            >
              {zoomed ? "Fit" : "Zoom"}
            </button>
          )}
        </div>
      </div>

      <div className="relative h-64 bg-slate-900/90 rounded-[10px] overflow-hidden flex items-center justify-center border border-[#006EFF]/20">
        {src ? (
          <div
            className="relative inline-block max-w-full max-h-full transition-transform duration-200"
            style={{
              transform: `${zoomed ? "scale(1.85)" : "scale(1)"} rotate(${rotation}deg)`,
            }}
          >
            <img
              src={src}
              alt={photo?.displayName || `Photo #${row.photo_index}`}
              referrerPolicy="no-referrer"
              onError={() => {
                if (!fallbackBase64 && photo?.base64Data) {
                  setFallbackBase64(true);
                }
              }}
              className="block max-h-60 max-w-full object-contain"
            />
            {hasBox && (
              <div
                style={{
                  top: `${ymin / 10}%`,
                  left: `${xmin / 10}%`,
                  height: `${(ymax - ymin) / 10}%`,
                  width: `${(xmax - xmin) / 10}%`,
                }}
                className="absolute border-2 border-[#006EFF] bg-[#006EFF]/10 pointer-events-none"
              />
            )}
          </div>
        ) : (
          <div className="text-white/70 text-[13px] px-4 text-center">
            Image preview unavailable ({photo?.displayName || `Photo #${row.photo_index}`})
          </div>
        )}
      </div>
    </div>
  );
};

export const DuplicateReviewModal: React.FC<DuplicateReviewModalProps> = ({
  primaryRow,
  candidateRow,
  primaryPhoto,
  candidatePhoto,
  mainCurrency,
  pairIndex = 0,
  totalPairs = 1,
  onPrevPair,
  onNextPair,
  onAction,
  onInspectRow,
  onClose,
}) => {
  const [busyAction, setBusyAction] = useState<DuplicateReviewAction | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [showAudit, setShowAudit] = useState(false);

  const amountA =
    primaryRow.converted_main_total !== null
      ? primaryRow.converted_main_total
      : primaryRow.code_calculated_total;
  const amountB =
    candidateRow.converted_main_total !== null
      ? candidateRow.converted_main_total
      : candidateRow.code_calculated_total;
  const amountDiff = Math.abs(amountA - amountB);
  const amountsDiffer = amountDiff > 0.01;

  const merchantDiff =
    (primaryRow.merchant || "").trim().toLowerCase() !==
    (candidateRow.merchant || "").trim().toLowerCase();
  const dateDiff = (primaryRow.date || "") !== (candidateRow.date || "");
  const timeDiff = (primaryRow.time || "") !== (candidateRow.time || "");
  const receiptNumDiff =
    Boolean(primaryRow.receipt_number || candidateRow.receipt_number) &&
    (primaryRow.receipt_number || "") !== (candidateRow.receipt_number || "");

  const samePhoto =
    primaryRow.source_photo_id && candidateRow.source_photo_id
      ? primaryRow.source_photo_id === candidateRow.source_photo_id
      : primaryRow.photo_index === candidateRow.photo_index;
  const boxOverlapPct = samePhoto
    ? Math.round(computeBoxOverlapRatio(primaryRow.box_2d, candidateRow.box_2d) * 100)
    : null;

  const confidencePct = candidateRow.duplicate_confidence ?? (amountsDiffer ? 68 : 88);
  const classificationLabel = getDuplicateClassificationLabel(
    candidateRow.duplicate_classification
  );
  const explanations =
    candidateRow.duplicate_explanation && candidateRow.duplicate_explanation.length > 0
      ? candidateRow.duplicate_explanation
      : [
          candidateRow.duplicate_reason ||
            (samePhoto
              ? `Multiple entries extracted from Photo #${primaryRow.photo_index}`
              : "Flagged for duplicate review"),
        ];

  const hasExcludedEntry = Boolean(primaryRow.excluded || candidateRow.excluded);

  const runAction = async (action: DuplicateReviewAction) => {
    if (busyAction) return;
    setBusyAction(action);
    setFeedback(null);
    try {
      const res = await onAction(action, primaryRow.id, candidateRow.id);
      setFeedback({ ok: res.ok, text: res.message });
    } finally {
      setBusyAction(null);
    }
  };

  const combinedAudit = useMemo(() => {
    const a = (primaryRow.audit_history || []).map((e) => ({
      ...e,
      rowNum: primaryRow.row,
    }));
    const b = (candidateRow.audit_history || []).map((e) => ({
      ...e,
      rowNum: candidateRow.row,
    }));
    return [...a, ...b].sort((x, y) => y.timestamp - x.timestamp).slice(0, 20);
  }, [primaryRow, candidateRow]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Side-by-Side Duplicate Review"
      className="fixed inset-0 z-[65] bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white rounded-[16px] shadow-2xl border border-[#006EFF]/25 w-full max-w-5xl max-h-[94vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 bg-[#F2F7FF] border-b border-[#006EFF]/15 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-[18px] font-semibold text-[#006EFF] m-0">
              Duplicate Review Comparison
            </h2>
            <span className="px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-amber-100 text-amber-950 border border-amber-300">
              {classificationLabel}
            </span>
            <span
              className={`px-2.5 py-0.5 rounded-full text-[12px] font-semibold border ${
                confidencePct >= 85
                  ? "bg-red-50 text-red-800 border-red-300"
                  : "bg-amber-50 text-amber-900 border-amber-300"
              }`}
            >
              {confidencePct}% match confidence
            </span>
            {amountsDiffer && (
              <span className="px-2.5 py-0.5 rounded-full text-[12px] font-semibold bg-orange-100 text-orange-950 border border-orange-300">
                Amounts Differ ({formatCurrencyAmount(amountDiff, mainCurrency)}) — Manual Review
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {totalPairs > 1 && (
              <div className="inline-flex items-center gap-1 bg-white border border-[#006EFF]/25 rounded-[8px] px-1.5 py-1 text-[12px] text-[#006EFF]">
                <button
                  type="button"
                  disabled={!onPrevPair}
                  onClick={onPrevPair}
                  className="px-2 py-0.5 rounded hover:bg-[#F2F7FF] disabled:opacity-40 cursor-pointer font-medium"
                >
                  ← Prev
                </button>
                <span className="px-1.5 font-mono">
                  {pairIndex + 1} / {totalPairs}
                </span>
                <button
                  type="button"
                  disabled={!onNextPair}
                  onClick={onNextPair}
                  className="px-2 py-0.5 rounded hover:bg-[#F2F7FF] disabled:opacity-40 cursor-pointer font-medium"
                >
                  Next →
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-[8px] bg-white hover:bg-slate-100 text-[#006EFF] border border-[#006EFF]/25 text-[13px] font-medium cursor-pointer"
            >
              Close ✕
            </button>
          </div>
        </div>

        {/* Scrollable Comparison Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* Why Flagged Box */}
          <div className="bg-amber-50/80 border border-amber-300 rounded-[12px] p-4">
            <div className="text-[13px] font-semibold text-amber-950 mb-1.5">
              Why these entries were flagged for comparison:
            </div>
            <ul className="m-0 pl-5 space-y-1 text-[13px] text-amber-950/90">
              {explanations.map((reason, idx) => (
                <li key={idx}>{reason}</li>
              ))}
            </ul>
            {boxOverlapPct !== null && (
              <div className="mt-2 text-[12px] text-amber-900 font-medium">
                Same Photograph Bounding Box Overlap: <strong>{boxOverlapPct}%</strong>
                {boxOverlapPct < 15
                  ? " (Non-overlapping — likely separate physical receipts in one photo)"
                  : boxOverlapPct >= 35
                  ? " (Overlapping receipt area)"
                  : ""}
              </div>
            )}
          </div>

          {/* Side-by-Side Receipt Images */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <ReceiptImageBoxPreview
              photo={primaryPhoto}
              row={primaryRow}
              label="Entry A (Primary)"
              accentClass="bg-[#E5F0FF] text-[#006EFF]"
            />
            <ReceiptImageBoxPreview
              photo={candidatePhoto}
              row={candidateRow}
              label="Entry B (Flagged)"
              accentClass="bg-amber-100 text-amber-950"
            />
          </div>

          {/* Highlighted Extracted Amounts Comparison */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {[
              { title: `Entry A · Row #${primaryRow.row}`, row: primaryRow, amt: amountA },
              { title: `Entry B · Row #${candidateRow.row}`, row: candidateRow, amt: amountB },
            ].map(({ title, row, amt }, idx) => (
              <div
                key={row.id}
                className={`rounded-[12px] border p-4 space-y-2.5 ${
                  idx === 0
                    ? "bg-[#F2F7FF]/60 border-[#006EFF]/25"
                    : "bg-amber-50/40 border-amber-300"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-semibold text-[#006EFF]">
                    {title}
                  </span>
                  {onInspectRow && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onInspectRow(row.row);
                      }}
                      className="text-[12px] text-[#006EFF] underline cursor-pointer"
                    >
                      Open in Inspector →
                    </button>
                  )}
                </div>

                {/* Amount Highlight Strip */}
                <div
                  className={`rounded-[8px] px-3 py-2 flex items-center justify-between border ${
                    amountsDiffer
                      ? "bg-orange-50 border-orange-300"
                      : "bg-white border-[#006EFF]/20"
                  }`}
                >
                  <div>
                    <div className="text-[11px] uppercase font-mono text-slate-500">
                      Extracted Final Total
                    </div>
                    <div className="text-[22px] font-semibold text-[#006EFF] tabular-nums">
                      {formatCurrencyAmount(amt, mainCurrency)}
                    </div>
                  </div>
                  <div className="text-right text-[12px] text-slate-600 tabular-nums space-y-0.5">
                    <div>
                      Printed:{" "}
                      <strong>
                        {row.printed_total !== null
                          ? formatCurrencyAmount(row.printed_total, mainCurrency)
                          : "—"}
                      </strong>
                    </div>
                    <div>
                      Tip:{" "}
                      <strong>
                        {row.handwritten_tip !== null
                          ? formatCurrencyAmount(row.handwritten_tip, mainCurrency)
                          : "—"}
                      </strong>
                      {" · "}Tax:{" "}
                      <strong>
                        {row.tax !== null
                          ? formatCurrencyAmount(row.tax, mainCurrency)
                          : "—"}
                      </strong>
                    </div>
                  </div>
                </div>

                {/* Metadata Field Diffs */}
                <div className="grid grid-cols-2 gap-2 text-[12.5px]">
                  <div
                    className={`p-2 rounded border ${
                      merchantDiff
                        ? "bg-amber-50 border-amber-300"
                        : "bg-white border-slate-200"
                    }`}
                  >
                    <div className="text-[10.5px] uppercase text-slate-500">
                      Merchant {merchantDiff ? "· Differs" : ""}
                    </div>
                    <div className="font-medium text-slate-900 truncate">
                      {row.merchant || "—"}
                    </div>
                  </div>
                  <div
                    className={`p-2 rounded border ${
                      dateDiff
                        ? "bg-amber-50 border-amber-300"
                        : "bg-white border-slate-200"
                    }`}
                  >
                    <div className="text-[10.5px] uppercase text-slate-500">
                      Date {dateDiff ? "· Differs" : ""}
                    </div>
                    <div className="font-medium text-slate-900 tabular-nums">
                      {formatDisplayDate(row.date)}
                    </div>
                  </div>
                  <div
                    className={`p-2 rounded border ${
                      timeDiff
                        ? "bg-amber-50 border-amber-300"
                        : "bg-white border-slate-200"
                    }`}
                  >
                    <div className="text-[10.5px] uppercase text-slate-500">
                      Time {timeDiff ? "· Differs" : ""}
                    </div>
                    <div className="font-medium text-slate-900 tabular-nums">
                      {row.time || "—"}
                    </div>
                  </div>
                  <div
                    className={`p-2 rounded border ${
                      receiptNumDiff
                        ? "bg-amber-50 border-amber-300"
                        : "bg-white border-slate-200"
                    }`}
                  >
                    <div className="text-[10.5px] uppercase text-slate-500">
                      Receipt / Invoice #
                    </div>
                    <div className="font-medium text-slate-900 truncate tabular-nums">
                      {row.receipt_number || "—"}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Audit History Toggle */}
          <div className="border-t border-slate-200 pt-3">
            <button
              type="button"
              onClick={() => setShowAudit((v) => !v)}
              className="text-[12.5px] font-medium text-[#006EFF] hover:underline cursor-pointer"
            >
              {showAudit ? "Hide" : "Show"} Audit History ({combinedAudit.length}{" "}
              {combinedAudit.length === 1 ? "event" : "events"})
            </button>
            {showAudit && (
              <div className="mt-2 bg-slate-50 border border-slate-200 rounded-[8px] p-3 max-h-40 overflow-y-auto space-y-1.5 text-[12px]">
                {combinedAudit.length === 0 ? (
                  <div className="text-slate-500">No changes recorded yet.</div>
                ) : (
                  combinedAudit.map((ev) => (
                    <div
                      key={ev.id}
                      className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/70 pb-1 last:border-0 last:pb-0"
                    >
                      <span>
                        <strong className="text-[#006EFF]">Row #{ev.rowNum}</strong>{" "}
                        · <span className="font-medium">{ev.action}</span> — {ev.details}
                      </span>
                      <span className="text-slate-400 font-mono text-[11px]">
                        {new Date(ev.timestamp).toLocaleString()}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions — Server-Confirmed Persistence */}
        <div className="px-5 py-4 bg-slate-50 border-t border-slate-200 flex flex-col gap-2.5 shrink-0">
          {feedback && (
            <div
              className={`px-3 py-2 rounded-[8px] text-[13px] font-medium border ${
                feedback.ok
                  ? "bg-emerald-50 text-emerald-900 border-emerald-300"
                  : "bg-red-50 text-red-900 border-red-300"
              }`}
            >
              {feedback.text}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[12px] text-slate-600">
              Suspected duplicates are never permanently deleted — confirming excludes Entry B from totals while preserving full audit history.
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction("confirm_duplicate")}
                className="bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white px-3.5 py-2 rounded-[8px] text-[13px] font-medium cursor-pointer shadow-xs transition"
              >
                {busyAction === "confirm_duplicate"
                  ? "Saving…"
                  : "Confirm Duplicate (Exclude Entry B)"}
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction("keep_both")}
                className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white px-3.5 py-2 rounded-[8px] text-[13px] font-medium cursor-pointer shadow-xs transition"
              >
                {busyAction === "keep_both" ? "Saving…" : "Keep Both"}
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction("not_duplicate")}
                className="bg-[#006EFF] hover:bg-[#0052cc] disabled:opacity-50 text-white px-3.5 py-2 rounded-[8px] text-[13px] font-medium cursor-pointer shadow-xs transition"
              >
                {busyAction === "not_duplicate" ? "Saving…" : "Not a Duplicate"}
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runAction("mark_for_review")}
                className="bg-amber-100 hover:bg-amber-200 disabled:opacity-50 text-amber-950 border border-amber-400 px-3.5 py-2 rounded-[8px] text-[13px] font-medium cursor-pointer transition"
              >
                {busyAction === "mark_for_review" ? "Saving…" : "⚑ Mark for Review"}
              </button>

              {hasExcludedEntry && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void runAction("restore_excluded")}
                  className="bg-white hover:bg-slate-100 disabled:opacity-50 text-[#006EFF] border border-[#006EFF]/35 px-3.5 py-2 rounded-[8px] text-[13px] font-medium cursor-pointer transition"
                >
                  {busyAction === "restore_excluded"
                    ? "Restoring…"
                    : "↺ Restore Excluded Entry"}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
