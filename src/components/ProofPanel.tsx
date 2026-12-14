import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ComputedRow,
  ReceiptCategory,
  ReceiptRow,
  UploadedPhoto,
} from "../types";
import {
  ALL_RECEIPT_CATEGORIES,
  SCHEDULE_C_SECTIONS,
  resolveScheduleCLine,
} from "../utils/categorizer";
import {
  clearResolvedModelFlags,
  formatCurrencyAmount,
  getCurrencySymbol,
  getDuplicateClassificationLabel,
} from "../utils/engine";
import { RollingNumber, usePrefersReducedMotion } from "./MotionPrimitives";
import { COST_CENTER_OPTIONS } from "./WorkspaceSyncModal";

interface ProofPanelProps {
  row: ComputedRow;
  allRowsInPhoto: ComputedRow[];
  navigableRows?: ComputedRow[];
  allRows?: ComputedRow[];
  photo: UploadedPhoto | undefined;
  mainCurrency: string;
  phase: "entering" | "active" | "exiting";
  onSelectRow: (rowNumber: number) => void;
  onUpdateRow: (
    rowNumber: number,
    updater: (prev: ReceiptRow) => ReceiptRow
  ) => void;
  onSetRowVerification?: (
    rowNumber: number,
    mode: "verify" | "unverify" | "manual_review",
    reason?: string
  ) => Promise<{ ok: boolean; message: string }>;
  onOpenDuplicateCompare?: (primaryRowId: string, candidateRowId: string) => void;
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
  canUndoCrop?: boolean;
  onKeepOnlyRowOnPhoto?: (
    photoId: string,
    keepRowNumber: number
  ) => Promise<{ excludedCount: number; persisted: boolean }>;
  onOpenLightbox?: () => void;
  onDeleteRow?: (rowId: string) => void;
  onClose: () => void;
}

const CATEGORIES: ReceiptCategory[] = ALL_RECEIPT_CATEGORIES;

