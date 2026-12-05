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
  authorizedFetch,
  setAuthSession,
  setUnauthorizedHandler,
} from "./utils/authSession";
import {
  buildPhotoBatches,
  isSupportedImageFile,
  processPhotoInBrowser,
  processPhotosConcurrently,
  stripFileExtension,
} from "./utils/imageProcessor";
import {
  clearServerStorage,
  fetchAuthStatus,
  loadHydratedStateFromServer,
  loginAdminAccount,
  logoutServerSession,
  pingServerSession,
  saveStateToServerStorage,
  setupAdminAccount,
  uploadPhotoToServerStorage,
} from "./utils/serverStorage";
import {
  type FreeGeminiModel,
  type TokenMeterState,
  type TokenUsageDelta,
  getPreferredGeminiModel,
  getTokenMeterState,
  normalizeTokenMeterState,
  recordTokenUsage,
  resetTokenMeter,
} from "./utils/tokenMeter";
import {
  type IngestedWorkspaceFile,
  getSavedWorkspaceSession,
  initAuth,
} from "./utils/workspaceLiveSync";

const MAX_PARALLEL_BATCHES = 3;
const UPLOAD_CONCURRENCY = 4;
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const KEEP_ALIVE_PING_INTERVAL_MS = 4 * 60 * 1000; // 4 minutes

