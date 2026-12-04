import React, { useState } from "react";
import {
  CheckCircle2,
  RotateCcw,
  Sparkles,
  Zap,
  ShieldCheck,
  AlertTriangle,
} from "lucide-react";
import { authorizedFetch } from "../utils/authSession";
import {
  DAILY_FREE_QUOTA_LIMIT,
  type FreeGeminiModel,
  type TokenMeterState,
  type TokenUsageDelta,
} from "../utils/tokenMeter";

interface AiSettingsPanelProps {
  tokenMeter: TokenMeterState;
  preferredModel: FreeGeminiModel;
  allowAiFallback: boolean;
  onChangePreferredModel: (model: FreeGeminiModel) => void;
  onToggleAiFallback: () => void;
  onRecordUsage: (
    delta: TokenUsageDelta,
    modelUsed?: string | null,
    latencyMs?: number | null
  ) => void;
  onResetMeter: () => void;
}

export const AiSettingsPanel: React.FC<AiSettingsPanelProps> = ({
  tokenMeter,
  preferredModel,
  allowAiFallback,
  onChangePreferredModel,
  onToggleAiFallback,
  onRecordUsage,
  onResetMeter,
}) => {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    status?: number;
    message: string;
  } | null>(null);

  const remainingRequests = Math.max(
    0,
    DAILY_FREE_QUOTA_LIMIT - tokenMeter.todayRequests
  );
  const quotaPct = Math.min(
    100,
    Math.max(
      1,
      (tokenMeter.todayRequests / DAILY_FREE_QUOTA_LIMIT) * 100
    )
  );
  const avgTokensPerCall =
    tokenMeter.monthlyRequests > 0
      ? Math.round(tokenMeter.monthlyTotalTokens / tokenMeter.monthlyRequests)
      : 0;

  const handleTestCall = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await authorizedFetch("/api/test-gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preferredModel }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setTestResult({
          ok: false,
          status: res.status,
          message:
            data.error ||
            `Test call failed (${res.status}). Check GEMINI_API_KEY in your server environment.`,
        });
        return;
      }

      const usage: TokenUsageDelta = {
        promptTokens: Number(data.usage?.promptTokens) || 0,
        outputTokens: Number(data.usage?.outputTokens) || 0,
        totalTokens: Number(data.usage?.totalTokens) || 0,
        requestsMade: 1,
      };
      onRecordUsage(usage, data.modelUsed, data.latencyMs);
      setTestResult({
        ok: true,
        message: `Connected to ${data.modelUsed} in ${data.latencyMs}ms · Measured ${usage.promptTokens} input + ${usage.outputTokens} output = ${usage.totalTokens} tokens ($0.00 Free Tier).`,
      });
    } catch (err) {
      setTestResult({
        ok: false,
        message:
          err instanceof Error
            ? err.message
            : "Could not reach /api/test-gemini",
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="max-w-5xl mx-auto space-y-5 pb-12">
      {/* Main Telemetry & Inspector Container */}
      <div className="bg-[#FFFDF5] border border-amber-300/80 rounded-[18px] p-5 sm:p-6 shadow-sm space-y-5">
        {/* Header Row */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-amber-200/80">
          <div className="flex items-start gap-3.5">
            <div className="w-11 h-11 rounded-[12px] bg-amber-100/90 border border-amber-300/70 flex items-center justify-center text-amber-600 shrink-0">
              <Sparkles className="w-5 h-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[17px] sm:text-[18px] font-semibold text-slate-900 m-0">
                  Google Gemini AI Token Telemetry &amp; Inspector
                </h2>
                <span className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300/60">
                  Live Meter
                </span>
              </div>
              <p className="m-0 text-[13px] text-slate-600 mt-0.5">
                Real-time token tracking for receipt vision fallback, handwritten tips, and multi-receipt photos.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              disabled={testing}
              onClick={handleTestCall}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-gradient-to-r from-violet-600 to-purple-600 text-white text-[13px] font-semibold shadow-sm hover:from-violet-700 hover:to-purple-700 disabled:opacity-60 transition cursor-pointer"
            >
              <Zap className="w-3.5 h-3.5 fill-current" />
              <span>{testing ? "Testing…" : "Test 1 Call & Measure"}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                onResetMeter();
                setTestResult(null);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-white text-slate-700 border border-amber-300 text-[13px] font-medium hover:bg-amber-50 transition cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset Meter</span>
            </button>
          </div>
        </div>

        {/* Test Call Result Banner */}
        {testResult && (
          <div
            className={`rounded-[12px] px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center justify-between gap-3 border ${
              testResult.ok
                ? "bg-emerald-50 border-emerald-200 text-emerald-900"
                : "bg-red-50 border-red-200 text-red-900"
            }`}
          >
            <div className="flex items-start gap-2.5">
              {testResult.ok ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              )}
              <span>{testResult.message}</span>
            </div>
            {!testResult.ok && allowAiFallback && (
              <button
                type="button"
                onClick={() => {
                  onToggleAiFallback();
                  setTestResult({
                    ok: true,
                    message:
                      "Switched to 100% Local-Only Mode (0 AI calls). SnapTax will now parse PDFs and receipt photos completely locally without using Gemini credits.",
                  });
                }}
                className="shrink-0 bg-emerald-700 text-white px-3 py-1.5 rounded-[8px] text-[12.5px] font-medium hover:bg-emerald-800 transition cursor-pointer"
              >
                Use 100% Local Mode (0 AI)
              </button>
            )}
          </div>
        )}

        {/* Daily Quota Progress Box */}
        <div className="bg-white border border-amber-300/70 rounded-[14px] p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[13.5px]">
            <div className="flex items-center gap-2 font-semibold text-emerald-700">
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              <span className="tabular-nums">
                Daily Quota: {tokenMeter.todayRequests.toLocaleString()} /{" "}
                {DAILY_FREE_QUOTA_LIMIT.toLocaleString()} requests used today
              </span>
            </div>
            <div className="flex items-center gap-2.5">
              <span className="text-[11.5px] font-semibold px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                Cost: $0.00 (Free Tier)
              </span>
              <span className="text-[12.5px] font-medium text-slate-700 tabular-nums">
                {remainingRequests.toLocaleString()} free requests remaining
              </span>
            </div>
          </div>

          <div className="w-full h-2 rounded-full bg-amber-100 overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-violet-600 via-teal-500 to-emerald-500 transition-all duration-300"
              style={{ width: `${quotaPct}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <span className="text-slate-600">
              1,500 free requests daily on Google AI Studio • Resets midnight
            </span>
            <span className="font-semibold text-violet-700">
              Est. Paid Value: $0.00 (Waived)
            </span>
          </div>
        </div>

        {/* 4 Real-Time Token Metric Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="bg-purple-50/70 border border-purple-200/80 rounded-[14px] p-4">
            <div className="text-[11px] font-bold tracking-wider uppercase text-purple-700">
              TODAY&apos;S TOKENS
            </div>
            <div className="text-[28px] font-bold text-slate-900 mt-1 tabular-nums leading-tight">
              {tokenMeter.todayTotalTokens.toLocaleString()}
            </div>
            <div className="text-[12px] text-purple-700/90 mt-1 tabular-nums">
              {tokenMeter.todayRequests}{" "}
              {tokenMeter.todayRequests === 1 ? "AI call" : "AI calls"} today
            </div>
          </div>

          <div className="bg-cyan-50/70 border border-cyan-200/80 rounded-[14px] p-4">
            <div className="text-[11px] font-bold tracking-wider uppercase text-cyan-800">
              INPUT TOKENS
            </div>
            <div className="text-[28px] font-bold text-slate-900 mt-1 tabular-nums leading-tight">
              {tokenMeter.todayInputTokens.toLocaleString()}
            </div>
            <div className="text-[12px] text-cyan-800/85 mt-1">
              Fallback receipt images
            </div>
          </div>

          <div className="bg-emerald-50/70 border border-emerald-200/80 rounded-[14px] p-4">
            <div className="text-[11px] font-bold tracking-wider uppercase text-emerald-800">
              OUTPUT TOKENS
            </div>
            <div className="text-[28px] font-bold text-slate-900 mt-1 tabular-nums leading-tight">
              {tokenMeter.todayOutputTokens.toLocaleString()}
            </div>
            <div className="text-[12px] text-emerald-800/85 mt-1">
              Structured tax JSON
            </div>
          </div>

          <div className="bg-blue-50/70 border border-blue-200/80 rounded-[14px] p-4">
            <div className="text-[11px] font-bold tracking-wider uppercase text-blue-800">
              MONTHLY TOKENS
            </div>
            <div className="text-[28px] font-bold text-slate-900 mt-1 tabular-nums leading-tight">
              {tokenMeter.monthlyTotalTokens.toLocaleString()}
            </div>
            <div className="text-[12px] text-blue-800/85 mt-1 tabular-nums">
              Avg: {avgTokensPerCall.toLocaleString()} tok/call
            </div>
          </div>
        </div>

        {/* Preferred Gemini AI Engine Model */}
        <div className="bg-[#F6F8FF] border border-indigo-200/80 rounded-[14px] p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12px] font-bold tracking-wider uppercase text-indigo-950">
              <Sparkles className="w-4 h-4 text-violet-600" />
              <span>PREFERRED GEMINI AI ENGINE MODEL</span>
            </div>
            <span className="text-[12.5px] font-semibold font-mono text-violet-700">
              {preferredModel}
            </span>
          </div>

          <select
            value={preferredModel}
            onChange={(e) =>
              onChangePreferredModel(e.target.value as FreeGeminiModel)
            }
            className="w-full bg-white border border-indigo-200 rounded-[10px] px-3.5 py-2.5 text-[14px] font-medium text-slate-900 outline-none focus:ring-2 focus:ring-violet-500/40"
          >
            <option value="gemini-3.1-flash-lite">
              gemini-3.1-flash-lite — Ultra-fast &amp; lowest token cost (Free Tier, failover to gemini-4-hydrogen)
            </option>
            <option value="gemini-4-hydrogen">
              gemini-4-hydrogen — Higher vision accuracy for messy/handwritten receipts (Free Tier, failover to flash-lite)
            </option>
          </select>

          <p className="m-0 text-[12px] text-slate-600">
            Selected free-tier model is saved automatically and only invoked when local PDF/OCR parsing cannot read a receipt cleanly. Failover switches automatically on transient rate limits.
          </p>
        </div>

        {/* Speed & Token Optimization Mode */}
        <div className="bg-[#FFFDF5] border border-amber-300/80 rounded-[14px] p-4 sm:p-5 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[12px] font-bold tracking-wider uppercase text-amber-950">
              <Zap className="w-4 h-4 text-amber-500 fill-current" />
              <span>SPEED &amp; TOKEN OPTIMIZATION MODE</span>
            </div>
            <span className="text-[12.5px] font-semibold text-emerald-700 flex items-center gap-1">
              <Zap className="w-3.5 h-3.5 fill-current" />
              {allowAiFallback ? "Low-Token Active" : "100% Local Active (0 AI)"}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => {
                if (!allowAiFallback) onToggleAiFallback();
              }}
              className={`text-left p-4 rounded-[12px] border transition cursor-pointer ${
                allowAiFallback
                  ? "bg-white border-[#006EFF] ring-2 ring-[#006EFF]/15"
                  : "bg-white/60 border-slate-200 hover:border-slate-300"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[14px] font-semibold text-slate-900">
                  Local-First + Gemini Free Tier Fallback
                </span>
                {allowAiFallback && (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-[#006EFF] text-white">
                    Active
                  </span>
                )}
              </div>
              <p className="m-0 text-[12.5px] text-slate-600 mt-1.5 leading-relaxed">
                Parses digital PDFs &amp; clear photos locally (0 tokens). Only calls{" "}
                <span className="font-mono">{preferredModel}</span> if a receipt is handwritten, blurry, or has multiple receipts in one photo.
              </p>
            </button>

            <button
              type="button"
              onClick={() => {
                if (allowAiFallback) onToggleAiFallback();
              }}
              className={`text-left p-4 rounded-[12px] border transition cursor-pointer ${
                !allowAiFallback
                  ? "bg-white border-emerald-600 ring-2 ring-emerald-600/15"
                  : "bg-white/60 border-slate-200 hover:border-slate-300"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[14px] font-semibold text-slate-900">
                  100% Local-Only Mode (Zero AI)
                </span>
                {!allowAiFallback && (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-emerald-600 text-white">
                    Active
                  </span>
                )}
              </div>
              <p className="m-0 text-[12.5px] text-slate-600 mt-1.5 leading-relaxed">
                Never makes external Gemini API calls. Runs purely on local PDF text extraction &amp; Tesseract OCR — missing fields can be edited manually.
              </p>
            </button>
          </div>
        </div>

        {/* Self-Hosting Environment Guide */}
        <div className="bg-slate-50 border border-slate-200 rounded-[12px] px-4 py-3 flex items-start gap-2.5 text-[12.5px] text-slate-700">
          <ShieldCheck className="w-4 h-4 text-[#006EFF] shrink-0 mt-0.5" />
          <div>
            <strong>Hosting on your own server?</strong> Set{" "}
            <code className="bg-white border border-slate-200 px-1.5 py-0.5 rounded text-[12px] font-mono text-slate-900">
              GEMINI_API_KEY
            </code>{" "}
            in your server&apos;s <code className="font-mono">.env</code> file (or hosting environment variables) — then click{" "}
            <strong>Test 1 Call &amp; Measure</strong> above to verify your free-tier connection.
          </div>
        </div>
      </div>
    </div>
  );
};