export const ProofPanel: React.FC<ProofPanelProps> = ({
  row,
  allRowsInPhoto,
  navigableRows = [],
  allRows = [],
  photo,
  mainCurrency,
  phase,
  onSelectRow,
  onUpdateRow,
  onSetRowVerification,
  onOpenDuplicateCompare,
  onRotatePhoto,
  onSavePhotoAndVerify,
  onUndoCropPhoto,
  canUndoCrop = false,
  onKeepOnlyRowOnPhoto,
  onOpenLightbox,
  onDeleteRow,
  onClose,
}) => {
  const reducedMotion = usePrefersReducedMotion();
  const [stage, setStage] = useState<number>(reducedMotion ? 5 : 0);
  const [zoomToBox, setZoomToBox] = useState<boolean>(true);
  const [manualZoom, setManualZoom] = useState<number>(1);
  const [panOffsetPx, setPanOffsetPx] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const [isPanningImage, setIsPanningImage] = useState<boolean>(false);
  const [useBase64Fallback, setUseBase64Fallback] = useState<boolean>(false);
  const panStartRef = useRef<{
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);
  const [showAuditHistory, setShowAuditHistory] = useState<boolean>(false);
  const [userAdjustedBox, setUserAdjustedBox] = useState<boolean>(false);
  const imageContainerRef = useRef<HTMLDivElement | null>(null);
  const [draggingCorner, setDraggingCorner] = useState<
    "nw" | "ne" | "sw" | "se" | "n" | "s" | "w" | "e" | null
  >(null);
  const frozenCameraRef = useRef<{
    scale: number;
    panX: number;
    panY: number;
  } | null>(null);

  const rotation = (((photo?.rotation ?? 0) % 360) + 360) % 360;
  const isRotatedSideways = rotation === 90 || rotation === 270;
  const isPdf = Boolean(
    photo &&
      (photo.mimeType === "application/pdf" ||
        photo.name.toLowerCase().endsWith(".pdf"))
  );

  const resolvedImageSrc = useMemo(() => {
    if (!photo) return "";
    if (!useBase64Fallback && photo.objectUrl) return photo.objectUrl;
    if (photo.base64Data) {
      return `data:${photo.mimeType || "image/jpeg"};base64,${photo.base64Data}`;
    }
    return photo.objectUrl || "";
  }, [photo, useBase64Fallback]);

  const orderedNavRows = useMemo(
    () =>
      navigableRows.length > 0
        ? navigableRows
        : allRows.length > 0
        ? allRows
        : allRowsInPhoto,
    [navigableRows, allRows, allRowsInPhoto]
  );

  const currentNavIndex = useMemo(
    () => orderedNavRows.findIndex((r) => r.row === row.row),
    [orderedNavRows, row.row]
  );

  const prevNavRow = useMemo(() => {
    if (currentNavIndex > 0) return orderedNavRows[currentNavIndex - 1];
    if (currentNavIndex === -1 && orderedNavRows.length > 0) {
      const earlier = orderedNavRows.filter((r) => r.row < row.row);
      return earlier.length > 0 ? earlier[earlier.length - 1] : null;
    }
    return null;
  }, [orderedNavRows, currentNavIndex, row.row]);

  const nextNavRow = useMemo(() => {
    if (currentNavIndex >= 0 && currentNavIndex < orderedNavRows.length - 1) {
      return orderedNavRows[currentNavIndex + 1];
    }
    if (currentNavIndex === -1 && orderedNavRows.length > 0) {
      return orderedNavRows.find((r) => r.row > row.row) ?? orderedNavRows[0];
    }
    return null;
  }, [orderedNavRows, currentNavIndex, row.row]);

  const nextFlaggedRow = useMemo(() => {
    const pool = allRows.length > 0 ? allRows : orderedNavRows;
    if (pool.length === 0) return null;
    const poolIdx = pool.findIndex((r) => r.row === row.row);
    const startIdx = poolIdx >= 0 ? poolIdx : 0;
    for (let offset = 1; offset <= pool.length; offset++) {
      const candidate = pool[(startIdx + offset) % pool.length];
      if (
        candidate.row !== row.row &&
        candidate.needs_check &&
        !candidate.excluded
      ) {
        return candidate;
      }
    }
    return null;
  }, [allRows, orderedNavRows, row.row]);

  // Close proof panel on Escape key; navigate receipts with ArrowUp/ArrowDown when not typing in an input
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]')) {
        return;
      }
      if (e.key === "Escape") {
        onClose();
        return;
      }
      const activeTag = document.activeElement?.tagName;
      if (
        activeTag === "INPUT" ||
        activeTag === "SELECT" ||
        activeTag === "TEXTAREA"
      ) {
        return;
      }
      if ((e.key === "ArrowUp" || e.key === "ArrowLeft") && prevNavRow) {
        e.preventDefault();
        onSelectRow(prevNavRow.row);
      } else if (
        (e.key === "ArrowDown" || e.key === "ArrowRight") &&
        nextNavRow
      ) {
        e.preventDefault();
        onSelectRow(nextNavRow.row);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, onSelectRow, prevNavRow, nextNavRow]);

  // Run staged entrance choreography from A7:
  // 0: panel grows scaleX (450ms, soft)
  // 1 (250ms): photo fades in (250ms)
  // 2 (450ms): receipt outline draws clockwise (400ms)
  // 3 (750ms): photo pans and scales to centre the box (500ms, ease-in-out)
  // 4 (950ms): "Row N" tag pops on spring; sum lines stagger in (50ms)
  useEffect(() => {
    if (reducedMotion) {
      setStage(5);
      return;
    }
    if (phase === "exiting") {
      setStage(0);
      return;
    }

    setStage(0);
    const t1 = window.setTimeout(() => setStage(1), 220);
    const t2 = window.setTimeout(() => setStage(2), 420);
    const t3 = window.setTimeout(() => setStage(3), 750);
    const t4 = window.setTimeout(() => setStage(4), 950);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
      window.clearTimeout(t4);
    };
  }, [row.row, phase, reducedMotion]);

  // Handle dragging bounding box corners locally at 60fps and commit once on pointerup (B5)
  const [draftBox, setDraftBox] = useState<
    [number, number, number, number] | null
  >(null);
  const draftBoxRef = useRef<[number, number, number, number] | null>(null);

  useEffect(() => {
    setDraftBox(null);
    draftBoxRef.current = null;
    setConfirmDelete(false);
    setSaveFeedback(null);
    setUserAdjustedBox(false);
    setManualZoom(1);
    setPanOffsetPx({ x: 0, y: 0 });
    setUseBase64Fallback(false);
  }, [row.row, photo?.id]);

  // Single source of truth for verification status — strictly separate from exclusion!
  const isRowVerified = row.is_verified;
  const activeRowsInPhoto = useMemo(
    () => allRowsInPhoto.filter((r) => !r.excluded),
    [allRowsInPhoto]
  );
  const otherUnverifiedInPhoto = useMemo(
    () =>
      allRowsInPhoto.filter(
        (r) => r.row !== row.row && !r.is_verified && !r.excluded
      ),
    [allRowsInPhoto, row.row]
  );

  // Resolve counterpart row for side-by-side duplicate comparison
  const duplicateCounterpart = useMemo(() => {
    const pool = allRows.length > 0 ? allRows : allRowsInPhoto;
    if (row.duplicate_of_id) {
      const byId = pool.find((r) => r.id === row.duplicate_of_id);
      if (byId) return byId;
    }
    if (row.duplicate_of !== null && row.duplicate_of !== undefined) {
      const byNum = pool.find((r) => r.row === row.duplicate_of);
      if (byNum) return byNum;
    }
    const pointingToMe = pool.find(
      (r) => r.id !== row.id && (r.duplicate_of_id === row.id || r.duplicate_of === row.row)
    );
    if (pointingToMe) return pointingToMe;
    if (allRowsInPhoto.length > 1) {
      const other = allRowsInPhoto.find((r) => r.id !== row.id);
      if (other) return other;
    }
    return null;
  }, [allRows, allRowsInPhoto, row.duplicate_of, row.duplicate_of_id, row.id, row.row]);

  const handleOpenCompare = () => {
    if (!onOpenDuplicateCompare || !duplicateCounterpart) return;
    if (row.duplicate_of_id === duplicateCounterpart.id || row.duplicate_of === duplicateCounterpart.row) {
      onOpenDuplicateCompare(duplicateCounterpart.id, row.id);
    } else {
      onOpenDuplicateCompare(row.id, duplicateCounterpart.id);
    }
  };

  const handleVerificationAction = async (
    mode: "verify" | "unverify" | "manual_review"
  ) => {
    if (isSaving) return;
    setIsSaving(true);
    setSaveFeedback(null);
    try {
      if (onSetRowVerification) {
        const res = await onSetRowVerification(row.row, mode);
        setSaveFeedback({ text: res.message, isError: !res.ok });
      } else {
        onUpdateRow(row.row, (prev) => ({
          ...prev,
          checked: mode === "verify",
          verified: mode === "verify",
          manual_review_override: mode !== "verify",
          manual_review_reason:
            mode === "manual_review"
              ? "Marked for manual review by user"
              : mode === "unverify"
              ? "Manually unverified by user"
              : null,
        }));
        setSaveFeedback({
          text:
            mode === "verify"
              ? "Verified ✓"
              : mode === "manual_review"
              ? "Marked for manual review"
              : "Unverified",
        });
      }
    } finally {
      setIsSaving(false);
    }
  };

  const [ymin, xmin, ymax, xmax] = draftBox ?? row.box_2d;
  const hasCropSelection = Boolean(
    photo &&
      !isPdf &&
      (userAdjustedBox
        ? ymin > 6 || xmin > 6 || ymax < 994 || xmax < 994
        : ymin > 28 || xmin > 28 || ymax < 972 || xmax < 972)
  );
  const shouldCropOnPrimarySave = Boolean(
    hasCropSelection && (userAdjustedBox || activeRowsInPhoto.length <= 1)
  );

  const handleSaveAndVerify = async (
    markAllRowsOnPhoto = false,
    explicitCrop?: boolean
  ) => {
    if (isSaving) return;
    setIsSaving(true);
    setSaveFeedback(null);
    try {
      const hadUnsavedRotation = Boolean(!isPdf && rotation !== 0);
      const applyCrop =
        explicitCrop !== undefined ? explicitCrop : shouldCropOnPrimarySave;
      const cropBoxToUse =
        applyCrop && hasCropSelection
          ? ([ymin, xmin, ymax, xmax] as [number, number, number, number])
          : null;

      if (photo && onSavePhotoAndVerify) {
        const ok = await onSavePhotoAndVerify(photo.id, {
          rowNumber: row.row,
          markVerified: !row.excluded,
          markAllRowsOnPhoto,
          cropBox: cropBoxToUse,
        });
        if (ok) {
          if (cropBoxToUse) {
            setUserAdjustedBox(false);
            setManualZoom(1);
            setPanOffsetPx({ x: 0, y: 0 });
          }
          setSaveFeedback({
            text:
              cropBoxToUse && hadUnsavedRotation
                ? "Cropped, rotated & saved ✓"
                : cropBoxToUse
                ? "Cropped to selection & saved ✓"
                : hadUnsavedRotation
                ? "Saved rotated picture & verified ✓"
                : markAllRowsOnPhoto
                ? `Saved & verified all ${allRowsInPhoto.length} rows ✓`
                : "Saved & Verified (persisted to server) ✓",
          });
        } else {
          setSaveFeedback({
            text: "Could not confirm server save — please retry.",
            isError: true,
          });
        }
      } else if (onSetRowVerification) {
        const res = await onSetRowVerification(row.row, "verify");
        setSaveFeedback({ text: res.message, isError: !res.ok });
      }
    } finally {
      setIsSaving(false);
    }
  };

  const handleUndoCrop = async () => {
    if (!photo || !onUndoCropPhoto || isSaving) return;
    setIsSaving(true);
    setSaveFeedback(null);
    try {
      const ok = await onUndoCropPhoto(photo.id);
      if (ok) {
        setUserAdjustedBox(false);
        setSaveFeedback({ text: "Crop undone — original photo restored" });
      } else {
        setSaveFeedback({
          text: "Could not confirm crop restore on server.",
          isError: true,
        });
      }
    } finally {
      setIsSaving(false);
    }
  };

  // Drag-to-pan viewport when zoomed in
  useEffect(() => {
    if (!isPanningImage) return;
    const handleMove = (e: PointerEvent) => {
      if (!panStartRef.current) return;
      setPanOffsetPx({
        x: panStartRef.current.origPanX + (e.clientX - panStartRef.current.startX),
        y: panStartRef.current.origPanY + (e.clientY - panStartRef.current.startY),
      });
    };
    const handleUp = () => {
      panStartRef.current = null;
      setIsPanningImage(false);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };
  }, [isPanningImage]);

  useEffect(() => {
    if (!draggingCorner) return;

    const handlePointerMove = (e: PointerEvent) => {
      const container = imageContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const screenNormX = (e.clientX - rect.left) / rect.width;
      const screenNormY = (e.clientY - rect.top) / rect.height;

      let unrotatedX = screenNormX;
      let unrotatedY = screenNormY;
      if (rotation === 90) {
        unrotatedX = screenNormY;
        unrotatedY = 1 - screenNormX;
      } else if (rotation === 180) {
        unrotatedX = 1 - screenNormX;
        unrotatedY = 1 - screenNormY;
      } else if (rotation === 270) {
        unrotatedX = 1 - screenNormY;
        unrotatedY = screenNormX;
      }

      const relX = Math.max(
        0,
        Math.min(1000, Math.round(unrotatedX * 1000))
      );
      const relY = Math.max(
        0,
        Math.min(1000, Math.round(unrotatedY * 1000))
      );

      let [bymin, bxmin, bymax, bxmax] = draftBoxRef.current ?? row.box_2d;
      const minSize = 25;
      if (draggingCorner === "nw") {
        bymin = Math.min(relY, bymax - minSize);
        bxmin = Math.min(relX, bxmax - minSize);
      } else if (draggingCorner === "ne") {
        bymin = Math.min(relY, bymax - minSize);
        bxmax = Math.max(relX, bxmin + minSize);
      } else if (draggingCorner === "sw") {
        bymax = Math.max(relY, bymin + minSize);
        bxmin = Math.min(relX, bxmax - minSize);
      } else if (draggingCorner === "se") {
        bymax = Math.max(relY, bymin + minSize);
        bxmax = Math.max(relX, bxmin + minSize);
      } else if (draggingCorner === "n") {
        bymin = Math.min(relY, bymax - minSize);
      } else if (draggingCorner === "s") {
        bymax = Math.max(relY, bymin + minSize);
      } else if (draggingCorner === "w") {
        bxmin = Math.min(relX, bxmax - minSize);
      } else if (draggingCorner === "e") {
        bxmax = Math.max(relX, bxmin + minSize);
      }
      const nextBox: [number, number, number, number] = [
        bymin,
        bxmin,
        bymax,
        bxmax,
      ];
      draftBoxRef.current = nextBox;
      setDraftBox(nextBox);
    };

    const handlePointerUp = () => {
      const committedBox = draftBoxRef.current;
      draftBoxRef.current = null;
      setDraftBox(null);
      frozenCameraRef.current = null;
      setDraggingCorner(null);
      if (committedBox) {
        setUserAdjustedBox(true);
        setSaveFeedback(null);
        onUpdateRow(row.row, (prev) => ({
          ...prev,
          box_2d: committedBox,
        }));
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [draggingCorner, row.row, row.box_2d, onUpdateRow, rotation]);

  const boxCenterX = (xmin + xmax) / 20; // 0..100%
  const boxCenterY = (ymin + ymax) / 20; // 0..100%
  const boxWPercent = Math.max(8, (xmax - xmin) / 10);
  const boxHPercent = Math.max(8, (ymax - ymin) / 10);

  const isManualZoomActive =
    Math.abs(manualZoom - 1) > 0.01 ||
    panOffsetPx.x !== 0 ||
    panOffsetPx.y !== 0;

  // Camera pan & scale to centre the receipt box when stage >= 3 (unless manual zoom is active or receipt already fills frame)
  const isAlreadyFullFrame = boxWPercent >= 88 && boxHPercent >= 88;
  const shouldCameraPan =
    !isManualZoomActive &&
    !reducedMotion &&
    !isAlreadyFullFrame &&
    stage >= 3 &&
    zoomToBox &&
    ymin >= 0 &&
    ymax <= 1000;

  const computedScale = isManualZoomActive
    ? manualZoom
    : shouldCameraPan
    ? Math.min(2.15, Math.max(1.08, 76 / Math.max(boxWPercent, boxHPercent)))
    : 1;
  const computedPanX = shouldCameraPan ? (50 - boxCenterX) * 0.55 : 0;
  const computedPanY = shouldCameraPan ? (50 - boxCenterY) * 0.55 : 0;

  const targetScale =
    draggingCorner && frozenCameraRef.current
      ? frozenCameraRef.current.scale
      : computedScale;
  const panX =
    draggingCorner && frozenCameraRef.current
      ? frozenCameraRef.current.panX
      : computedPanX;
  const panY =
    draggingCorner && frozenCameraRef.current
      ? frozenCameraRef.current.panY
      : computedPanY;

  const handleManualZoomStep = (delta: number) => {
    setZoomToBox(false);
    setManualZoom((prev) => {
      const next = Math.min(5, Math.max(0.75, Number((prev + delta).toFixed(2))));
      if (next <= 1) {
        setPanOffsetPx({ x: 0, y: 0 });
      }
      return next;
    });
  };

  const relevantConfidence =
    row.handwritten_tip !== null && row.handwritten_tip > 0
      ? {
          label: "tip",
          pct: Math.round((row.confidence?.handwritten_tip ?? 0.85) * 100),
        }
      : {
          label: "total",
          pct: Math.round((row.confidence?.printed_total ?? 0.95) * 100),
        };

  const currencySymbol = getCurrencySymbol(row.effective_currency);
  const sourceMeta = row.source_meta ?? photo?.sourceMeta;
  const sourceType = sourceMeta?.sourceType ?? "manual_upload";
  const effectiveCostCenter =
    row.cost_center || sourceMeta?.costCenter || "Unassigned";

  return (
    <div
      className="w-full h-full flex flex-col justify-between overflow-y-auto no-native-scrollbar select-none"
      style={{
        backgroundColor: "var(--blue-200)",
        color: "var(--blue-900)",
        padding: "var(--text-inset)",
        transformOrigin: "left center",
        transform:
          reducedMotion
            ? "none"
            : phase === "exiting"
            ? "scaleX(0)"
            : "scaleX(1)",
        opacity: reducedMotion ? (phase === "exiting" ? 0 : 1) : 1,
        transition: reducedMotion
          ? "opacity 150ms linear"
          : phase === "exiting"
          ? "transform 300ms var(--ease-in)"
          : "transform 450ms var(--ease-soft)",
      }}
    >
      {/* Top bar inside proof panel */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-2 shrink-0">
        <div className="flex flex-wrap items-center gap-3 text-[16px] lg:text-[18px] tabular-nums">
          <span>
            Row {row.row} · Photo {row.photo_index}
            {photo?.displayName ? ` · ${photo.displayName}` : ""}
          </span>
        </div>

        <div className="flex items-center gap-4 text-[16px] lg:text-[18px] tabular-nums">
          {(orderedNavRows.length > 1 || Boolean(prevNavRow || nextNavRow)) && (
            <>
              <button
                type="button"
                disabled={!prevNavRow}
                onClick={() => prevNavRow && onSelectRow(prevNavRow.row)}
                className="shoebox-link text-[15px] lg:text-[17px]"
              >
                ← prev
              </button>
              <button
                type="button"
                disabled={!nextNavRow}
                onClick={() => nextNavRow && onSelectRow(nextNavRow.row)}
                className="shoebox-link text-[15px] lg:text-[17px]"
              >
                next →
              </button>
            </>
          )}
          {nextFlaggedRow && nextFlaggedRow.row !== row.row && (
            <button
              type="button"
              onClick={() => onSelectRow(nextFlaggedRow.row)}
              className="shoebox-link text-[15px] lg:text-[17px]"
            >
              next to check
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="shoebox-link text-[18px] lg:text-[20px]"
          >
            close
          </button>
        </div>
      </div>

      {/* Preview Zoom, Rotate & Lightbox Controls Bar */}
      <div className="mb-2 px-3 py-2 bg-white/90 border border-[#006EFF]/25 rounded-[8px] flex flex-wrap items-center justify-between gap-2 text-[13px] text-[#006EFF] shrink-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="truncate max-w-[260px]">
            File: <strong>{photo?.name || `Photo ${row.photo_index}`}</strong>
          </span>
          {duplicateCounterpart && onOpenDuplicateCompare ? (
            <button
              type="button"
              onClick={handleOpenCompare}
              className="px-2 py-0.5 bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 rounded text-[12px] font-medium cursor-pointer whitespace-nowrap"
            >
              ⚖ Compare with #{duplicateCounterpart.row}
            </button>
          ) : row.duplicate_of ? (
            <button
              type="button"
              onClick={() => onSelectRow(row.duplicate_of!)}
              className="shoebox-link text-[12.5px] text-[#006EFF]"
            >
              compare #{row.duplicate_of}
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0 tabular-nums">
          {photo && !isPdf && onRotatePhoto && (
            <div className="inline-flex items-center bg-[#F2F7FF] border border-[#006EFF]/25 rounded-[6px] p-0.5">
              <button
                type="button"
                onClick={() => {
                  setSaveFeedback(null);
                  onRotatePhoto(photo.id, -90);
                }}
                title="Rotate Left 90°"
                className="px-2 py-1 text-[12px] font-medium hover:bg-white rounded transition cursor-pointer whitespace-nowrap"
              >
                ↺ Rotate
              </button>
              <button
                type="button"
                onClick={() => {
                  setSaveFeedback(null);
                  onRotatePhoto(photo.id, 90);
                }}
                title="Rotate Right 90°"
                className="px-2 py-1 text-[12px] font-medium hover:bg-white rounded transition cursor-pointer whitespace-nowrap border-l border-[#006EFF]/15"
              >
                ↻ Rotate
              </button>
              {rotation !== 0 && onSavePhotoAndVerify && (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => void handleSaveAndVerify(false)}
                  title="Permanently save rotated picture and mark receipt verified"
                  className="ml-1 px-2.5 py-1 text-[12px] font-medium bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded transition cursor-pointer whitespace-nowrap"
                >
                  {isSaving ? "Saving…" : `Save Rotation (${rotation}°) & Verify ✓`}
                </button>
              )}
            </div>
          )}

          {photo && !isPdf && hasCropSelection && onSavePhotoAndVerify && (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => void handleSaveAndVerify(false, true)}
              title="Crop out everything outside the selected blue box and save the photo"
              className="px-2.5 py-1 text-[12px] font-medium bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-[6px] transition cursor-pointer whitespace-nowrap shadow-xs"
            >
              {isSaving ? "Cropping…" : "✂ Crop to Selection"}
            </button>
          )}

          {photo && !isPdf && canUndoCrop && onUndoCropPhoto && (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => void handleUndoCrop()}
              title="Restore full uncropped photo"
              className="px-2.5 py-1 text-[12px] font-medium bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 rounded-[6px] transition cursor-pointer whitespace-nowrap"
            >
              ↺ Undo Crop
            </button>
          )}

          {photo && !isPdf && (
            <div className="inline-flex items-center bg-[#F2F7FF] border border-[#006EFF]/25 rounded-[6px] p-0.5">
              <button
                type="button"
                onClick={() => handleManualZoomStep(-0.35)}
                title="Zoom Out"
                className="px-2 py-1 text-[13px] font-bold hover:bg-white rounded transition cursor-pointer"
              >
                −
              </button>
              <span className="px-1.5 text-[12px] font-mono min-w-[44px] text-center">
                {Math.round(targetScale * 100)}%
              </span>
              <button
                type="button"
                onClick={() => handleManualZoomStep(0.35)}
                title="Zoom In"
                className="px-2 py-1 text-[13px] font-bold hover:bg-white rounded transition cursor-pointer"
              >
                +
              </button>
            </div>
          )}

          {!isPdf && (
            <button
              type="button"
              onClick={() => {
                setManualZoom(1);
                setPanOffsetPx({ x: 0, y: 0 });
                setZoomToBox((z) => !z);
              }}
              className="px-2.5 py-1 text-[12px] font-medium bg-[#F2F7FF] hover:bg-white border border-[#006EFF]/25 rounded-[6px] transition cursor-pointer whitespace-nowrap"
            >
              {zoomToBox && !isManualZoomActive ? "Full Photo" : "Focus Box"}
            </button>
          )}

          {isManualZoomActive && (
            <button
              type="button"
              onClick={() => {
                setManualZoom(1);
                setPanOffsetPx({ x: 0, y: 0 });
              }}
              className="px-2 py-1 text-[12px] font-medium bg-[#F2F7FF] hover:bg-white border border-[#006EFF]/25 rounded-[6px] transition cursor-pointer whitespace-nowrap"
            >
              Reset
            </button>
          )}

          {photo && onOpenLightbox && (
            <button
              type="button"
              onClick={onOpenLightbox}
              title="Open fullscreen zoom & rotate preview"
              className="px-2.5 py-1 text-[12px] font-medium bg-[#006EFF] hover:bg-[#0052cc] text-white rounded-[6px] transition cursor-pointer whitespace-nowrap"
            >
              ⤢ Fullscreen Zoom
            </button>
          )}
        </div>
      </div>

      {/* Photo viewport with receipt bounding boxes */}
      <div
        onWheel={(e) => {
          if (isPdf || !photo) return;
          e.preventDefault();
          handleManualZoomStep(e.deltaY < 0 ? 0.25 : -0.25);
        }}
        onDoubleClick={() => {
          if (isPdf || !photo) return;
          if (targetScale > 1.25 && isManualZoomActive) {
            setManualZoom(1);
            setPanOffsetPx({ x: 0, y: 0 });
          } else {
            setZoomToBox(false);
            setManualZoom(2.4);
            setPanOffsetPx({ x: 0, y: 0 });
          }
        }}
        onPointerDown={(e) => {
          if (isPdf || !photo || draggingCorner || e.button !== 0) return;
          if (targetScale <= 1.05 && panOffsetPx.x === 0 && panOffsetPx.y === 0) {
            return;
          }
          panStartRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origPanX: panOffsetPx.x,
            origPanY: panOffsetPx.y,
          };
          setIsPanningImage(true);
        }}
        className={`relative flex-1 min-h-[220px] w-full overflow-hidden flex items-center justify-center bg-[#B0D2FC] rounded-[8px] ${
          !isPdf && targetScale > 1.05
            ? isPanningImage
              ? "cursor-grabbing"
              : "cursor-grab"
            : ""
        }`}
      >
        {photo && (resolvedImageSrc || isPdf) ? (
          <div
            className="relative max-w-full max-h-full flex items-center justify-center"
            style={{
              opacity: stage >= 1 ? 1 : 0,
              transform: `translate3d(${panOffsetPx.x}px, ${panOffsetPx.y}px, 0) scale(${targetScale}) translate(${panX}%, ${panY}%)`,
              transition:
                draggingCorner || isPanningImage
                  ? "none"
                  : reducedMotion
                  ? "opacity 150ms linear"
                  : "opacity 250ms var(--ease-out), transform 350ms var(--ease-in-out)",
            }}
          >
            <div
              ref={imageContainerRef}
              className="relative inline-block origin-center"
              style={{
                transform: rotation ? `rotate(${rotation}deg)` : undefined,
                transition: reducedMotion ? "none" : "transform 220ms ease-out",
              }}
            >
              {isPdf ? (
                <div className="w-[340px] sm:w-[440px] h-[30vh] lg:h-[36vh] bg-white border border-[#006EFF] flex flex-col overflow-hidden">
                  <div className="px-3 py-1.5 bg-[#F5F9FF] border-b border-[#006EFF]/30 flex items-center justify-between gap-2 text-[12px] text-[#006EFF] shrink-0">
                    <span className="font-mono-badge px-1.5 py-0.5 bg-[#006EFF] text-white">
                      PDF RECEIPT
                    </span>
                    <span className="truncate flex-1">{photo.name}</span>
                    {photo.objectUrl && (
                      <a
                        href={photo.objectUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shoebox-link text-[12px] shrink-0"
                      >
                        open pdf ↗
                      </a>
                    )}
                  </div>
                  <iframe
                    src={photo.objectUrl}
                    title={`Receipt PDF ${row.photo_index}`}
                    className="w-full flex-1 border-0 bg-white"
                  />
                </div>
              ) : (
                <img
                  src={resolvedImageSrc}
                  alt={`Receipt photo ${row.photo_index}`}
                  referrerPolicy="no-referrer"
                  draggable={false}
                  onError={() => {
                    if (!useBase64Fallback && photo.base64Data) {
                      setUseBase64Fallback(true);
                    }
                  }}
                  className={`block object-contain select-none pointer-events-none ${
                    isRotatedSideways
                      ? "max-h-[30vh] lg:max-h-[34vh] max-w-[30vh] lg:max-w-[34vh]"
                      : "max-h-[34vh] lg:max-h-[42vh] w-auto max-w-full"
                  }`}
                />
              )}

              {/* Dimmed crop-out preview overlay outside the active selection box */}
              {!isPdf && (hasCropSelection || draggingCorner !== null) && (
                <>
                  <div
                    className="absolute pointer-events-none bg-slate-950/45"
                    style={{ top: 0, left: 0, right: 0, height: `${ymin / 10}%` }}
                  />
                  <div
                    className="absolute pointer-events-none bg-slate-950/45"
                    style={{ top: `${ymax / 10}%`, left: 0, right: 0, bottom: 0 }}
                  />
                  <div
                    className="absolute pointer-events-none bg-slate-950/45"
                    style={{
                      top: `${ymin / 10}%`,
                      left: 0,
                      width: `${xmin / 10}%`,
                      height: `${Math.max(0, (ymax - ymin) / 10)}%`,
                    }}
                  />
                  <div
                    className="absolute pointer-events-none bg-slate-950/45"
                    style={{
                      top: `${ymin / 10}%`,
                      left: `${xmax / 10}%`,
                      right: 0,
                      height: `${Math.max(0, (ymax - ymin) / 10)}%`,
                    }}
                  />
                </>
              )}

              {/* Other receipts on the same photo (click to select that row) */}
              {allRowsInPhoto
                .filter((other) => other.row !== row.row)
                .map((other) => {
                  const [oYmin, oXmin, oYmax, oXmax] = other.box_2d;
                  return (
                    <button
                      key={other.row}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectRow(other.row);
                      }}
                      title={`Select Row ${other.row}${other.excluded ? " (excluded)" : ""}`}
                      className={`absolute border border-dashed transition-colors cursor-pointer group ${
                        other.excluded
                          ? "border-slate-400/50 bg-slate-400/5 opacity-45 hover:opacity-80"
                          : "border-[#006EFF]/60 hover:border-[#006EFF] bg-[#006EFF]/5 hover:bg-[#006EFF]/15"
                      }`}
                      style={{
                        top: `${oYmin / 10}%`,
                        left: `${oXmin / 10}%`,
                        height: `${Math.max(2, (oYmax - oYmin) / 10)}%`,
                        width: `${Math.max(2, (oXmax - oXmin) / 10)}%`,
                      }}
                    >
                      <span className="absolute -top-6 left-0 px-1.5 py-0.5 text-[13px] bg-white text-[#006EFF] tabular-nums whitespace-nowrap opacity-85 group-hover:opacity-100">
                        Row {other.row}
                      </span>
                    </button>
                  );
                })}

              {/* Active receipt box: 2px blue-900 clockwise SVG draw + draggable corners & edges */}
              <div
                className="absolute pointer-events-none"
                style={{
                  top: `${ymin / 10}%`,
                  left: `${xmin / 10}%`,
                  height: `${Math.max(2, (ymax - ymin) / 10)}%`,
                  width: `${Math.max(2, (xmax - xmin) / 10)}%`,
                }}
              >
                <svg
                  className="w-full h-full overflow-visible"
                  viewBox="0 0 100 100"
                  preserveAspectRatio="none"
                >
                  <rect
                    x="0"
                    y="0"
                    width="100"
                    height="100"
                    fill="rgba(0, 110, 255, 0.04)"
                    stroke="#006EFF"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                    pathLength="400"
                    strokeDasharray="400"
                    strokeDashoffset={stage >= 2 ? 0 : 400}
                    style={{
                      transition: reducedMotion
                        ? "opacity 150ms linear"
                        : "stroke-dashoffset 400ms var(--ease-out)",
                    }}
                  />
                </svg>

                {/* "Row N" tag popping on spring */}
                <div
                  className="absolute -top-7 left-0 px-2 py-0.5 bg-[#006EFF] text-white text-[15px] tabular-nums whitespace-nowrap"
                  style={{
                    transform:
                      stage >= 4
                        ? "scale(1) translateY(0)"
                        : "scale(0.6) translateY(6px)",
                    opacity: stage >= 4 ? 1 : 0,
                    transformOrigin: "bottom left",
                    transition: reducedMotion
                      ? "opacity 150ms linear"
                      : "transform 300ms var(--ease-spring), opacity 200ms var(--ease-out)",
                  }}
                >
                  Row {row.row}
                </div>

                {/* Draggable corner & edge handles to adjust crop selection */}
                {(["nw", "ne", "sw", "se", "n", "s", "w", "e"] as const).map(
                  (handle) => {
                    const isCorner = handle.length === 2;
                    const posClass =
                      handle === "nw"
                        ? "-top-1.5 -left-1.5 w-3.5 h-3.5 cursor-nwse-resize"
                        : handle === "ne"
                        ? "-top-1.5 -right-1.5 w-3.5 h-3.5 cursor-nesw-resize"
                        : handle === "sw"
                        ? "-bottom-1.5 -left-1.5 w-3.5 h-3.5 cursor-nesw-resize"
                        : handle === "se"
                        ? "-bottom-1.5 -right-1.5 w-3.5 h-3.5 cursor-nwse-resize"
                        : handle === "n"
                        ? "-top-1.5 left-1/2 -translate-x-1/2 w-6 h-2.5 cursor-ns-resize rounded-xs"
                        : handle === "s"
                        ? "-bottom-1.5 left-1/2 -translate-x-1/2 w-6 h-2.5 cursor-ns-resize rounded-xs"
                        : handle === "w"
                        ? "top-1/2 -left-1.5 -translate-y-1/2 w-2.5 h-6 cursor-ew-resize rounded-xs"
                        : "top-1/2 -right-1.5 -translate-y-1/2 w-2.5 h-6 cursor-ew-resize rounded-xs";
                    return (
                      <div
                        key={handle}
                        onPointerDown={(e) => {
                          e.stopPropagation();
                          frozenCameraRef.current = {
                            scale: computedScale,
                            panX: computedPanX,
                            panY: computedPanY,
                          };
                          setDraggingCorner(handle);
                        }}
                        title={
                          isCorner
                            ? "Drag corner to adjust crop selection"
                            : "Drag edge to adjust crop selection"
                        }
                        className={`pointer-events-auto absolute bg-white border-2 border-[#006EFF] ${posClass}`}
                        style={{
                          opacity: stage >= 2 ? 1 : 0,
                          transition: "opacity 200ms var(--ease-out)",
                        }}
                      />
                    );
                  }
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="text-[18px] text-[#006EFF]/70">
            Photo {row.photo_index} preview unavailable
          </div>
        )}
      </div>

      {/* Editable proof details + 3-line sum below the photo */}
      <div className="pt-3 shrink-0 flex flex-col gap-2.5">
        {/* Multi-entry / Repeated Photo Manual Review Bar (e.g., 2x–9x rows on one photo) */}
        {allRowsInPhoto.length > 1 && (
          <div className="px-3 py-2 bg-amber-50 border border-amber-300 rounded-[8px] flex flex-col gap-1.5 text-[13px] text-amber-950">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium">
                ⚠ {activeRowsInPhoto.length} active{" "}
                {activeRowsInPhoto.length === 1 ? "entry" : "entries"} on Photo{" "}
                {row.photo_index} ({allRowsInPhoto.length} total extracted)
              </span>
              {photo && activeRowsInPhoto.length > 1 && onKeepOnlyRowOnPhoto && (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={async () => {
                    if (isSaving) return;
                    setIsSaving(true);
                    setSaveFeedback(null);
                    try {
                      const res = await onKeepOnlyRowOnPhoto(photo.id, row.row);
                      if (!res.persisted) {
                        setSaveFeedback({
                          text: "Could not confirm server save for deduplication.",
                          isError: true,
                        });
                      } else if (res.excludedCount > 0) {
                        setSaveFeedback({
                          text: `Kept Row #${row.row} & excluded ${res.excludedCount} repeated ${
                            res.excludedCount === 1 ? "entry" : "entries"
                          } (saved) ✓`,
                        });
                      }
                    } finally {
                      setIsSaving(false);
                    }
                  }}
                  className="bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white px-2.5 py-1 rounded-[6px] text-[12px] font-medium cursor-pointer transition whitespace-nowrap"
                >
                  Keep Only Row #{row.row} (Exclude {activeRowsInPhoto.length - (row.excluded ? 0 : 1)} Extras)
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {allRowsInPhoto.map((rItem) => (
                <button
                  key={rItem.id}
                  type="button"
                  onClick={() => onSelectRow(rItem.row)}
                  className={`px-2 py-0.5 rounded text-[11.5px] font-medium border cursor-pointer transition tabular-nums ${
                    rItem.row === row.row
                      ? "bg-[#006EFF] text-white border-[#006EFF]"
                      : rItem.excluded
                      ? "bg-white/60 text-slate-500 border-slate-300 line-through hover:bg-white"
                      : "bg-white text-amber-900 border-amber-300 hover:bg-amber-100"
                  }`}
                >
                  #{rItem.row} ·{" "}
                  {formatCurrencyAmount(
                    rItem.code_calculated_total,
                    rItem.effective_currency
                  )}
                  {rItem.excluded ? " (excl.)" : ""}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Always-visible Verification & Review Status Banner */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2.5 px-3 py-2 text-[14px] lg:text-[15px] tabular-nums rounded-[6px] border ${
            row.verification_status === "verified"
              ? "bg-emerald-50/90 border-emerald-300 text-emerald-950"
              : row.verification_status === "manual_review"
              ? "bg-amber-50 border-amber-300 text-amber-950"
              : "bg-white/85 border-[#006EFF]/25 text-[#006EFF]"
          }`}
          style={{
            opacity: stage >= 4 ? 1 : 0,
            transition: "opacity 250ms var(--ease-out)",
          }}
        >
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="font-medium">
              {isRowVerified
                ? otherUnverifiedInPhoto.length > 0
                  ? `✓ Verified (this row) · ${otherUnverifiedInPhoto.length} other ${otherUnverifiedInPhoto.length === 1 ? "row" : "rows"} on Photo ${row.photo_index} unverified`
                  : "✓ Verified — checked & confirmed"
                : row.verification_status === "manual_review"
                ? `⚑ Manual Review Override${row.manual_review_reason ? ` — ${row.manual_review_reason}` : ""}`
                : row.all_flags.length > 0
                ? `Unverified · Needs check: ${row.all_flags.map((f) => f.note).join(" · ")}`
                : "Unverified — pending manual confirmation"}
            </span>
            {row.excluded && (
              <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700 text-[11.5px] font-semibold">
                Excluded from totals
              </span>
            )}
            {row.duplicate_classification &&
              row.duplicate_classification !== "separate_purchase" && (
                <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300 text-[11.5px] font-semibold">
                  {getDuplicateClassificationLabel(row.duplicate_classification)}
                  {typeof row.duplicate_confidence === "number"
                    ? ` (${row.duplicate_confidence}%)`
                    : ""}
                </span>
              )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {row.tip_mismatch && (
              <button
                type="button"
                onClick={() =>
                  onUpdateRow(row.row, (prev) => ({
                    ...prev,
                    final_total: row.code_calculated_total,
                    confidence: { ...prev.confidence, printed_total: 1 },
                    flags: clearResolvedModelFlags(prev.flags, "final_total"),
                  }))
                }
                className="shoebox-link text-[13.5px]"
              >
                use code sum (
                {formatCurrencyAmount(
                  row.code_calculated_total,
                  row.effective_currency
                )}
                )
              </button>
            )}

            {duplicateCounterpart && onOpenDuplicateCompare && (
              <button
                type="button"
                onClick={handleOpenCompare}
                className="bg-amber-600 hover:bg-amber-700 text-white px-2.5 py-0.5 rounded text-[12.5px] font-medium cursor-pointer whitespace-nowrap"
              >
                ⚖ Compare Side-by-Side
              </button>
            )}

            {otherUnverifiedInPhoto.length > 0 && onSavePhotoAndVerify && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleSaveAndVerify(true)}
                className="bg-emerald-600 hover:bg-emerald-700 text-white px-2.5 py-0.5 rounded text-[12.5px] font-medium cursor-pointer"
              >
                Verify all {allRowsInPhoto.length} on Photo {row.photo_index}
              </button>
            )}

            {isRowVerified ? (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleVerificationAction("unverify")}
                className="px-2.5 py-0.5 rounded bg-white hover:bg-amber-100 text-amber-900 border border-amber-400 text-[12.5px] font-medium cursor-pointer disabled:opacity-50"
              >
                Unverify
              </button>
            ) : (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleVerificationAction("verify")}
                className="px-2.5 py-0.5 rounded bg-emerald-600 hover:bg-emerald-700 text-white text-[12.5px] font-medium cursor-pointer disabled:opacity-50"
              >
                ✓ Verify
              </button>
            )}

            <button
              type="button"
              disabled={isSaving}
              onClick={() => void handleVerificationAction("manual_review")}
              className="px-2.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 text-[12.5px] font-medium cursor-pointer disabled:opacity-50"
            >
              ⚑ Mark for Review
            </button>
          </div>
        </div>

        {/* Editable Merchant, Date, Category, Schedule C Section, Cost Center, Tax/VAT ID, Currency */}
        <div
          className="grid grid-cols-2 md:grid-cols-12 gap-2.5 pb-2.5 border-b border-[#006EFF]/25"
          style={{
            opacity: stage >= 4 ? 1 : 0,
            transform: stage >= 4 ? "translateY(0)" : "translateY(8px)",
            transition: reducedMotion
              ? "opacity 150ms linear"
              : "opacity 300ms var(--ease-out), transform 300ms var(--ease-out)",
          }}
        >
          <label className="col-span-2 md:col-span-4 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Merchant</span>
            <input
              type="text"
              value={row.merchant ?? ""}
              placeholder="Unreadable merchant"
              onChange={(e) =>
                onUpdateRow(row.row, (prev) => ({
                  ...prev,
                  merchant: e.target.value || null,
                  confidence: { ...prev.confidence, merchant: 1 },
                  flags: clearResolvedModelFlags(prev.flags, "merchant"),
                }))
              }
              className="bg-white/75 focus:bg-white text-[#006EFF] px-2 py-1 text-[16px] outline-none border border-transparent focus:border-[#006EFF]"
            />
          </label>

          <label className="col-span-1 md:col-span-2 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Date</span>
            <input
              type="text"
              value={row.date ?? ""}
              placeholder="YYYY-MM-DD"
              onChange={(e) =>
                onUpdateRow(row.row, (prev) => ({
                  ...prev,
                  date: e.target.value || null,
                  confidence: { ...prev.confidence, date: 1 },
                  flags: clearResolvedModelFlags(prev.flags, "date"),
                }))
              }
              className="bg-white/75 focus:bg-white text-[#006EFF] px-2 py-1 text-[16px] tabular-nums outline-none border border-transparent focus:border-[#006EFF]"
            />
          </label>

          <label className="col-span-1 md:col-span-2 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Category</span>
            <select
              value={row.category}
              onChange={(e) =>
                onUpdateRow(row.row, (prev) => ({
                  ...prev,
                  category: e.target.value as ReceiptCategory,
                }))
              }
              className="bg-white/75 focus:bg-white text-[#006EFF] px-2 py-1 text-[15px] outline-none border border-transparent focus:border-[#006EFF]"
            >
              {CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </label>

          <label className="col-span-2 md:col-span-4 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Schedule C Section</span>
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
              className="bg-white/75 focus:bg-white text-[#006EFF] px-2 py-1 text-[15px] font-medium outline-none border border-transparent focus:border-[#006EFF]"
            >
              {SCHEDULE_C_SECTIONS.map((sec) => (
                <option key={sec.line} value={sec.line}>
                  {sec.line}. {sec.name}
                </option>
              ))}
            </select>
          </label>

          <label className="col-span-1 md:col-span-4 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Cost Center</span>
            <select
              value={effectiveCostCenter}
              onChange={(e) =>
                onUpdateRow(row.row, (prev) => ({
                  ...prev,
                  cost_center: e.target.value,
                }))
              }
              className="bg-white/75 focus:bg-white text-[#006EFF] px-2 py-1 text-[15px] outline-none border border-transparent focus:border-[#006EFF]"
            >
              {COST_CENTER_OPTIONS.map((cc) => (
                <option key={cc} value={cc}>
                  {cc}
                </option>
              ))}
            </select>
          </label>

          <label className="col-span-1 md:col-span-3 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Receipt / Invoice #</span>
            <input
              type="text"
              value={row.receipt_number ?? ""}
              placeholder="None"
              onChange={(e) =>
                onUpdateRow(row.row, (prev) => ({
                  ...prev,
                  receipt_number: e.target.value || null,
                }))
              }
              className="bg-white/75 focus:bg-white text-[#006EFF] px-2 py-1 text-[15px] font-mono outline-none border border-transparent focus:border-[#006EFF]"
            />
          </label>

          <label className="col-span-1 md:col-span-3 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Tax / VAT ID</span>
            <input
              type="text"
              value={row.tax_id_or_vat ?? ""}
              placeholder="None"
              onChange={(e) =>
                onUpdateRow(row.row, (prev) => ({
                  ...prev,
                  tax_id_or_vat: e.target.value || null,
                  is_tax_invoice: e.target.value.trim()
                    ? true
                    : prev.is_tax_invoice,
                }))
              }
              className="bg-white/75 focus:bg-white text-[#006EFF] px-2 py-1 text-[15px] font-mono outline-none border border-transparent focus:border-[#006EFF]"
            />
          </label>

          <div className="col-span-2 md:col-span-2 flex flex-col gap-0.5">
            <span className="text-[13px] text-[#006EFF]/75">Curr</span>
            <div className="bg-white/60 text-[#006EFF] px-2 py-1 text-[16px] font-medium uppercase tabular-nums border border-transparent select-none">
              USD
            </div>
          </div>
        </div>

        {/* Three-line sum (printed total, handwritten tip, final total) + metadata */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
          <div className="md:col-span-7 flex flex-col gap-1.5 text-[18px] tabular-nums">
            {/* Line 1: Printed total */}
            <div
              className="flex items-center justify-between gap-4"
              style={{
                opacity: stage >= 4 ? 1 : 0,
                transform: stage >= 4 ? "translateY(0)" : "translateY(6px)",
                transition: reducedMotion
                  ? "opacity 150ms linear"
                  : "opacity 250ms var(--ease-out) 0ms, transform 250ms var(--ease-out) 0ms",
              }}
            >
              <span>Printed total</span>
              <div className="flex items-center gap-1">
                <span>{currencySymbol}</span>
                <input
                  type="number"
                  step="0.01"
                  value={row.printed_total ?? ""}
                  placeholder="0.00"
                  onChange={(e) => {
                    const rawVal =
                      e.target.value === "" ? null : parseFloat(e.target.value);
                    const nextPrinted = Number.isNaN(rawVal as number)
                      ? null
                      : rawVal;
                    onUpdateRow(row.row, (prev) => {
                      const hasNoTip =
                        prev.handwritten_tip === null ||
                        prev.handwritten_tip <= 0;
                      const shouldSyncFinal =
                        hasNoTip &&
                        (prev.final_total === prev.printed_total ||
                          prev.final_total === null);
                      return {
                        ...prev,
                        printed_total: nextPrinted,
                        final_total: shouldSyncFinal
                          ? nextPrinted
                          : prev.final_total,
                        confidence: { ...prev.confidence, printed_total: 1 },
                        flags: clearResolvedModelFlags(
                          prev.flags,
                          "printed_total"
                        ),
                      };
                    });
                  }}
                  className="w-28 text-right bg-white/75 focus:bg-white text-[#006EFF] px-2 py-0.5 tabular-nums outline-none border border-transparent focus:border-[#006EFF]"
                />
              </div>
            </div>

            {/* Line 2: Handwritten tip */}
            <div
              className="flex items-center justify-between gap-4"
              style={{
                opacity: stage >= 4 ? 1 : 0,
                transform: stage >= 4 ? "translateY(0)" : "translateY(6px)",
                transition: reducedMotion
                  ? "opacity 150ms linear"
                  : "opacity 250ms var(--ease-out) 50ms, transform 250ms var(--ease-out) 50ms",
              }}
            >
              <span>Handwritten tip</span>
              <div className="flex items-center gap-1">
                <span>{currencySymbol}</span>
                <input
                  type="number"
                  step="0.01"
                  value={row.handwritten_tip ?? ""}
                  placeholder="—"
                  onChange={(e) => {
                    const val =
                      e.target.value === "" ? null : parseFloat(e.target.value);
                    onUpdateRow(row.row, (prev) => ({
                      ...prev,
                      handwritten_tip: Number.isNaN(val as number) ? null : val,
                      confidence: { ...prev.confidence, handwritten_tip: 1 },
                      flags: clearResolvedModelFlags(
                        prev.flags,
                        "handwritten_tip"
                      ),
                    }));
                  }}
                  className="w-28 text-right bg-white/75 focus:bg-white text-[#006EFF] px-2 py-0.5 tabular-nums outline-none border border-transparent focus:border-[#006EFF]"
                />
              </div>
            </div>

            {/* Line 3: Final total */}
            <div
              className="flex items-center justify-between gap-4 pt-1 border-t border-[#006EFF]/30"
              style={{
                opacity: stage >= 4 ? 1 : 0,
                transform: stage >= 4 ? "translateY(0)" : "translateY(6px)",
                transition: reducedMotion
                  ? "opacity 150ms linear"
                  : "opacity 250ms var(--ease-out) 100ms, transform 250ms var(--ease-out) 100ms",
              }}
            >
              <span>Final total (code sum)</span>
              <div className="flex items-center gap-3">
                <RollingNumber
                  value={formatCurrencyAmount(
                    row.code_calculated_total,
                    row.effective_currency
                  )}
                  className="text-[20px]"
                />
                <input
                  type="number"
                  step="0.01"
                  value={row.final_total ?? ""}
                  placeholder="printed"
                  title="Receipt printed/written final total"
                  onChange={(e) => {
                    const val =
                      e.target.value === "" ? null : parseFloat(e.target.value);
                    onUpdateRow(row.row, (prev) => ({
                      ...prev,
                      final_total: Number.isNaN(val as number) ? null : val,
                      confidence: { ...prev.confidence, printed_total: 1 },
                      flags: clearResolvedModelFlags(prev.flags, "final_total"),
                    }));
                  }}
                  className="w-24 text-right bg-white/55 focus:bg-white text-[#006EFF] px-2 py-0.5 text-[16px] tabular-nums outline-none border border-transparent focus:border-[#006EFF]"
                />
              </div>
            </div>
          </div>

          {/* Right column: Tax, Time, Items, Duplicate / Exclude, Foreign conversion */}
          <div
            className="md:col-span-5 flex flex-col gap-2 text-[16px]"
            style={{
              opacity: stage >= 4 ? 1 : 0,
              transition: "opacity 250ms var(--ease-out) 150ms",
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[#006EFF]/80">
                Tax {row.tax_label ? `(${row.tax_label})` : ""}
              </span>
              <input
                type="number"
                step="0.01"
                value={row.tax ?? ""}
                placeholder="—"
                onChange={(e) => {
                  const val =
                    e.target.value === "" ? null : parseFloat(e.target.value);
                  onUpdateRow(row.row, (prev) => ({
                    ...prev,
                    tax: Number.isNaN(val as number) ? null : val,
                    confidence: { ...prev.confidence, tax: 1 },
                    flags: clearResolvedModelFlags(prev.flags, "tax"),
                  }));
                }}
                className="w-24 text-right bg-white/75 focus:bg-white text-[#006EFF] px-2 py-0.5 tabular-nums outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[#006EFF]/80">Items / Time</span>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  value={row.item_count ?? ""}
                  placeholder="—"
                  onChange={(e) => {
                    const val =
                      e.target.value === ""
                        ? null
                        : parseInt(e.target.value, 10);
                    onUpdateRow(row.row, (prev) => ({
                      ...prev,
                      item_count: Number.isNaN(val as number) ? null : val,
                    }));
                  }}
                  className="w-16 text-right bg-white/75 focus:bg-white text-[#006EFF] px-1.5 py-0.5 tabular-nums outline-none"
                />
                <input
                  type="text"
                  value={row.time ?? ""}
                  placeholder="—"
                  onChange={(e) =>
                    onUpdateRow(row.row, (prev) => ({
                      ...prev,
                      time: e.target.value || null,
                    }))
                  }
                  className="w-24 text-right bg-white/75 focus:bg-white text-[#006EFF] px-1.5 py-0.5 tabular-nums outline-none"
                />
              </div>
            </div>

            {/* Optional foreign currency rate + date conversion (B5) */}
            {row.is_foreign && (
              <div className="pt-1 border-t border-[#006EFF]/20 flex flex-col gap-1">
                <span className="text-[13px] text-[#006EFF]/80">
                  Convert to {mainCurrency} (requires rate &amp; date):
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    step="0.0001"
                    placeholder="Rate"
                    value={row.user_conversion_rate ?? ""}
                    onChange={(e) => {
                      const val =
                        e.target.value === ""
                          ? null
                          : parseFloat(e.target.value);
                      onUpdateRow(row.row, (prev) => ({
                        ...prev,
                        user_conversion_rate: Number.isNaN(val as number)
                          ? null
                          : val,
                      }));
                    }}
                    className="w-20 bg-white/75 focus:bg-white text-[#006EFF] px-1.5 py-0.5 text-[14px] tabular-nums outline-none"
                  />
                  <input
                    type="text"
                    placeholder="YYYY-MM-DD"
                    value={row.user_conversion_date ?? ""}
                    onChange={(e) =>
                      onUpdateRow(row.row, (prev) => ({
                        ...prev,
                        user_conversion_date: e.target.value || null,
                      }))
                    }
                    className="flex-1 bg-white/75 focus:bg-white text-[#006EFF] px-1.5 py-0.5 text-[14px] tabular-nums outline-none"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Bottom confidence, Save & Verify button, and exclusion line */}
        <div
          className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#006EFF]/20 text-[15px] text-[#006EFF]"
          style={{
            opacity: stage >= 4 ? 1 : 0,
            transition: "opacity 250ms var(--ease-out) 160ms",
          }}
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <span>
              Calculated in code · {relevantConfidence.label} read at{" "}
              {relevantConfidence.pct}% confidence
              {row.converted_main_total !== null
                ? ` · converted: ${formatCurrencyAmount(
                    row.converted_main_total,
                    mainCurrency
                  )} (${row.user_conversion_date})`
                : ""}
            </span>
            {saveFeedback && (
              <span
                className={`inline-flex items-center px-2.5 py-0.5 rounded text-white text-[13px] font-medium ${
                  saveFeedback.isError ? "bg-red-600" : "bg-emerald-600"
                }`}
              >
                {saveFeedback.text}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
            <button
              type="button"
              disabled={isSaving}
              onClick={() =>
                void handleVerificationAction(isRowVerified ? "unverify" : "verify")
              }
              className={`px-3 py-1 rounded-[7px] text-[13.5px] font-medium border cursor-pointer transition disabled:opacity-50 ${
                isRowVerified
                  ? "bg-emerald-50 text-emerald-800 border-emerald-400 hover:bg-amber-50 hover:text-amber-900 hover:border-amber-400"
                  : "bg-white text-[#006EFF] border-[#006EFF]/35 hover:bg-[#F2F7FF]"
              }`}
              title={
                isRowVerified
                  ? "Click to Unverify (enables persistent manual review override)"
                  : "Click to mark Verified"
              }
            >
              {isRowVerified ? "✓ Verified (Unverify)" : "✓ Verify"}
            </button>

            <button
              type="button"
              disabled={isSaving}
              onClick={() => void handleVerificationAction("manual_review")}
              className="px-2.5 py-1 rounded-[7px] text-[13.5px] font-medium bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-400 cursor-pointer transition disabled:opacity-50"
            >
              ⚑ Review
            </button>

            {photo && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleSaveAndVerify(false)}
                className="bg-emerald-600 hover:bg-emerald-700 disabled:opacity-55 text-white px-4 py-1.5 rounded-[8px] text-[14px] font-medium shadow-xs cursor-pointer transition whitespace-nowrap"
              >
                {isSaving
                  ? "Saving…"
                  : rotation !== 0 && !isPdf && shouldCropOnPrimarySave
                  ? row.excluded
                    ? `Rotate, Crop & Save`
                    : `Rotate, Crop & Verify ✓`
                  : rotation !== 0 && !isPdf
                  ? row.excluded
                    ? `Save Picture (${rotation}°)`
                    : `Save Picture (${rotation}°) & Verify ✓`
                  : shouldCropOnPrimarySave
                  ? row.excluded
                    ? "Crop & Save ✓"
                    : isRowVerified
                    ? "Crop & Save ✓"
                    : "Crop, Save & Verify ✓"
                  : row.excluded
                  ? "Save Changes ✓"
                  : isRowVerified
                  ? "Save Changes ✓"
                  : "Save & Mark Verified ✓"}
              </button>
            )}

            <button
              type="button"
              onClick={() =>
                onUpdateRow(row.row, (prev) => ({
                  ...prev,
                  excluded: !prev.excluded,
                }))
              }
              className="shoebox-link text-[14.5px]"
            >
              {row.excluded ? "include in totals" : "exclude from totals"}
            </button>

            {onDeleteRow &&
              (confirmDelete ? (
                <span className="inline-flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onDeleteRow(row.id)}
                    className="bg-red-600 text-white px-2.5 py-0.5 rounded text-[14px] font-medium hover:bg-red-700 cursor-pointer"
                  >
                    confirm delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="shoebox-link text-[14px]"
                  >
                    cancel
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="text-[14.5px] text-red-700 hover:text-red-800 underline underline-offset-4 cursor-pointer"
                >
                  delete receipt
                </button>
              ))}
          </div>
        </div>

        {/* Audit History Accordion */}
        {Array.isArray(row.audit_history) && row.audit_history.length > 0 && (
          <div className="pt-1 text-[12px] text-[#006EFF]/80">
            <button
              type="button"
              onClick={() => setShowAuditHistory((v) => !v)}
              className="underline hover:text-[#006EFF] cursor-pointer font-medium"
            >
              {showAuditHistory ? "▾ Hide" : "▸ Show"} Audit History ({row.audit_history.length}{" "}
              {row.audit_history.length === 1 ? "change" : "changes"})
            </button>
            {showAuditHistory && (
              <ul className="mt-1.5 max-h-32 overflow-y-auto bg-white/80 border border-[#006EFF]/20 rounded-[6px] p-2 space-y-1 text-[11.5px] text-slate-700 list-none m-0">
                {row.audit_history
                  .slice()
                  .reverse()
                  .map((entry) => (
                    <li
                      key={entry.id}
                      className="flex items-start justify-between gap-2 border-b border-slate-100 last:border-0 pb-1 last:pb-0"
                    >
                      <span>
                        <strong className="uppercase text-[10.5px] text-[#006EFF] mr-1.5">
                          {entry.action}
                        </strong>
                        {entry.details}
                      </span>
                      <span className="font-mono text-[10.5px] text-slate-400 whitespace-nowrap shrink-0">
                        {new Date(entry.timestamp).toLocaleString()}
                      </span>
                    </li>
                  ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
