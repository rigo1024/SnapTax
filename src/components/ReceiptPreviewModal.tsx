import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComputedRow, UploadedPhoto } from "../types";
import { formatCurrencyAmount, formatDisplayDate } from "../utils/engine";

interface ReceiptPreviewModalProps {
  photo: UploadedPhoto;
  photos: UploadedPhoto[];
  matchedRows: ComputedRow[];
  mainCurrency: string;
  onSelectPhoto: (photoId: string) => void;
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
  onInspectPhoto?: (photo: UploadedPhoto) => void;
  onClose: () => void;
}

export const ReceiptPreviewModal: React.FC<ReceiptPreviewModalProps> = ({
  photo,
  photos,
  matchedRows,
  mainCurrency,
  onSelectPhoto,
  onRotatePhoto,
  onSavePhotoAndVerify,
  onInspectPhoto,
  onClose,
}) => {
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [useBase64Fallback, setUseBase64Fallback] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const panStartRef = useRef<{
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  } | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const currentIdx = useMemo(
    () => photos.findIndex((p) => p.id === photo.id),
    [photos, photo.id]
  );
  const prevPhoto = currentIdx > 0 ? photos[currentIdx - 1] : null;
  const nextPhoto =
    currentIdx >= 0 && currentIdx < photos.length - 1
      ? photos[currentIdx + 1]
      : null;

  const rotation = (((photo.rotation ?? 0) % 360) + 360) % 360;
  const isRotatedSideways = rotation === 90 || rotation === 270;

  const isPdf =
    photo.mimeType === "application/pdf" ||
    photo.name.toLowerCase().endsWith(".pdf");

  const resolvedImageSrc = useMemo(() => {
    if (!useBase64Fallback && photo.objectUrl) {
      return photo.objectUrl;
    }
    if (photo.base64Data) {
      return `data:${photo.mimeType || "image/jpeg"};base64,${photo.base64Data}`;
    }
    return photo.objectUrl || "";
  }, [photo.objectUrl, photo.base64Data, photo.mimeType, useBase64Fallback]);

  // Reset pan/zoom/fallback state whenever photo changes
  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setUseBase64Fallback(false);
    setSaveMessage(null);
  }, [photo.id]);

  const activeRowsForVerify = matchedRows.filter((r) => !r.excluded);
  const isAllVerified =
    activeRowsForVerify.length > 0 &&
    activeRowsForVerify.every((r) => r.is_verified);

  const handleSaveAndVerify = async () => {
    if (!onSavePhotoAndVerify || isSaving) return;
    setIsSaving(true);
    setSaveMessage(null);
    try {
      const hadRotation = !isPdf && rotation !== 0;
      const ok = await onSavePhotoAndVerify(photo.id, {
        markVerified: activeRowsForVerify.length > 0,
        markAllRowsOnPhoto: true,
      });
      if (ok) {
        setSaveMessage(
          hadRotation ? "Saved rotated picture & verified ✓" : "Saved & Verified ✓"
        );
      } else {
        setSaveMessage("Save failed — server did not confirm");
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleResetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleZoomBy = useCallback((delta: number) => {
    setZoom((prev) => {
      const next = Math.min(6, Math.max(0.5, Number((prev + delta).toFixed(2))));
      if (next <= 1) {
        setPan({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        handleZoomBy(0.35);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        handleZoomBy(-0.35);
      } else if (e.key === "0") {
        e.preventDefault();
        handleResetView();
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        setSaveMessage(null);
        onRotatePhoto?.(photo.id, 90);
      } else if (e.key === "ArrowLeft" && prevPhoto) {
        e.preventDefault();
        onSelectPhoto(prevPhoto.id);
      } else if (e.key === "ArrowRight" && nextPhoto) {
        e.preventDefault();
        onSelectPhoto(nextPhoto.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    onClose,
    handleZoomBy,
    handleResetView,
    onRotatePhoto,
    photo.id,
    prevPhoto,
    nextPhoto,
    onSelectPhoto,
  ]);

  // Pointer drag-to-pan
  useEffect(() => {
    if (!isPanning) return;
    const handleMove = (e: PointerEvent) => {
      if (!panStartRef.current) return;
      const dx = e.clientX - panStartRef.current.startX;
      const dy = e.clientY - panStartRef.current.startY;
      setPan({
        x: panStartRef.current.origPanX + dx,
        y: panStartRef.current.origPanY + dy,
      });
    };
    const handleUp = () => {
      panStartRef.current = null;
      setIsPanning(false);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };
  }, [isPanning]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (isPdf) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 0.25 : -0.25;
    handleZoomBy(factor);
  };

  const activeRows = matchedRows.filter((r) => !r.excluded);
  const firstRow = activeRows[0] ?? matchedRows[0];
  const photoTotal = activeRows.reduce(
    (sum, r) =>
      sum +
      (r.converted_main_total !== null
        ? r.converted_main_total
        : r.code_calculated_total || 0),
    0
  );

  const statusBadge =
    photo.status === "reading"
      ? { label: "Parsing…", cls: "bg-amber-500/20 text-amber-200 border-amber-400/40" }
      : photo.status === "error"
      ? { label: "Parse Error", cls: "bg-red-500/20 text-red-200 border-red-400/40" }
      : activeRows.length > 1
      ? {
          label: `⚠ ${activeRows.length}× entries`,
          cls: "bg-amber-500/30 text-amber-100 border-amber-400/60",
        }
      : matchedRows.length > 0
      ? {
          label: `${activeRows.length} ${activeRows.length === 1 ? "receipt" : "receipts"}`,
          cls: "bg-emerald-500/20 text-emerald-200 border-emerald-400/40",
        }
      : { label: "Unparsed", cls: "bg-white/15 text-white/90 border-white/25" };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Receipt Preview #${photo.globalIndex}`}
      className="fixed inset-0 z-[70] bg-slate-950/92 backdrop-blur-sm flex flex-col text-white select-none"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Top Controls Bar */}
      <div className="bg-slate-900/95 border-b border-white/15 px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-mono text-[12px] px-2 py-0.5 rounded bg-[#006EFF] text-white shrink-0">
            #{photo.globalIndex}
          </span>
          <div className="min-w-0">
            <div className="text-[15px] font-medium text-white truncate max-w-[220px] sm:max-w-[340px]">
              {firstRow?.merchant || photo.displayName}
            </div>
            <div className="text-[11.5px] text-white/65 truncate max-w-[220px] sm:max-w-[340px]">
              {photo.name}
            </div>
          </div>
          <span
            className={`text-[11.5px] px-2 py-0.5 rounded border font-medium whitespace-nowrap ${statusBadge.cls}`}
          >
            {statusBadge.label}
          </span>
        </div>

        {/* Zoom & Rotate Controls */}
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          {!isPdf && onRotatePhoto && (
            <div className="inline-flex items-center bg-white/10 rounded-[8px] border border-white/15 p-0.5">
              <button
                type="button"
                onClick={() => {
                  setSaveMessage(null);
                  onRotatePhoto(photo.id, -90);
                }}
                title="Rotate Left 90°"
                className="px-2.5 py-1.5 text-[13px] font-medium hover:bg-white/15 rounded-[6px] transition cursor-pointer whitespace-nowrap"
              >
                ↺ 90°
              </button>
              <button
                type="button"
                onClick={() => {
                  setSaveMessage(null);
                  onRotatePhoto(photo.id, 90);
                }}
                title="Rotate Right 90° (R)"
                className="px-2.5 py-1.5 text-[13px] font-medium hover:bg-white/15 rounded-[6px] transition cursor-pointer whitespace-nowrap"
              >
                ↻ 90°
              </button>
            </div>
          )}

          {onSavePhotoAndVerify &&
            ((!isPdf && rotation !== 0) ||
              (matchedRows.length > 0 && !isAllVerified) ||
              saveMessage) && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleSaveAndVerify()}
                className="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-55 text-white px-3.5 py-1.5 rounded-[8px] text-[13px] font-medium transition cursor-pointer whitespace-nowrap shadow-xs"
              >
                {isSaving
                  ? "Saving…"
                  : saveMessage
                  ? saveMessage
                  : !isPdf && rotation !== 0
                  ? matchedRows.length > 0
                    ? `Save Picture (${rotation}°) & Verify ✓`
                    : `Save Picture (${rotation}°) ✓`
                  : "Mark Verified ✓"}
              </button>
            )}

          {!isPdf && (
            <div className="inline-flex items-center bg-white/10 rounded-[8px] border border-white/15 p-0.5 tabular-nums">
              <button
                type="button"
                onClick={() => handleZoomBy(-0.35)}
                title="Zoom Out (-)"
                className="px-2.5 py-1.5 text-[14px] font-bold hover:bg-white/15 rounded-[6px] transition cursor-pointer"
              >
                −
              </button>
              <span className="px-2 text-[12.5px] font-mono min-w-[52px] text-center">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => handleZoomBy(0.35)}
                title="Zoom In (+)"
                className="px-2.5 py-1.5 text-[14px] font-bold hover:bg-white/15 rounded-[6px] transition cursor-pointer"
              >
                +
              </button>
              <button
                type="button"
                onClick={() => {
                  setZoom(2.5);
                  setPan({ x: 0, y: 0 });
                }}
                title="Quick Zoom 250%"
                className="px-2 py-1.5 text-[12px] font-medium hover:bg-white/15 rounded-[6px] transition cursor-pointer whitespace-nowrap border-l border-white/15"
              >
                250%
              </button>
              {(zoom !== 1 || pan.x !== 0 || pan.y !== 0) && (
                <button
                  type="button"
                  onClick={handleResetView}
                  title="Reset / Fit (0)"
                  className="px-2 py-1.5 text-[12px] font-medium hover:bg-white/15 rounded-[6px] transition cursor-pointer whitespace-nowrap border-l border-white/15"
                >
                  Fit
                </button>
              )}
            </div>
          )}

          {photos.length > 1 && (
            <div className="inline-flex items-center bg-white/10 rounded-[8px] border border-white/15 p-0.5">
              <button
                type="button"
                disabled={!prevPhoto}
                onClick={() => prevPhoto && onSelectPhoto(prevPhoto.id)}
                className="px-2.5 py-1.5 text-[13px] font-medium hover:bg-white/15 disabled:opacity-35 rounded-[6px] transition cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
              >
                ← Prev
              </button>
              <button
                type="button"
                disabled={!nextPhoto}
                onClick={() => nextPhoto && onSelectPhoto(nextPhoto.id)}
                className="px-2.5 py-1.5 text-[13px] font-medium hover:bg-white/15 disabled:opacity-35 rounded-[6px] transition cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
              >
                Next →
              </button>
            </div>
          )}

          {onInspectPhoto && (
            <button
              type="button"
              onClick={() => onInspectPhoto(photo)}
              className="bg-[#006EFF] hover:bg-[#1a7dff] text-white px-3.5 py-1.5 rounded-[8px] text-[13px] font-medium transition cursor-pointer whitespace-nowrap"
            >
              Inspect / Edit Details
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            className="bg-white/15 hover:bg-white/25 text-white px-3 py-1.5 rounded-[8px] text-[13.5px] font-medium transition cursor-pointer whitespace-nowrap"
          >
            Close ✕
          </button>
        </div>
      </div>

      {/* Interactive Image / PDF Viewport */}
      <div
        ref={viewportRef}
        onWheel={handleWheel}
        onDoubleClick={() => {
          if (isPdf) return;
          if (zoom > 1.2) {
            handleResetView();
          } else {
            setZoom(2.5);
            setPan({ x: 0, y: 0 });
          }
        }}
        onPointerDown={(e) => {
          if (isPdf || e.button !== 0) return;
          if (zoom <= 1 && pan.x === 0 && pan.y === 0) return;
          panStartRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origPanX: pan.x,
            origPanY: pan.y,
          };
          setIsPanning(true);
        }}
        className={`flex-1 min-h-0 relative overflow-hidden flex items-center justify-center p-4 ${
          isPdf
            ? ""
            : zoom > 1
            ? isPanning
              ? "cursor-grabbing"
              : "cursor-grab"
            : "cursor-zoom-in"
        }`}
      >
        {isPdf ? (
          <div className="w-full max-w-4xl h-full bg-white rounded-[12px] overflow-hidden border border-white/20 flex flex-col">
            <div className="bg-[#F2F7FF] text-[#006EFF] px-4 py-2 flex items-center justify-between text-[13px] border-b border-[#006EFF]/20">
              <span className="font-medium truncate">{photo.name}</span>
              {photo.objectUrl && (
                <a
                  href={photo.objectUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="shoebox-link text-[13px] font-medium shrink-0"
                >
                  Open PDF in new tab ↗
                </a>
              )}
            </div>
            {photo.objectUrl ? (
              <iframe
                src={photo.objectUrl}
                title={photo.name}
                className="w-full flex-1 border-0 bg-white"
              />
            ) : (
              <div className="flex-1 flex items-center justify-center text-[#006EFF]">
                PDF preview unavailable
              </div>
            )}
          </div>
        ) : resolvedImageSrc ? (
          <div
            onClick={() => {
              if (zoom === 1) {
                setZoom(2);
              }
            }}
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom}) rotate(${rotation}deg)`,
              transition: isPanning ? "none" : "transform 180ms ease-out",
            }}
            className="flex items-center justify-center origin-center"
          >
            <img
              src={resolvedImageSrc}
              alt={photo.displayName}
              referrerPolicy="no-referrer"
              draggable={false}
              onError={() => {
                if (!useBase64Fallback && photo.base64Data) {
                  setUseBase64Fallback(true);
                }
              }}
              className={`block object-contain shadow-2xl rounded-[4px] ${
                isRotatedSideways
                  ? "max-h-[70vw] max-w-[74vh]"
                  : "max-h-[78vh] max-w-[88vw]"
              }`}
            />
          </div>
        ) : (
          <div className="text-center text-white/70 space-y-2">
            <p className="text-[16px] m-0">
              Preview image unavailable for #{photo.globalIndex}
            </p>
            {onInspectPhoto && (
              <button
                type="button"
                onClick={() => onInspectPhoto(photo)}
                className="bg-[#006EFF] text-white px-4 py-2 rounded-[8px] text-[13.5px] font-medium cursor-pointer"
              >
                Inspect / Enter Receipt Details Manually
              </button>
            )}
          </div>
        )}
      </div>

      {/* Bottom Metadata & Shortcut Strip */}
      <div className="bg-slate-900/95 border-t border-white/15 px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-white/80 shrink-0">
        <div className="flex flex-wrap items-center gap-4 tabular-nums">
          {firstRow ? (
            <>
              <span>
                Merchant: <strong className="text-white">{firstRow.merchant || "Needs review"}</strong>
              </span>
              <span>
                Date: <strong className="text-white">{formatDisplayDate(firstRow.date)}</strong>
              </span>
              <span>
                Category: <strong className="text-white">{firstRow.category}</strong>
              </span>
              <span>
                Total:{" "}
                <strong className="text-white">
                  {formatCurrencyAmount(photoTotal, mainCurrency)}
                </strong>
              </span>
            </>
          ) : (
            <span>
              {photo.status === "reading"
                ? "Still parsing this file — click “Inspect / Edit Details” to preview or fill fields immediately."
                : photo.errorText
                ? `Note: ${photo.errorText}`
                : "No parsed row yet — click “Inspect / Edit Details” to enter or edit this receipt."}
            </span>
          )}
        </div>
        <span className="text-white/55 hidden md:inline">
          Scroll to zoom · Drag to pan · Double-click 250% · R rotate · Esc close
        </span>
      </div>
    </div>
  );
};
