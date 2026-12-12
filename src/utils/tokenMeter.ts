export type FreeGeminiModel = "gemini-3.5-flash-lite" | "gemini-4-hydrogen";

export interface TokenUsageDelta {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  requestsMade: number;
}

export interface TokenMeterState {
  todayDate: string; // YYYY-MM-DD local date
  todayRequests: number;
  todayInputTokens: number;
  todayOutputTokens: number;
  todayTotalTokens: number;
  monthKey: string; // YYYY-MM
  monthlyRequests: number;
  monthlyTotalTokens: number;
  lastModelUsed: string | null;
  lastCallLatencyMs: number | null;
}

const STORAGE_KEY = "snaptax_gemini_token_meter_v1";
const MODEL_STORAGE_KEY = "snaptax_preferred_gemini_model_v1";
export const DAILY_FREE_QUOTA_LIMIT = 1500;

function getTodayKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getMonthKey(): string {
  return getTodayKey().slice(0, 7);
}

function createEmptyState(): TokenMeterState {
  return {
    todayDate: getTodayKey(),
    todayRequests: 0,
    todayInputTokens: 0,
    todayOutputTokens: 0,
    todayTotalTokens: 0,
    monthKey: getMonthKey(),
    monthlyRequests: 0,
    monthlyTotalTokens: 0,
    lastModelUsed: null,
    lastCallLatencyMs: null,
  };
}

export function getTokenMeterState(): TokenMeterState {
  const today = getTodayKey();
  const month = getMonthKey();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return createEmptyState();
    const parsed = JSON.parse(raw) as Partial<TokenMeterState>;
    const sameDay = parsed.todayDate === today;
    const sameMonth = parsed.monthKey === month;

    return {
      todayDate: today,
      todayRequests: sameDay ? Number(parsed.todayRequests) || 0 : 0,
      todayInputTokens: sameDay ? Number(parsed.todayInputTokens) || 0 : 0,
      todayOutputTokens: sameDay ? Number(parsed.todayOutputTokens) || 0 : 0,
      todayTotalTokens: sameDay ? Number(parsed.todayTotalTokens) || 0 : 0,
      monthKey: month,
      monthlyRequests: sameMonth ? Number(parsed.monthlyRequests) || 0 : 0,
      monthlyTotalTokens: sameMonth ? Number(parsed.monthlyTotalTokens) || 0 : 0,
      lastModelUsed: parsed.lastModelUsed ?? null,
      lastCallLatencyMs:
        typeof parsed.lastCallLatencyMs === "number"
          ? parsed.lastCallLatencyMs
          : null,
    };
  } catch {
    return createEmptyState();
  }
}

export function recordTokenUsage(
  delta: TokenUsageDelta,
  modelUsed?: string | null,
  latencyMs?: number | null
): TokenMeterState {
  const current = getTokenMeterState();
  if (
    delta.requestsMade <= 0 &&
    delta.totalTokens <= 0 &&
    delta.promptTokens <= 0 &&
    delta.outputTokens <= 0
  ) {
    return current;
  }

  const next: TokenMeterState = {
    ...current,
    todayRequests: current.todayRequests + (delta.requestsMade || 0),
    todayInputTokens: current.todayInputTokens + (delta.promptTokens || 0),
    todayOutputTokens: current.todayOutputTokens + (delta.outputTokens || 0),
    todayTotalTokens: current.todayTotalTokens + (delta.totalTokens || 0),
    monthlyRequests: current.monthlyRequests + (delta.requestsMade || 0),
    monthlyTotalTokens: current.monthlyTotalTokens + (delta.totalTokens || 0),
    lastModelUsed: modelUsed ?? current.lastModelUsed,
    lastCallLatencyMs:
      typeof latencyMs === "number" ? latencyMs : current.lastCallLatencyMs,
  };

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function resetTokenMeter(): TokenMeterState {
  const fresh = createEmptyState();
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh));
  } catch {
    // ignore storage errors
  }
  return fresh;
}

export function getPreferredGeminiModel(): FreeGeminiModel {
  try {
    const saved = window.localStorage.getItem(MODEL_STORAGE_KEY);
    if (saved === "gemini-3.5-flash-lite" || saved === "gemini-4-hydrogen") {
      return saved;
    }
  } catch {
    // ignore
  }
  return "gemini-3.5-flash-lite";
}

export function savePreferredGeminiModel(model: FreeGeminiModel): void {
  try {
    window.localStorage.setItem(MODEL_STORAGE_KEY, model);
  } catch {
    // ignore
  }
}
