import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LandingView, type ReadingPhase } from "./components/LandingView";
import { usePrefersReducedMotion } from "./components/MotionPrimitives";
import { ResultsView } from "./components/ResultsView";
import { WorkspaceSyncModal } from "./components/WorkspaceSyncModal";
import type {
  FailedBatchInfo,
  RawReceiptFromModel,
  ReceiptCategory,
  ReceiptRow,
  UploadedPhoto,
  WorkspaceSourceMeta,
} from "./types";
import {
  applyCodeVerifiedDuplicates,
  computeShoeboxEngine,
} from "./utils/engine";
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
  isSupportedImageFile,
  processPhotoInBrowser,
  processPhotosConcurrently,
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
} from "./utils/workspaceLiveSync";

const MAX_PARALLEL_BATCHES = 3;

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
    currency: raw.currency ? raw.currency.toUpperCase().trim() : null,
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
      currency: raw.confidence?.currency ?? 0.95,
      tax: raw.confidence?.tax ?? 0.9,
    },
    flags: Array.isArray(raw.flags) ? raw.flags : [],
    duplicate_of: null,
    duplicate_reason: null,
    excluded: false,
    checked: false,
    source_meta: sourceMeta,
    cost_center: sourceMeta?.costCenter || "Unassigned",
    source_photo_id: sourcePhotoId,
    receipt_index_in_photo: receiptIndexInPhoto,
    parse_method: raw.parse_method,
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

  const pipelineRunIdRef = useRef<number>(0);

  // Store raw receipts by photo.id so adding/removing/re-indexing photos or retrying failed batches merges cleanly
  const receiptsByPhotoIdRef = useRef<Map<string, RawReceiptFromModel[]>>(
    new Map()
  );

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

  // Sends a single batch to /api/read-receipts (local PDF/OCR first, optional Gemini free-tier fallback)
  const requestReadBatchWithRetry = async (
    batch: UploadedPhoto[],
    totalPhotosCount: number
  ): Promise<RawReceiptFromModel[]> => {
    const payload = {
      allowAiFallback: allowAiFallbackRef.current,
      preferredModel: preferredModelRef.current,
      vendorRules: vendorRulesRef.current,
      photos: batch.map((p) => ({
        globalIndex: p.globalIndex,
        totalPhotos: totalPhotosCount,
        mimeType: p.mimeType || "image/jpeg",
        base64Data: p.base64Data || "",
        ocrBase64Data: p.ocrBase64Data,
        ocrRotated90Base64Data: p.ocrRotated90Base64Data,
        likelySideways: p.likelySideways,
        fileName: p.name,
      })),
    };

    const attemptCall = async (): Promise<RawReceiptFromModel[]> => {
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
      return Array.isArray(data.receipts) ? data.receipts : [];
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

  const finalizeMergedReceiptsAndTransition = async (
    runId: number,
    activePhotosSnapshot?: UploadedPhoto[]
  ) => {
    if (pipelineRunIdRef.current !== runId) return;

    const latestPhotos =
      photosRef.current.length > 0
        ? photosRef.current
        : activePhotosSnapshot ?? [];
    const orderedPhotos = [...latestPhotos].sort(
      (a, b) => a.globalIndex - b.globalIndex
    );

    // Map existing rows by (source_photo_id, receipt_index_in_photo) so user edits on ResultsView survive adding new files
    const existingRowsByPhotoKey = new Map<string, ReceiptRow>();
    for (const r of rowsRef.current) {
      if (r.source_photo_id && typeof r.receipt_index_in_photo === "number") {
        existingRowsByPhotoKey.set(
          `${r.source_photo_id}__${r.receipt_index_in_photo}`,
          r
        );
      }
    }

    // 1. Merge batches in code: concatenate in photo order (1..orderedPhotos.length), number rows 1..N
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

    // Preserve any user-opened manual draft rows for photos that haven't produced parsed receipts yet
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

    // 2. Deterministic duplicate pass in code (0 AI tokens!)
    setReadingPhase("checking_duplicates");
    const modelDuplicates: Array<{
      row: number;
      duplicate_of: number;
      reason: string;
    }> = [];

    if (pipelineRunIdRef.current !== runId) return;

    // 3. Adding up in code (A5 Step 2: "Adding up…")
    setReadingPhase("adding_up");
    const verifiedRows = applyCodeVerifiedDuplicates(
      initialRows,
      modelDuplicates
    );
    rowsRef.current = verifiedRows;
    setRows(verifiedRows);

    if (screenRef.current === "results") {
      setReadingPhase("idle");
      return;
    }

    await new Promise((r) =>
      window.setTimeout(r, reducedMotion ? 80 : 200)
    );
    if (pipelineRunIdRef.current !== runId) return;

    // 4. Signature move: Landing -> Results (A7)
    setReadingPhase("transitioning_out");
    await new Promise((r) =>
      window.setTimeout(r, reducedMotion ? 140 : 960)
    );
    if (pipelineRunIdRef.current !== runId) return;

    setScreen("results");
    setReadingPhase("idle");
  };

  const runBatchesPipeline = async (
    targetPhotos: UploadedPhoto[],
    overrideTotalCount?: number,
    allPhotosSnapshot?: UploadedPhoto[]
  ) => {
    const runId = ++pipelineRunIdRef.current;
    setReadingPhase("reading_photos");
    setFailedBatches([]);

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

    // Preprocess target photos concurrently with per-photo error isolation
    const processedPhotos: UploadedPhoto[] = [];
    const newFailedBatches: FailedBatchInfo[] = [];

    const prepResults = await Promise.all(
      targetPhotos.map(async (p) => {
        try {
          const ready = await processPhotoInBrowser({
            ...p,
            status: "reading" as const,
            errorText: undefined,
          });
          return { ok: true as const, photo: ready };
        } catch (err: unknown) {
          const message =
            err instanceof Error
              ? err.message
              : `Could not process ${p.name}`;
          return { ok: false as const, photo: p, message };
        }
      })
    );

    if (pipelineRunIdRef.current !== runId) return;

    const processedById = new Map<string, UploadedPhoto>();
    const failedPrepIds = new Map<string, string>();

    for (const res of prepResults) {
      if (res.ok) {
        processedPhotos.push(res.photo);
        processedById.set(res.photo.id, res.photo);
      } else {
        failedPrepIds.set(res.photo.id, res.message);
        newFailedBatches.push({
          batchId: 900 + res.photo.globalIndex,
          startPhotoIndex: res.photo.globalIndex,
          endPhotoIndex: res.photo.globalIndex,
          photoIds: [res.photo.id],
          errorMessage: res.message,
        });
      }
    }

    setPhotos((prev) => {
      const next = prev.map((p) => {
        if (processedById.has(p.id)) return processedById.get(p.id)!;
        if (failedPrepIds.has(p.id)) {
          return {
            ...p,
            status: "error" as const,
            errorText: failedPrepIds.get(p.id),
          };
        }
        return p;
      });
      photosRef.current = next;
      return next;
    });

    if (processedPhotos.length === 0) {
      setFailedBatches(newFailedBatches);
      setReadingPhase("idle");
      return;
    }

    const totalCount =
      overrideTotalCount ??
      allPhotosSnapshot?.length ??
      photosRef.current.length;
    const batches = buildPhotoBatches(processedPhotos);

    // Run batches with max concurrency of 3 (B2)
    let nextBatchIndex = 0;

    const worker = async () => {
      while (nextBatchIndex < batches.length) {
        if (pipelineRunIdRef.current !== runId) return;
        const bIdx = nextBatchIndex++;
        const batch = batches[bIdx];
        const batchPhotoIds = new Set(batch.map((p) => p.id));
        const photoByGlobalIdx = new Map<number, UploadedPhoto>();
        for (const p of batch) {
          photoByGlobalIdx.set(p.globalIndex, p);
        }

        try {
          const batchReceipts = await requestReadBatchWithRetry(
            batch,
            totalCount
          );
          if (pipelineRunIdRef.current !== runId) return;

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
                  bakedPhotosById.set(photo.id, rotatedPhoto);
                  byPhotoId.set(
                    photo.id,
                    list.map((r) => ({
                      ...r,
                      box_2d: rotateBox2dCW(r.box_2d, firstRot),
                      detected_rotation_deg: 0,
                    }))
                  );
                } catch {
                  // Fallback to non-destructive CSS rotation if canvas bake fails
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

          // Compute new running total of receipts found across all completed photos
          let runningTotal = 0;
          const latestMerchants: Array<{
            merchant: string;
            total: number | null;
            currency: string;
          }> = [];
          receiptsByPhotoIdRef.current.forEach((list) => {
            runningTotal += list.length;
            for (const item of list) {
              if (item.merchant) {
                latestMerchants.push({
                  merchant: item.merchant,
                  total: item.final_total ?? item.printed_total ?? null,
                  currency: item.currency || "USD",
                });
              }
            }
          });
          setTotalReceiptsFound(runningTotal);
          setRecentDiscoveries(latestMerchants.slice(-6));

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
                  status: "done" as const,
                  receiptsCount: foundForPhoto,
                };
              }
              return {
                ...p,
                status: "done" as const,
                receiptsCount: foundForPhoto,
              };
            });
            photosRef.current = next;
            return next;
          });
        } catch (err: unknown) {
          if (pipelineRunIdRef.current !== runId) return;
          const message =
            err instanceof Error ? err.message : "Batch read failed";
          const startPhotoIndex = batch[0].globalIndex;
          const endPhotoIndex = batch[batch.length - 1].globalIndex;
          newFailedBatches.push({
            batchId: bIdx + 1,
            startPhotoIndex,
            endPhotoIndex,
            photoIds: batch.map((p) => p.id),
            errorMessage: message,
          });

          setPhotos((prev) => {
            const next = prev.map((p) =>
              batchPhotoIds.has(p.id)
                ? { ...p, status: "error" as const, errorText: message }
                : p
            );
            photosRef.current = next;
            return next;
          });
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(MAX_PARALLEL_BATCHES, batches.length) },
      () => worker()
    );
    await Promise.all(workers);

    if (pipelineRunIdRef.current !== runId) return;

    if (newFailedBatches.length > 0) {
      setFailedBatches(newFailedBatches);
      if (screenRef.current === "results") {
        await finalizeMergedReceiptsAndTransition(runId, allPhotosSnapshot);
      } else {
        setReadingPhase("idle");
      }
      return;
    }

    await finalizeMergedReceiptsAndTransition(runId, allPhotosSnapshot);
  };

  const runBatchesPipelineRef = useRef(runBatchesPipeline);
  runBatchesPipelineRef.current = runBatchesPipeline;

  const handleAddFiles = useCallback((fileList: FileList | File[]) => {
    const incoming = Array.from(fileList).filter(isSupportedImageFile);
    if (incoming.length === 0) return;

    const startIdx = photosRef.current.length;
    const newlyAdded: UploadedPhoto[] = incoming.map((file, idx) => ({
      id: `${file.name}-${file.size}-${Date.now()}-${idx}-${Math.random()
        .toString(36)
        .slice(2, 7)}`,
      globalIndex: startIdx + idx + 1,
      file,
      name: file.name,
      displayName: stripFileExtension(file.name),
      objectUrl: URL.createObjectURL(file),
      status: "idle",
      receiptsCount: 0,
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

    if (screenRef.current === "results") {
      const pendingPhotos = combined.filter(
        (p) => p.status !== "done" || !receiptsByPhotoIdRef.current.has(p.id)
      );
      void runBatchesPipelineRef.current(
        pendingPhotos.length > 0 ? pendingPhotos : combined.slice(startIdx),
        combined.length,
        combined
      );
      return;
    }

    // Pre-shrink & strip EXIF concurrently in the background while user is on Landing screen
    void processPhotosConcurrently(newlyAdded, 4, (processed) => {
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
              }
            : p
        );
        photosRef.current = next;
        return next;
      });
    }).catch(() => {
      // Any individual decode error will be caught and surfaced during batch pipeline
    });
  }, []);

  const handleIngestWorkspaceFiles = useCallback(
    (items: IngestedWorkspaceFile[]) => {
      const validItems = items.filter((it) => isSupportedImageFile(it.file));
      if (validItems.length === 0) return;

      const startIdx = photosRef.current.length;
      const newlyAdded: UploadedPhoto[] = validItems.map((item, idx) => ({
        id: `ws-${item.file.name}-${item.file.size}-${Date.now()}-${idx}-${Math.random()
          .toString(36)
          .slice(2, 7)}`,
        globalIndex: startIdx + idx + 1,
        file: item.file,
        name: item.file.name,
        displayName: stripFileExtension(item.file.name),
        objectUrl: URL.createObjectURL(item.file),
        status: "idle",
        receiptsCount: 0,
        sourceMeta: item.sourceMeta,
      }));

      const combined = [...photosRef.current, ...newlyAdded].map((p, i) => ({
        ...p,
        globalIndex: i + 1,
      }));
      photosRef.current = combined;
      setPhotos(combined);
      setPrivacyAccepted(true);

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

  const handleRemovePhoto = useCallback((id: string) => {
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
          return removedPhoto ? r.photo_index !== removedPhoto.globalIndex : true;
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

      return next;
    });
  }, []);

  const handleDeleteRow = useCallback(
    (rowId: string) => {
      const target = rowsRef.current.find((r) => r.id === rowId);
      if (!target) return;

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
              ? { ...p, receiptsCount: Math.max(0, p.receiptsCount - 1) }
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
      const verified = applyCodeVerifiedDuplicates(renumbered, []);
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

      let updatedTarget = updater(prevTarget);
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
            };
            finalRows = finalRows.map((r) =>
              r.row === rowNumber ? updatedTarget : r
            );
          }
        }
      }

      rowsRef.current = finalRows;
      setRows(finalRows);
    },
    []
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
        };
      });
      rowsRef.current = nextRows;
      setRows(nextRows);
    }
    setLearnedNotice(null);
  }, []);

  const handleDeleteVendorRule = useCallback((vendorKey: string) => {
    const nextRules = removeVendorCategoryRule(vendorRulesRef.current, vendorKey);
    vendorRulesRef.current = nextRules;
    setVendorRules(nextRules);
  }, []);

  const handleChangeCostCenter = useCallback(
    (rowId: string, newCostCenter: string) => {
      setRows((prevRows) => {
        const next = prevRows.map((r) =>
          r.id === rowId ? { ...r, cost_center: newCostCenter } : r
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
              }
            : p
        );
        photosRef.current = next;
        return next;
      });
    },
    []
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
        return {
          ...r,
          category: resolvedCat,
          schedule_c_line: resolvedLine,
        };
      });
      rowsRef.current = next;
      return next;
    });
  }, []);

  const handleNewPile = useCallback(() => {
    pipelineRunIdRef.current++;
    photosRef.current.forEach((p) => {
      if (p.objectUrl.startsWith("blob:")) {
        URL.revokeObjectURL(p.objectUrl);
      }
    });
    receiptsByPhotoIdRef.current.clear();
    photosRef.current = [];
    rowsRef.current = [];
    setPhotos([]);
    setRows([]);
    setTotalReceiptsFound(0);
    setRecentDiscoveries([]);
    setFailedBatches([]);
    setReadingPhase("idle");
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
          onRotatePhoto={handleRotatePhoto}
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
          onGoToDashboard={() => setScreen("results")}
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