function sanitizeRawReceipt(
  raw: RawReceiptFromModel,
  rowNumber: number,
  fallbackPhotoIndex: number,
  sourceMeta?: WorkspaceSourceMeta,
  sourcePhotoId?: string,
  receiptIndexInPhoto?: number
): ReceiptRow {
  const validCategories: ReceiptCategory[] = [
    "Meals",
    "Travel",
    "Lodging",
    "Office",
    "Other",
  ];
  const category: ReceiptCategory = validCategories.includes(
    raw.category as ReceiptCategory
  )
    ? (raw.category as ReceiptCategory)
    : "Other";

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
  const [allowAiFallback, setAllowAiFallback] = useState<boolean>(true);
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

  // Server-side authentication & storage hydration state (token kept strictly in JS memory)
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [authConfigured, setAuthConfigured] = useState<boolean>(true);
  const [isLoggedIn, setIsLoggedIn] = useState<boolean>(false);
  const [loggedInUsername, setLoggedInUsername] = useState<string | null>(null);
  const [isHydratingStorage, setIsHydratingStorage] = useState<boolean>(false);
  const [authSubmitting, setAuthSubmitting] = useState<boolean>(false);
  const [loginUsername, setLoginUsername] = useState<string>("admin");
  const [loginPassword, setLoginPassword] = useState<string>("");
  const [confirmPassword, setConfirmPassword] = useState<string>("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);

  const lastActivityAtRef = useRef<number>(Date.now());
  const lastPingAtRef = useRef<number>(Date.now());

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

  const pipelineRunIdRef = useRef<number>(0);
  const isHydratedRef = useRef<boolean>(false);
  const syncTimerRef = useRef<number | null>(null);

  // Store raw receipts by photo.id so adding/removing/re-indexing photos or retrying failed batches merges cleanly
  const receiptsByPhotoIdRef = useRef<Map<string, RawReceiptFromModel[]>>(
    new Map()
  );

  const allowAiFallbackRef = useRef<boolean>(allowAiFallback);
  useEffect(() => {
    allowAiFallbackRef.current = allowAiFallback;
  }, [allowAiFallback]);

  const preferredModelRef = useRef<FreeGeminiModel>(preferredModel);
  useEffect(() => {
    preferredModelRef.current = preferredModel;
  }, [preferredModel]);

  const tokenMeterRef = useRef<TokenMeterState>(tokenMeter);
  useEffect(() => {
    tokenMeterRef.current = tokenMeter;
  }, [tokenMeter]);

  const clearInMemoryReceiptState = useCallback(() => {
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    pipelineRunIdRef.current++;
    photosRef.current.forEach((p) => {
      if (p.objectUrl.startsWith("blob:")) {
        URL.revokeObjectURL(p.objectUrl);
      }
    });
    receiptsByPhotoIdRef.current.clear();
    photosRef.current = [];
    rowsRef.current = [];
    isHydratedRef.current = false;
    setPhotos([]);
    setRows([]);
    setTotalReceiptsFound(0);
    setRecentDiscoveries([]);
    setFailedBatches([]);
    setReadingPhase("idle");
  }, []);

  const syncStateToServerNow = useCallback(async () => {
    if (!isHydratedRef.current) return;
    try {
      await saveStateToServerStorage({
        photos: photosRef.current,
        rows: rowsRef.current,
        receiptsByPhotoId: receiptsByPhotoIdRef.current,
        settings: {
          allowAiFallback: allowAiFallbackRef.current,
          preferredModel: preferredModelRef.current,
        },
        tokenMeter: tokenMeterRef.current,
      });
    } catch (err) {
      console.error("Failed to sync receipts to server storage:", err);
    }
  }, []);

  const scheduleServerSync = useCallback(
    (immediate = false) => {
      if (!isHydratedRef.current) return;
      if (syncTimerRef.current !== null) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      if (immediate) {
        void syncStateToServerNow();
        return;
      }
      syncTimerRef.current = window.setTimeout(() => {
        syncTimerRef.current = null;
        void syncStateToServerNow();
      }, 350);
    },
    [syncStateToServerNow]
  );

  const hydrateAppFromServer = useCallback(async () => {
    setIsHydratingStorage(true);
    try {
      const loaded = await loadHydratedStateFromServer();
      photosRef.current.forEach((p) => {
        if (p.objectUrl.startsWith("blob:")) {
          URL.revokeObjectURL(p.objectUrl);
        }
      });
      receiptsByPhotoIdRef.current = loaded.receiptsByPhotoId;
      photosRef.current = loaded.photos;
      const verifiedLoadedRows = applyCodeVerifiedDuplicates(loaded.rows, []);
      rowsRef.current = verifiedLoadedRows;
      allowAiFallbackRef.current = loaded.settings.allowAiFallback;
      preferredModelRef.current = loaded.settings.preferredModel;
      const normalizedMeter = normalizeTokenMeterState(loaded.tokenMeter);
      tokenMeterRef.current = normalizedMeter;

      setPhotos(loaded.photos);
      setRows(verifiedLoadedRows);
      setTotalReceiptsFound(verifiedLoadedRows.length);
      setAllowAiFallback(loaded.settings.allowAiFallback);
      setPreferredModel(loaded.settings.preferredModel);
      setTokenMeter(normalizedMeter);
      isHydratedRef.current = true;
    } catch (err) {
      console.error("Failed to hydrate state from server:", err);
      isHydratedRef.current = true;
    } finally {
      setIsHydratingStorage(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearInMemoryReceiptState();
      setIsLoggedIn(false);
      setLoggedInUsername(null);
      setLoginPassword("");
      setLoginError(null);
      setLoginNotice("Your session expired. Please sign in again.");
    });
    return () => setUnauthorizedHandler(null);
  }, [clearInMemoryReceiptState]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const status = await fetchAuthStatus();
        if (!active) return;
        setAuthConfigured(status.configured);
        setLoginUsername(status.defaultUsername || "admin");
        if (status.authenticated && status.username) {
          setAuthSession(null, status.username, true);
          setLoggedInUsername(status.username);
          setIsLoggedIn(true);
          lastActivityAtRef.current = Date.now();
          lastPingAtRef.current = Date.now();
          await hydrateAppFromServer();
        }
      } catch {
        if (!active) return;
        setAuthConfigured(true);
      } finally {
        if (active) setAuthLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [hydrateAppFromServer]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoginNotice(null);
    setAuthSubmitting(true);
    try {
      const { token, username } = await loginAdminAccount(
        loginUsername,
        loginPassword
      );
      setAuthSession(token, username, true);
      setLoggedInUsername(username);
      setIsLoggedIn(true);
      lastActivityAtRef.current = Date.now();
      lastPingAtRef.current = Date.now();
      setLoginPassword("");
      await hydrateAppFromServer();
    } catch (err: unknown) {
      setLoginError(
        err instanceof Error ? err.message : "Invalid username or password."
      );
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    setLoginNotice(null);
    if (loginPassword.length < 8) {
      setLoginError("Password must be at least 8 characters long.");
      return;
    }
    if (loginPassword !== confirmPassword) {
      setLoginError("Passwords do not match.");
      return;
    }
    setAuthSubmitting(true);
    try {
      const { token, username } = await setupAdminAccount(
        loginUsername,
        loginPassword
      );
      setAuthConfigured(true);
      setAuthSession(token, username, true);
      setLoggedInUsername(username);
      setIsLoggedIn(true);
      lastActivityAtRef.current = Date.now();
      lastPingAtRef.current = Date.now();
      setLoginPassword("");
      setConfirmPassword("");
      await hydrateAppFromServer();
    } catch (err: unknown) {
      setLoginError(
        err instanceof Error ? err.message : "Failed to create admin account."
      );
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = useCallback(
    (reason?: string) => {
      void logoutServerSession();
      setAuthSession(null, null, false);
      clearInMemoryReceiptState();
      setIsLoggedIn(false);
      setLoggedInUsername(null);
      setLoginPassword("");
      setConfirmPassword("");
      setLoginError(null);
      setLoginNotice(typeof reason === "string" ? reason : null);
    },
    [clearInMemoryReceiptState]
  );

  // Enforce 30-minute inactivity auto-logout and refresh server sliding cookie while active
  useEffect(() => {
    if (!isLoggedIn) return;

    lastActivityAtRef.current = Date.now();
    lastPingAtRef.current = Date.now();
    let lastEventProcessedAt = 0;

    const recordActivity = () => {
      const now = Date.now();
      if (now - lastEventProcessedAt < 1000) return;
      lastEventProcessedAt = now;

      if (now - lastActivityAtRef.current >= INACTIVITY_TIMEOUT_MS) {
        handleLogout("Signed out after 30 minutes of inactivity.");
        return;
      }

      lastActivityAtRef.current = now;
      if (now - lastPingAtRef.current >= KEEP_ALIVE_PING_INTERVAL_MS) {
        lastPingAtRef.current = now;
        void pingServerSession();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastActivityAtRef.current >= INACTIVITY_TIMEOUT_MS) {
        handleLogout("Signed out after 30 minutes of inactivity.");
        return;
      }
      if (now - lastPingAtRef.current >= KEEP_ALIVE_PING_INTERVAL_MS) {
        lastPingAtRef.current = now;
        void pingServerSession();
      }
    };

    const intervalId = window.setInterval(() => {
      if (Date.now() - lastActivityAtRef.current >= INACTIVITY_TIMEOUT_MS) {
        handleLogout("Signed out after 30 minutes of inactivity.");
      }
    }, 30_000);

    const events: Array<keyof WindowEventMap> = [
      "mousemove",
      "mousedown",
      "keydown",
      "scroll",
      "touchstart",
      "click",
    ];
    for (const evt of events) {
      window.addEventListener(evt, recordActivity, { passive: true });
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      for (const evt of events) {
        window.removeEventListener(evt, recordActivity);
      }
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [isLoggedIn, handleLogout]);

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

  const handleRecordTokenUsage = useCallback(
    (
      delta: TokenUsageDelta,
      modelUsed?: string | null,
      latencyMs?: number | null
    ) => {
      const updated = recordTokenUsage(
        delta,
        modelUsed,
        latencyMs,
        tokenMeterRef.current
      );
      tokenMeterRef.current = updated;
      setTokenMeter(updated);
      scheduleServerSync(false);
    },
    [scheduleServerSync]
  );

  const handleResetTokenMeter = useCallback(() => {
    const fresh = resetTokenMeter();
    tokenMeterRef.current = fresh;
    setTokenMeter(fresh);
    scheduleServerSync(true);
  }, [scheduleServerSync]);

  // Sends a single batch to /api/read-receipts (local PDF/OCR first, optional Gemini free-tier fallback)
  const requestReadBatchWithRetry = async (
    batch: UploadedPhoto[],
    totalPhotosCount: number
  ): Promise<RawReceiptFromModel[]> => {
    const payload = {
      allowAiFallback: allowAiFallbackRef.current,
      preferredModel: preferredModelRef.current,
      photos: batch.map((p) => ({
        globalIndex: p.globalIndex,
        totalPhotos: totalPhotosCount,
        mimeType: p.mimeType || "image/jpeg",
        base64Data: p.base64Data || "",
      })),
    };

    const attemptCall = async (): Promise<RawReceiptFromModel[]> => {
      const res = await authorizedFetch("/api/read-receipts", {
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

    const orderedPhotos = [...(activePhotosSnapshot ?? photosRef.current)].sort(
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
      for (let rIdx = 0; rIdx < list.length; rIdx++) {
        orderedRaw.push({
          raw: { ...list[rIdx], photo_index: photo.globalIndex },
          photo,
          receiptIndexInPhoto: rIdx,
        });
      }
    }

    const initialRows: ReceiptRow[] = orderedRaw.map((entry, idx) => {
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
        entry.receiptIndexInPhoto
      );
    });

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
    scheduleServerSync(true);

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

    // Preprocess target photos & save original files to server storage using bounded concurrency
    const processedPhotos: UploadedPhoto[] = [];
    const newFailedBatches: FailedBatchInfo[] = [];

    type PrepOutcome =
      | { ok: true; photo: UploadedPhoto }
      | { ok: false; photo: UploadedPhoto; message: string };
    const prepResults: PrepOutcome[] = new Array(targetPhotos.length);
    let nextPrepIndex = 0;

    const uploadWithRetry = async (photo: UploadedPhoto) => {
      try {
        await uploadPhotoToServerStorage(photo);
      } catch {
        await new Promise((r) => window.setTimeout(r, 350));
        await uploadPhotoToServerStorage(photo);
      }
    };

    const prepWorker = async () => {
      while (nextPrepIndex < targetPhotos.length) {
        if (pipelineRunIdRef.current !== runId) return;
        const idx = nextPrepIndex++;
        const p = targetPhotos[idx];
        try {
          const ready = await processPhotoInBrowser({
            ...p,
            status: "reading" as const,
            errorText: undefined,
          });
          await uploadWithRetry(ready);
          prepResults[idx] = { ok: true, photo: ready };
        } catch (err: unknown) {
          const message =
            err instanceof Error
              ? err.message
              : `Could not process ${p.name}`;
          prepResults[idx] = { ok: false, photo: p, message };
        }
      }
    };

    await Promise.all(
      Array.from(
        { length: Math.min(UPLOAD_CONCURRENCY, Math.max(1, targetPhotos.length)) },
        () => prepWorker()
      )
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
              const foundForPhoto = byPhotoId.get(p.id)?.length ?? 0;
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
        scheduleServerSync(true);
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

    // Pre-shrink, strip EXIF, and persist to server storage in the background while user is on Landing screen
    void processPhotosConcurrently(newlyAdded, 4, (processed) => {
      setPhotos((prev) => {
        const next = prev.map((p) =>
          p.id === processed.id
            ? {
                ...p,
                objectUrl: processed.objectUrl,
                base64Data: processed.base64Data,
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
      void uploadPhotoToServerStorage(processed).catch(() => {
        // Will retry during runBatchesPipeline if needed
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
      scheduleServerSync(true);

      return next;
    });
  }, [scheduleServerSync]);

  const handleDeleteRows = useCallback(
    (rowIds: string[]) => {
      const targetIdSet = new Set(rowIds);
      if (targetIdSet.size === 0) return;

      const existingRows = rowsRef.current;
      const rowsToDelete = existingRows.filter((r) => targetIdSet.has(r.id));
      if (rowsToDelete.length === 0) return;

      const remainingRaw = existingRows.filter((r) => !targetIdSet.has(r.id));

      const survivingPhotoIds = new Set<string>();
      for (const r of remainingRaw) {
        if (r.source_photo_id) {
          survivingPhotoIds.add(r.source_photo_id);
        }
      }

      const deletedIndicesByPhotoId = new Map<string, Set<number>>();
      for (const r of rowsToDelete) {
        if (
          r.source_photo_id &&
          survivingPhotoIds.has(r.source_photo_id) &&
          typeof r.receipt_index_in_photo === "number"
        ) {
          const set =
            deletedIndicesByPhotoId.get(r.source_photo_id) ?? new Set<number>();
          set.add(r.receipt_index_in_photo);
          deletedIndicesByPhotoId.set(r.source_photo_id, set);
        }
      }

      for (const [photoId, idxSet] of deletedIndicesByPhotoId.entries()) {
        const list = receiptsByPhotoIdRef.current.get(photoId);
        if (list) {
          receiptsByPhotoIdRef.current.set(
            photoId,
            list.filter((_, idx) => !idxSet.has(idx))
          );
        }
      }

      const deletedPhotoIds = new Set<string>();
      for (const r of rowsToDelete) {
        if (r.source_photo_id && !survivingPhotoIds.has(r.source_photo_id)) {
          deletedPhotoIds.add(r.source_photo_id);
          receiptsByPhotoIdRef.current.delete(r.source_photo_id);
        }
      }

      if (deletedPhotoIds.size > 0) {
        setFailedBatches((prev) =>
          prev
            .map((b) => ({
              ...b,
              photoIds: b.photoIds.filter((pid) => !deletedPhotoIds.has(pid)),
            }))
            .filter((b) => b.photoIds.length > 0)
        );
      }

      const countByPhotoId = new Map<string, number>();
      for (const r of remainingRaw) {
        if (r.source_photo_id) {
          countByPhotoId.set(
            r.source_photo_id,
            (countByPhotoId.get(r.source_photo_id) ?? 0) + 1
          );
        }
      }

      const updatedPhotos = photosRef.current
        .filter((p) => {
          if (deletedPhotoIds.has(p.id)) {
            if (p.objectUrl.startsWith("blob:")) {
              URL.revokeObjectURL(p.objectUrl);
            }
            return false;
          }
          return true;
        })
        .map((p, idx) => ({
          ...p,
          globalIndex: idx + 1,
          receiptsCount: countByPhotoId.has(p.id)
            ? countByPhotoId.get(p.id)!
            : p.receiptsCount,
        }));

      const newIndexByPhotoId = new Map<string, number>();
      updatedPhotos.forEach((p) => newIndexByPhotoId.set(p.id, p.globalIndex));

      photosRef.current = updatedPhotos;
      setPhotos(updatedPhotos);

      const newReceiptIdxCounter = new Map<string, number>();
      const renumbered = remainingRaw.map((r, idx) => {
        let nextReceiptIdx = r.receipt_index_in_photo;
        if (
          r.source_photo_id &&
          deletedIndicesByPhotoId.has(r.source_photo_id)
        ) {
          const c = newReceiptIdxCounter.get(r.source_photo_id) ?? 0;
          nextReceiptIdx = c;
          newReceiptIdxCounter.set(r.source_photo_id, c + 1);
        }
        return {
          ...r,
          row: idx + 1,
          photo_index:
            (r.source_photo_id
              ? newIndexByPhotoId.get(r.source_photo_id)
              : undefined) ?? r.photo_index,
          receipt_index_in_photo: nextReceiptIdx,
        };
      });

      const verified = applyCodeVerifiedDuplicates(renumbered, []);
      rowsRef.current = verified;
      setRows(verified);
      setTotalReceiptsFound(verified.length);
      if (verified.length === 0) {
        setRecentDiscoveries([]);
      }
      scheduleServerSync(true);
    },
    [scheduleServerSync]
  );

  const handleDeleteRow = useCallback(
    (rowId: string) => {
      handleDeleteRows([rowId]);
    },
    [handleDeleteRows]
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
    scheduleServerSync(true);
    if (failedBatches.length === 0 || readingPhase !== "idle") return;
    const failedIds = new Set(failedBatches.flatMap((b) => b.photoIds));
    const toRetry = photos.filter((p) => failedIds.has(p.id));
    if (toRetry.length > 0) {
      void runBatchesPipeline(toRetry, photos.length, photos);
    }
  };

  const handleUpdateRow = useCallback(
    (rowNumber: number, updater: (prev: ReceiptRow) => ReceiptRow) => {
      setRows((prevRows) => {
        const next = prevRows.map((r) => (r.row === rowNumber ? updater(r) : r));
        rowsRef.current = next;
        scheduleServerSync(false);
        return next;
      });
    },
    [scheduleServerSync]
  );

  const handleChangeCostCenter = useCallback(
    (rowId: string, newCostCenter: string) => {
      setRows((prevRows) => {
        const next = prevRows.map((r) =>
          r.id === rowId ? { ...r, cost_center: newCostCenter } : r
        );
        rowsRef.current = next;
        scheduleServerSync(true);
        return next;
      });
    },
    [scheduleServerSync]
  );

  const handleToggleAiFallback = useCallback(() => {
    setAllowAiFallback((prev) => {
      const next = !prev;
      allowAiFallbackRef.current = next;
      scheduleServerSync(true);
      return next;
    });
  }, [scheduleServerSync]);

  const handleChangePreferredModel = useCallback(
    (model: FreeGeminiModel) => {
      preferredModelRef.current = model;
      setPreferredModel(model);
      scheduleServerSync(true);
    },
    [scheduleServerSync]
  );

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
    void clearServerStorage().catch((err) =>
      console.error("Failed to clear server storage:", err)
    );
  }, []);

  const engineOutput = useMemo(
    () => computeShoeboxEngine(rows, Math.max(1, photos.length)),
    [rows, photos.length]
  );

  return (
    <>
      {authLoading ? (
        <div className="w-full min-h-screen bg-[#006EFF] flex items-center justify-center p-4">
          <div className="bg-white rounded-[20px] shadow-2xl px-8 py-6 text-[#006EFF] font-medium text-[15px]">
            Connecting to SnapTax storage…
          </div>
        </div>
      ) : !isLoggedIn ? (
        <div className="w-full min-h-screen bg-[#006EFF] flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white rounded-[20px] shadow-2xl p-8 text-gray-900 border border-white/20">
            <div className="flex items-center gap-3 mb-6">
              <span className="w-10 h-10 rounded-xl bg-[#006EFF] text-white font-bold flex items-center justify-center text-xl shadow-md">
                S
              </span>
              <div>
                <h1 className="text-[22px] font-bold tracking-tight m-0 text-[#006EFF]">
                  {authConfigured ? "SnapTax Sign In" : "SnapTax First-Time Setup"}
                </h1>
                <span className="text-[13px] text-gray-500 font-medium">
                  {authConfigured
                    ? "Sign in to view and manage shared receipts"
                    : "Claim your admin account to secure shared app storage"}
                </span>
              </div>
            </div>

            {!authConfigured ? (
              <form onSubmit={handleSetupSubmit} className="space-y-4">
                <div>
                  <label className="block text-[13px] font-semibold text-gray-700 mb-1.5">
                    Admin Username
                  </label>
                  <input
                    type="text"
                    value={loginUsername}
                    onChange={(e) => setLoginUsername(e.target.value)}
                    placeholder="admin"
                    required
                    className="w-full px-4 py-3 rounded-[10px] border border-gray-300 text-[14.5px] focus:outline-none focus:ring-2 focus:ring-[#006EFF] focus:border-transparent transition text-gray-900 bg-white"
                  />
                </div>

                <div>
                  <label className="block text-[13px] font-semibold text-gray-700 mb-1.5">
                    Choose Admin Password (min 8 chars)
                  </label>
                  <input
                    type="password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter a strong password"
                    minLength={8}
                    required
                    className="w-full px-4 py-3 rounded-[10px] border border-gray-300 text-[14.5px] focus:outline-none focus:ring-2 focus:ring-[#006EFF] focus:border-transparent transition text-gray-900 bg-white"
                  />
                </div>

                <div>
                  <label className="block text-[13px] font-semibold text-gray-700 mb-1.5">
                    Confirm Password
                  </label>
                  <input
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter password"
                    minLength={8}
                    required
                    className="w-full px-4 py-3 rounded-[10px] border border-gray-300 text-[14.5px] focus:outline-none focus:ring-2 focus:ring-[#006EFF] focus:border-transparent transition text-gray-900 bg-white"
                  />
                </div>

                {loginError && (
                  <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-[13px] rounded-[10px] font-medium">
                    {loginError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={authSubmitting}
                  className="w-full bg-[#006EFF] text-white py-3 px-4 rounded-[10px] font-semibold text-[15px] hover:bg-[#0056cc] disabled:opacity-60 transition shadow-md cursor-pointer mt-2"
                >
                  {authSubmitting ? "Saving Account…" : "Create Admin Account & Sign In"}
                </button>
              </form>
            ) : (
              <form onSubmit={handleLoginSubmit} className="space-y-4">
                <div>
                  <label className="block text-[13px] font-semibold text-gray-700 mb-1.5">
                    Username
                  </label>
                  <input
                    type="text"
                    value={loginUsername}
                    onChange={(e) => setLoginUsername(e.target.value)}
                    placeholder="Enter username"
                    required
                    className="w-full px-4 py-3 rounded-[10px] border border-gray-300 text-[14.5px] focus:outline-none focus:ring-2 focus:ring-[#006EFF] focus:border-transparent transition text-gray-900 bg-white"
                  />
                </div>

                <div>
                  <label className="block text-[13px] font-semibold text-gray-700 mb-1.5">
                    Password
                  </label>
                  <input
                    type="password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="Enter password"
                    required
                    className="w-full px-4 py-3 rounded-[10px] border border-gray-300 text-[14.5px] focus:outline-none focus:ring-2 focus:ring-[#006EFF] focus:border-transparent transition text-gray-900 bg-white"
                  />
                </div>

                {loginNotice && !loginError && (
                  <div className="p-3 bg-amber-50 border border-amber-200 text-amber-800 text-[13px] rounded-[10px] font-medium">
                    {loginNotice}
                  </div>
                )}

                {loginError && (
                  <div className="p-3 bg-red-50 border border-red-200 text-red-700 text-[13px] rounded-[10px] font-medium">
                    {loginError}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={authSubmitting}
                  className="w-full bg-[#006EFF] text-white py-3 px-4 rounded-[10px] font-semibold text-[15px] hover:bg-[#0056cc] disabled:opacity-60 transition shadow-md cursor-pointer mt-2"
                >
                  {authSubmitting ? "Signing In…" : "Sign In to SnapTax"}
                </button>
              </form>
            )}

            <div className="mt-6 pt-5 border-t border-gray-100 text-center">
              <p className="m-0 text-[12px] text-gray-400">
                Receipts are stored on the app server disk across all logins
              </p>
            </div>
          </div>
        </div>
      ) : isHydratingStorage ? (
        <div className="w-full min-h-screen bg-[#006EFF] flex items-center justify-center p-4">
          <div className="bg-white rounded-[20px] shadow-2xl px-8 py-6 text-[#006EFF] font-medium text-[15px]">
            Loading saved receipts from app storage…
          </div>
        </div>
      ) : (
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
              onChangePreferredModel={handleChangePreferredModel}
              onRecordTokenUsage={handleRecordTokenUsage}
              onResetTokenMeter={handleResetTokenMeter}
              onToggleAiFallback={handleToggleAiFallback}
              onRetryFailedBatches={handleRetryFailedBatches}
              onSwitchToLocalAndRetry={handleSwitchToLocalAndRetry}
              onUpdateRow={handleUpdateRow}
              onDeleteRow={handleDeleteRow}
              onDeleteRows={handleDeleteRows}
              onDeletePhoto={handleRemovePhoto}
              onChangeCostCenter={handleChangeCostCenter}
              onAddFiles={handleAddFiles}
              onOpenWorkspaceModal={() => setIsWorkspaceModalOpen(true)}
              onNewPile={handleNewPile}
              onLogout={() => handleLogout()}
              loggedInUsername={loggedInUsername}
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
              onLogout={() => handleLogout()}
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
      )}
    </>
  );
}
