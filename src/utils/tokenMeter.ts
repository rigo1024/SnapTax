export type FreeGeminiModel = "gemini-3.1-flash-lite" | "gemini-4-hydrogen";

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

export function createEmptyState(): TokenMeterState {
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

export function normalizeTokenMeterState(
  raw?: Partial<TokenMeterState> | null
): TokenMeterState {
  const today = getTodayKey();
  const month = getMonthKey();
  if (!raw) return createEmptyState();
  const sameDay = raw.todayDate === today;
  const sameMonth = raw.monthKey === month;

  return {
    todayDate: today,
    todayRequests: sameDay ? Number(raw.todayRequests) || 0 : 0,
    todayInputTokens: sameDay ? Number(raw.todayInputTokens) || 0 : 0,
    todayOutputTokens: sameDay ? Number(raw.todayOutputTokens) || 0 : 0,
    todayTotalTokens: sameDay ? Number(raw.todayTotalTokens) || 0 : 0,
    monthKey: month,
    monthlyRequests: sameMonth ? Number(raw.monthlyRequests) || 0 : 0,
    monthlyTotalTokens: sameMonth ? Number(raw.monthlyTotalTokens) || 0 : 0,
    lastModelUsed: raw.lastModelUsed ?? null,
    lastCallLatencyMs:
      typeof raw.lastCallLatencyMs === "number" ? raw.lastCallLatencyMs : null,
  };
}

export function getTokenMeterState(): TokenMeterState {
  return createEmptyState();
}

export function recordTokenUsage(
  delta: TokenUsageDelta,
  modelUsed?: string | null,
  latencyMs?: number | null,
  currentState?: TokenMeterState
): TokenMeterState {
  const current = normalizeTokenMeterState(currentState);
  if (
    delta.requestsMade <= 0 &&
    delta.totalTokens <= 0 &&
    delta.promptTokens <= 0 &&
    delta.outputTokens <= 0
  ) {
    return current;
  }

  return {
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
}

export function resetTokenMeter(): TokenMeterState {
  return createEmptyState();
}

export function getPreferredGeminiModel(): FreeGeminiModel {
  return "gemini-3.1-flash-lite";
}

export function savePreferredGeminiModel(_model: FreeGeminiModel): void {
  // Persisted on the server via /api/storage/state
}

