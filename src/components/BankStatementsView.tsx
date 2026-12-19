import React, { useMemo, useRef, useState } from "react";
import type {
  BankStatementDoc,
  BankTransaction,
  ReceiptCategory,
  ReceiptRow,
} from "../types";
import {
  ALL_RECEIPT_CATEGORIES,
  SCHEDULE_C_SECTIONS,
  getScheduleCSectionInfo,
} from "../utils/categorizer";
import {
  buildBankAuditCsv,
  computeBankSummary,
  formatMonthKeyLabel,
  formatUsd,
  triggerCsvDownload,
} from "../utils/bankStatementUtils";

export type BankViewMode = "master" | "monthly" | "categories" | "statements";
export type BankFilterMode =
  | "all"
  | "deductions"
  | "needs_review"
  | "checks"
  | "deposits"
  | "refunds"
  | "excluded"
  | "matched";

interface BankStatementsViewProps {
  statements: BankStatementDoc[];
  transactions: BankTransaction[];
  receiptRows: ReceiptRow[];
  isParsing: boolean;
  parseStatusText: string | null;
  parseWarnings: string[];
  parseError: string | null;
  onDismissNotice: () => void;
  onUploadStatements: (files: FileList | File[]) => Promise<void>;
  onLoadSampleStatement: () => Promise<void>;
  onUpdateTransaction: (
    txId: string,
    patch: Partial<BankTransaction>,
    options?: { learnVendorRule?: boolean }
  ) => void;
  onBulkUpdateTransactions: (
    txIds: string[],
    patch: Partial<BankTransaction>,
    options?: { learnVendorRule?: boolean }
  ) => void;
  onDeleteStatement: (statementId: string) => void;
  onOpenScheduleC: (year: string) => void;
}

const SAMPLE_STATEMENT_FILENAME = "statement_1__13cb1f8e.pdf";

function kindDisplayLabel(kind: BankTransaction["kind"]): string {
  switch (kind) {
    case "deposit":
      return "Deposit";
    case "refund":
      return "Refund";
    case "check":
      return "Check";
    case "fee":
      return "Bank Fee";
    case "transfer":
      return "Transfer";
    case "personal":
      return "Personal";
    default:
      return "Expense";
  }
}

export const BankStatementsView: React.FC<BankStatementsViewProps> = ({
  statements,
  transactions,
  receiptRows,
  isParsing,
  parseStatusText,
  parseWarnings,
  parseError,
  onDismissNotice,
  onUploadStatements,
  onLoadSampleStatement,
  onUpdateTransaction,
  onBulkUpdateTransactions,
  onDeleteStatement,
  onOpenScheduleC,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [selectedYear, setSelectedYear] = useState<string>("all");
  const [viewMode, setViewMode] = useState<BankViewMode>("master");
  const [filterMode, setFilterMode] = useState<BankFilterMode>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [expandedCategoryLines, setExpandedCategoryLines] = useState<Record<number, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkCategory, setBulkCategory] = useState<ReceiptCategory | "">("");
  const [bulkLine, setBulkLine] = useState<string>("");
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState<string>("");
  const [showRawDescId, setShowRawDescId] = useState<string | null>(null);
  const [confirmDeleteStmtId, setConfirmDeleteStmtId] = useState<string | null>(null);

  const availableYears = useMemo(() => {
    const yrs = new Set<string>();
    for (const s of statements) {
      if (s.statementYear && s.statementYear !== "Unknown") yrs.add(s.statementYear);
    }
    for (const t of transactions) {
      if (t.year && t.year !== "Unknown") yrs.add(t.year);
    }
    return Array.from(yrs).sort((a, b) => b.localeCompare(a));
  }, [statements, transactions]);

  const effectiveYear =
    selectedYear !== "all" && availableYears.includes(selectedYear)
      ? selectedYear
      : "all";

  const yearTransactions = useMemo(() => {
    return transactions.filter((t) =>
      effectiveYear === "all" ? true : t.year === effectiveYear
    );
  }, [transactions, effectiveYear]);

  const yearStatements = useMemo(() => {
    return statements.filter((s) =>
      effectiveYear === "all" ? true : s.statementYear === effectiveYear
    );
  }, [statements, effectiveYear]);

  const summary = useMemo(
    () => computeBankSummary(yearTransactions, effectiveYear === "all" ? "All Years" : effectiveYear),
    [yearTransactions, effectiveYear]
  );

  const reconciledCount = useMemo(
    () => yearStatements.filter((s) => s.reconciles).length,
    [yearStatements]
  );

  const receiptById = useMemo(() => {
    return new Map(receiptRows.map((r) => [r.id, r]));
  }, [receiptRows]);

  const filteredTransactions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return yearTransactions
      .filter((tx) => {
        switch (filterMode) {
          case "deductions":
            return tx.includedInScheduleC && tx.direction === "debit";
          case "needs_review":
            return tx.needsReview && !tx.verified;
          case "checks":
            return tx.kind === "check";
          case "deposits":
            return tx.kind === "deposit";
          case "refunds":
            return tx.kind === "refund";
          case "excluded":
            return !tx.includedInScheduleC || tx.kind === "transfer" || tx.kind === "personal";
          case "matched":
            return Boolean(tx.matchedReceiptRowId);
          default:
            return true;
        }
      })
      .filter((tx) => {
        if (!q) return true;
        return (
          tx.merchant.toLowerCase().includes(q) ||
          tx.rawDescription.toLowerCase().includes(q) ||
          (tx.checkNumber && tx.checkNumber.toLowerCase().includes(q)) ||
          (tx.date && tx.date.includes(q)) ||
          (tx.note && tx.note.toLowerCase().includes(q)) ||
          tx.category.toLowerCase().includes(q) ||
          getScheduleCSectionInfo(tx.scheduleCLine).name.toLowerCase().includes(q) ||
          tx.statementFileName.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const da = a.date || "9999-99-99";
        const db = b.date || "9999-99-99";
        if (da !== db) return da.localeCompare(db);
        return a.pageNumber - b.pageNumber;
      });
  }, [yearTransactions, filterMode, searchQuery]);

  const monthlyGroups = useMemo(() => {
    const map = new Map<string, BankTransaction[]>();
    for (const tx of filteredTransactions) {
      const key = tx.monthKey || "Unknown";
      const list = map.get(key) || [];
      list.push(tx);
      map.set(key, list);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([monthKey, items]) => ({
        monthKey,
        label: formatMonthKeyLabel(monthKey),
        items,
        summary: computeBankSummary(items, monthKey),
      }));
  }, [filteredTransactions]);

  const filterCounts = useMemo(() => {
    return {
      all: yearTransactions.length,
      deductions: yearTransactions.filter((t) => t.includedInScheduleC && t.direction === "debit").length,
      needs_review: yearTransactions.filter((t) => t.needsReview && !t.verified).length,
      checks: yearTransactions.filter((t) => t.kind === "check").length,
      deposits: yearTransactions.filter((t) => t.kind === "deposit").length,
      refunds: yearTransactions.filter((t) => t.kind === "refund").length,
      excluded: yearTransactions.filter((t) => !t.includedInScheduleC || t.kind === "transfer" || t.kind === "personal").length,
      matched: yearTransactions.filter((t) => Boolean(t.matchedReceiptRowId)).length,
    };
  }, [yearTransactions]);

  const primaryBusinessName =
    yearStatements[0]?.businessName || statements[0]?.businessName || "";

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    if (
      filteredTransactions.length > 0 &&
      filteredTransactions.every((t) => selectedIds.has(t.id))
    ) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredTransactions.map((t) => t.id)));
    }
  };

  const handleApplyBulkUpdate = () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    const patch: Partial<BankTransaction> = {};
    if (bulkCategory) patch.category = bulkCategory;
    if (bulkLine) patch.scheduleCLine = Number(bulkLine);
    if (Object.keys(patch).length === 0) return;
    onBulkUpdateTransactions(ids, patch, { learnVendorRule: false });
    setSelectedIds(new Set());
  };

  const handleExportAuditCsv = (monthKeyOverride?: string) => {
    const rows = monthKeyOverride
      ? yearTransactions.filter((t) => t.monthKey === monthKeyOverride)
      : yearTransactions;
    const label = monthKeyOverride || (effectiveYear === "all" ? "all-years" : effectiveYear);
    const csv = buildBankAuditCsv({
      transactions: rows,
      statements: yearStatements.length > 0 ? yearStatements : statements,
      yearLabel: label,
    });
    triggerCsvDownload(csv, `snaptax-audit-log-${label}.csv`);
  };

  const handleDropFiles = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const pdfs = Array.from(e.dataTransfer.files || []).filter(
      (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
    );
    if (pdfs.length > 0) {
      void onUploadStatements(pdfs);
    }
  };

  const renderTransactionRows = (items: BankTransaction[]) => {
    if (items.length === 0) {
      return (
        <tr>
          <td colSpan={9} className="px-4 py-10 text-center text-[13.5px] text-slate-500">
            No bank transactions match the current filter.
          </td>
        </tr>
      );
    }

    return items.map((tx) => {
      const isSelected = selectedIds.has(tx.id);
      const matchedReceipt = tx.matchedReceiptRowId
        ? receiptById.get(tx.matchedReceiptRowId)
        : undefined;
      const showRaw = showRawDescId === tx.id;
      const isEditingNote = editingNoteId === tx.id;

      return (
        <tr
          key={tx.id}
          className={`border-b border-slate-100 hover:bg-[#F2F7FF]/60 transition text-[12.5px] ${
            !tx.includedInScheduleC ? "bg-slate-50/70 text-slate-500" : "bg-white text-slate-800"
          }`}
        >
          <td className="px-3 py-2.5 align-top w-9">
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => toggleSelected(tx.id)}
              className="rounded border-slate-300 text-[#006EFF] cursor-pointer mt-0.5"
              aria-label={`Select transaction ${tx.merchant}`}
            />
          </td>

          <td className="px-2.5 py-2.5 align-top whitespace-nowrap font-mono text-[12px] text-slate-700">
            <div>{tx.date || "—"}</div>
            {tx.checkNumber && (
              <div className="text-[11px] text-slate-500">#{tx.checkNumber}</div>
            )}
          </td>

          <td className="px-2.5 py-2.5 align-top min-w-[240px] max-w-[340px]">
            <div className="flex items-start justify-between gap-2">
              <div className="font-medium text-slate-900 leading-snug">
                {tx.merchant}
              </div>
              <span className="text-[11px] text-slate-400 shrink-0 whitespace-nowrap">
                {kindDisplayLabel(tx.kind)}
              </span>
            </div>

            <button
              type="button"
              onClick={() => setShowRawDescId(showRaw ? null : tx.id)}
              className="text-left text-[11px] text-slate-500 hover:text-[#006EFF] mt-0.5 block w-full cursor-pointer"
              title="Toggle full raw bank description for audit reference"
            >
              {showRaw
                ? tx.rawDescription
                : tx.rawDescription.length > 68
                  ? `${tx.rawDescription.slice(0, 68)}…`
                  : tx.rawDescription}
            </button>

            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
              <span className="truncate max-w-[180px]" title={tx.statementFileName}>
                {tx.statementFileName} · p.{tx.pageNumber}
              </span>
              {matchedReceipt && (
                <span className="text-emerald-700 font-medium">
                  · Receipt #{matchedReceipt.row}
                </span>
              )}
              {tx.needsReview && !tx.verified && tx.reviewReason && (
                <span className="text-amber-700">· {tx.reviewReason}</span>
              )}
            </div>

            {/* Inline audit note / checkbook memo */}
            {isEditingNote ? (
              <div className="mt-1.5 flex items-center gap-1.5">
                <input
                  type="text"
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      onUpdateTransaction(tx.id, { note: noteDraft.trim() });
                      setEditingNoteId(null);
                    } else if (e.key === "Escape") {
                      setEditingNoteId(null);
                    }
                  }}
                  placeholder="Check payee / audit memo..."
                  autoFocus
                  className="flex-1 bg-white border border-[#006EFF]/40 rounded px-2 py-0.5 text-[11.5px] text-slate-800 outline-none"
                />
                <button
                  type="button"
                  onClick={() => {
                    onUpdateTransaction(tx.id, { note: noteDraft.trim() });
                    setEditingNoteId(null);
                  }}
                  className="text-[11px] font-medium text-[#006EFF] cursor-pointer px-1"
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => setEditingNoteId(null)}
                  className="text-[11px] text-slate-400 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setNoteDraft(tx.note || "");
                  setEditingNoteId(tx.id);
                }}
                className={`mt-1 text-[11px] cursor-pointer block ${
                  tx.note ? "text-[#006EFF] font-medium" : "text-slate-400 hover:text-[#006EFF]"
                }`}
              >
                {tx.note ? `Memo: ${tx.note}` : "+ Add audit note / check payee"}
              </button>
            )}
          </td>

          <td className="px-2 py-2.5 align-top">
            {tx.kind === "deposit" || tx.kind === "refund" ? (
              <span className="text-[12px] text-slate-500">
                {tx.kind === "deposit" ? "Part I · Income" : "Part I · Returns"}
              </span>
            ) : (
              <select
                value={tx.category}
                onChange={(e) =>
                  onUpdateTransaction(
                    tx.id,
                    { category: e.target.value as ReceiptCategory },
                    { learnVendorRule: tx.kind === "expense" }
                  )
                }
                className="bg-white border border-slate-200 rounded px-1.5 py-1 text-[12px] text-slate-700 outline-none focus:border-[#006EFF] w-[124px]"
              >
                {ALL_RECEIPT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            )}
          </td>

          <td className="px-2 py-2.5 align-top">
            {tx.kind === "deposit" ? (
              <span className="text-[12px] font-medium text-emerald-700 whitespace-nowrap">
                Line 1 · Gross Receipts
              </span>
            ) : tx.kind === "refund" ? (
              <span className="text-[12px] font-medium text-sky-700 whitespace-nowrap">
                Line 2 · Returns
              </span>
            ) : (
              <select
                value={tx.scheduleCLine}
                onChange={(e) => {
                  const newLine = Number(e.target.value);
                  const sec = getScheduleCSectionInfo(newLine);
                  onUpdateTransaction(
                    tx.id,
                    {
                      scheduleCLine: newLine,
                      category: sec.defaultCategory,
                    },
                    { learnVendorRule: tx.kind === "expense" }
                  );
                }}
                className="bg-white border border-slate-200 rounded px-1.5 py-1 text-[12px] text-slate-700 outline-none focus:border-[#006EFF] max-w-[180px]"
              >
                {SCHEDULE_C_SECTIONS.map((sec) => (
                  <option key={sec.line} value={sec.line}>
                    {sec.line}. {sec.name}
                  </option>
                ))}
              </select>
            )}
          </td>

          <td
            className={`px-2.5 py-2.5 align-top text-right whitespace-nowrap font-mono tabular-nums font-medium ${
              tx.direction === "credit"
                ? "text-emerald-700"
                : !tx.includedInScheduleC
                  ? "line-through text-slate-400"
                  : "text-slate-900"
            }`}
          >
            {tx.direction === "credit" ? "+" : "-"}
            {formatUsd(tx.amount)}
          </td>

          <td className="px-2 py-2.5 align-top text-center whitespace-nowrap">
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(tx.id, {
                  includedInScheduleC: !tx.includedInScheduleC,
                })
              }
              className={`text-[11.5px] font-medium px-2 py-0.5 rounded border cursor-pointer transition ${
                tx.includedInScheduleC
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                  : "border-slate-200 bg-white text-slate-500 hover:border-slate-300"
              }`}
              title={
                tx.includedInScheduleC
                  ? "Included in Schedule C totals — click to exclude"
                  : "Excluded from Schedule C totals — click to include"
              }
            >
              {tx.includedInScheduleC ? "Included" : "Excluded"}
            </button>
          </td>

          <td className="px-2 py-2.5 align-top text-center whitespace-nowrap">
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(tx.id, {
                  verified: !tx.verified,
                  needsReview: !tx.verified ? false : tx.needsReview,
                })
              }
              className={`text-[11.5px] font-medium px-2 py-0.5 rounded border cursor-pointer transition ${
                tx.verified
                  ? "border-[#006EFF]/30 bg-[#E5F0FF] text-[#006EFF]"
                  : "border-slate-200 bg-white text-slate-600 hover:border-[#006EFF]/40 hover:text-[#006EFF]"
              }`}
            >
              {tx.verified ? "Verified" : "Verify"}
            </button>
          </td>

          <td className="px-2.5 py-2.5 align-top text-right whitespace-nowrap font-mono tabular-nums text-[11.5px] text-slate-400">
            {tx.runningBalance !== null ? formatUsd(tx.runningBalance) : "—"}
          </td>
        </tr>
      );
    });
  };

  return (
    <div
      className="space-y-5"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsDragging(false);
        }
      }}
      onDrop={handleDropFiles}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="application/pdf,.pdf"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            const picked = Array.from(e.target.files);
            e.target.value = "";
            void onUploadStatements(picked);
          }
        }}
      />

      {/* Header bar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h2 className="text-[22px] font-semibold tracking-tight text-slate-900 m-0">
            Bank Statements &amp; Audit Log
          </h2>
          <p className="text-[13.5px] text-slate-500 m-0 mt-0.5">
            {primaryBusinessName ? `${primaryBusinessName} · ` : ""}
            Upload business bank statement PDFs to extract every line item, sort deductions into Schedule C, and maintain a year-by-year audit log.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {availableYears.length > 0 && (
            <select
              value={effectiveYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              className="bg-white border border-slate-200 text-slate-800 rounded-[8px] px-3 py-1.5 text-[13px] font-medium outline-none focus:border-[#006EFF]"
            >
              <option value="all">All Years ({availableYears.length})</option>
              {availableYears.map((yr) => (
                <option key={yr} value={yr}>
                  Tax Year {yr}
                </option>
              ))}
            </select>
          )}

          {yearTransactions.length > 0 && (
            <button
              type="button"
              onClick={() => handleExportAuditCsv()}
              className="whitespace-nowrap shrink-0 bg-white border border-slate-200 hover:border-[#006EFF]/40 text-slate-700 hover:text-[#006EFF] rounded-[8px] px-3 py-1.5 text-[13px] font-medium cursor-pointer transition"
            >
              Export Audit CSV
            </button>
          )}

          <button
            type="button"
            onClick={() => onOpenScheduleC(effectiveYear)}
            className="whitespace-nowrap shrink-0 bg-white border border-[#006EFF]/30 hover:bg-[#E5F0FF]/50 text-[#006EFF] rounded-[8px] px-3 py-1.5 text-[13px] font-medium cursor-pointer transition"
          >
            Open Schedule C
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={isParsing}
            className="whitespace-nowrap shrink-0 bg-[#006EFF] hover:bg-[#0057CC] disabled:opacity-60 text-white rounded-[8px] px-3.5 py-1.5 text-[13px] font-medium cursor-pointer transition"
          >
            {isParsing ? "Reading PDF…" : "+ Upload Statement PDF"}
          </button>
        </div>
      </div>

      {/* Notices / errors */}
      {(parseStatusText || parseError || parseWarnings.length > 0) && (
        <div
          className={`rounded-[10px] border px-4 py-3 text-[13px] flex items-start justify-between gap-3 ${
            parseError
              ? "bg-red-50 border-red-200 text-red-800"
              : parseWarnings.length > 0
                ? "bg-amber-50 border-amber-200 text-amber-900"
                : "bg-[#F2F7FF] border-[#006EFF]/20 text-[#006EFF]"
          }`}
        >
          <div className="space-y-1">
            {parseStatusText && <div className="font-medium">{parseStatusText}</div>}
            {parseError && <div>{parseError}</div>}
            {parseWarnings.map((w, idx) => (
              <div key={idx} className="text-[12.5px]">
                {w}
              </div>
            ))}
          </div>
          {!isParsing && (
            <button
              type="button"
              onClick={onDismissNotice}
              className="text-[12px] opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          )}
        </div>
      )}

      {/* Empty state / Dropzone */}
      {statements.length === 0 ? (
        <div
          className={`rounded-[14px] border-2 border-dashed p-10 text-center transition ${
            isDragging
              ? "border-[#006EFF] bg-[#E5F0FF]/50"
              : "border-slate-300 bg-white"
          }`}
        >
          <h3 className="text-[18px] font-semibold text-slate-900 m-0">
            Drop business bank statement PDFs here
          </h3>
          <p className="text-[13.5px] text-slate-500 max-w-xl mx-auto mt-2 mb-5">
            Upload monthly checking or credit card statements (digital PDFs parse locally with exact balance reconciliation; scanned PDFs fall back to AI reading). Every line item is sorted by tax year, month, and Schedule C deduction line — even without receipts.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isParsing}
              className="bg-[#006EFF] hover:bg-[#0057CC] disabled:opacity-60 text-white rounded-[8px] px-5 py-2.5 text-[14px] font-medium cursor-pointer transition"
            >
              {isParsing ? "Reading Statement…" : "Upload Statement PDFs"}
            </button>
            <button
              type="button"
              onClick={() => void onLoadSampleStatement()}
              disabled={isParsing}
              className="bg-[#F2F7FF] hover:bg-[#E5F0FF] text-[#006EFF] border border-[#006EFF]/25 rounded-[8px] px-4 py-2.5 text-[13.5px] font-medium cursor-pointer transition"
              title={`Load ${SAMPLE_STATEMENT_FILENAME}`}
            >
              Load Jan 2021 BBVA Statement
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Compact drag strip */}
          {isDragging && (
            <div className="rounded-[10px] border-2 border-dashed border-[#006EFF] bg-[#E5F0FF]/60 py-4 text-center text-[13.5px] font-medium text-[#006EFF]">
              Release PDF files to import into Bank Statements
            </div>
          )}

          {/* Summary KPI Row */}
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                Deposits (Line 1)
              </div>
              <div className="text-[18px] font-semibold tabular-nums text-emerald-700 mt-1">
                {formatUsd(summary.depositsTotal)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {summary.depositsCount} {summary.depositsCount === 1 ? "credit" : "credits"}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                Refunds (Line 2)
              </div>
              <div className="text-[18px] font-semibold tabular-nums text-sky-700 mt-1">
                {formatUsd(summary.refundsTotal)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {summary.refundsCount} {summary.refundsCount === 1 ? "refund" : "refunds"}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                Deductible Expenses
              </div>
              <div className="text-[18px] font-semibold tabular-nums text-slate-900 mt-1">
                {formatUsd(summary.deductibleExpensesTotal)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {summary.deductibleExpensesCount} included items
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                Net Cash Flow
              </div>
              <div
                className={`text-[18px] font-semibold tabular-nums mt-1 ${
                  summary.netCashFlow >= 0 ? "text-[#006EFF]" : "text-red-700"
                }`}
              >
                {formatUsd(summary.netCashFlow)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {effectiveYear === "all" ? "All imported years" : `Tax year ${effectiveYear}`}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                Needs Review
              </div>
              <div className="text-[18px] font-semibold tabular-nums text-amber-700 mt-1">
                {summary.needsReviewCount}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {summary.checksCount} checks · {summary.excludedCount} excluded
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                Statements Reconciled
              </div>
              <div className="text-[18px] font-semibold tabular-nums text-slate-900 mt-1">
                {reconciledCount} / {yearStatements.length}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {summary.matchedReceiptsCount} receipt matches
              </div>
            </div>
          </div>

          {/* Sub-view tabs & search */}
          <div className="bg-white border border-slate-200 rounded-[12px] overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-col xl:flex-row xl:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "master", label: "Master Year Log" },
                    { id: "monthly", label: "Monthly Log" },
                    { id: "categories", label: "By Deduction Category" },
                    { id: "statements", label: `Statements (${yearStatements.length})` },
                  ] as Array<{ id: BankViewMode; label: string }>
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setViewMode(tab.id)}
                    className={`whitespace-nowrap shrink-0 px-3 py-1.5 rounded-[7px] text-[13px] font-medium cursor-pointer transition ${
                      viewMode === tab.id
                        ? "bg-[#006EFF] text-white"
                        : "text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {viewMode !== "statements" && (
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search merchant, check #, raw text, memo…"
                  className="bg-slate-50 border border-slate-200 rounded-[8px] px-3 py-1.5 text-[13px] text-slate-800 outline-none focus:bg-white focus:border-[#006EFF] w-full xl:w-72"
                />
              )}
            </div>

            {/* Filter strip for Master & Monthly */}
            {(viewMode === "master" || viewMode === "monthly") && (
              <div className="px-4 py-2.5 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: "all", label: `All (${filterCounts.all})` },
                      { id: "deductions", label: `Deductions (${filterCounts.deductions})` },
                      { id: "needs_review", label: `Needs Review (${filterCounts.needs_review})` },
                      { id: "checks", label: `Checks (${filterCounts.checks})` },
                      { id: "deposits", label: `Deposits (${filterCounts.deposits})` },
                      { id: "refunds", label: `Refunds (${filterCounts.refunds})` },
                      { id: "excluded", label: `Transfers / Personal (${filterCounts.excluded})` },
                      { id: "matched", label: `Matched Receipt (${filterCounts.matched})` },
                    ] as Array<{ id: BankFilterMode; label: string }>
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setFilterMode(f.id)}
                      className={`whitespace-nowrap shrink-0 px-2.5 py-1 rounded-[6px] text-[12px] font-medium border cursor-pointer transition ${
                        filterMode === f.id
                          ? "bg-[#E5F0FF] border-[#006EFF]/40 text-[#006EFF]"
                          : "bg-white border-slate-200 text-slate-600 hover:border-slate-300"
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Bulk actions bar */}
            {selectedIds.size > 0 && (viewMode === "master" || viewMode === "monthly") && (
              <div className="px-4 py-2.5 bg-[#E5F0FF]/70 border-b border-[#006EFF]/20 flex flex-wrap items-center gap-2 text-[12.5px]">
                <span className="font-semibold text-[#006EFF] mr-1">
                  {selectedIds.size} selected
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onBulkUpdateTransactions(Array.from(selectedIds), {
                      verified: true,
                      needsReview: false,
                    });
                    setSelectedIds(new Set());
                  }}
                  className="bg-white border border-[#006EFF]/30 text-[#006EFF] rounded px-2.5 py-1 font-medium cursor-pointer hover:bg-[#F2F7FF]"
                >
                  Verify
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onBulkUpdateTransactions(Array.from(selectedIds), {
                      includedInScheduleC: true,
                    });
                    setSelectedIds(new Set());
                  }}
                  className="bg-white border border-emerald-300 text-emerald-700 rounded px-2.5 py-1 font-medium cursor-pointer hover:bg-emerald-50"
                >
                  Include in Schedule C
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onBulkUpdateTransactions(Array.from(selectedIds), {
                      includedInScheduleC: false,
                    });
                    setSelectedIds(new Set());
                  }}
                  className="bg-white border border-slate-300 text-slate-600 rounded px-2.5 py-1 font-medium cursor-pointer hover:bg-slate-50"
                >
                  Exclude
                </button>
                <select
                  value={bulkCategory}
                  onChange={(e) => setBulkCategory(e.target.value as ReceiptCategory | "")}
                  className="bg-white border border-slate-300 rounded px-2 py-1 text-[12px] outline-none"
                >
                  <option value="">Set Category…</option>
                  {ALL_RECEIPT_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <select
                  value={bulkLine}
                  onChange={(e) => setBulkLine(e.target.value)}
                  className="bg-white border border-slate-300 rounded px-2 py-1 text-[12px] outline-none"
                >
                  <option value="">Set Schedule C Line…</option>
                  {SCHEDULE_C_SECTIONS.map((s) => (
                    <option key={s.line} value={String(s.line)}>
                      {s.line}. {s.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={handleApplyBulkUpdate}
                  disabled={!bulkCategory && !bulkLine}
                  className="bg-[#006EFF] disabled:opacity-50 text-white rounded px-2.5 py-1 font-medium cursor-pointer"
                >
                  Apply
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="text-slate-600 hover:text-slate-900 ml-auto cursor-pointer"
                >
                  Clear selection
                </button>
              </div>
            )}

            {/* VIEW 1: Master Year Log */}
            {viewMode === "master" && (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/90 text-[11.5px] font-semibold uppercase tracking-wider text-slate-500">
                      <th className="px-3 py-2.5 w-9">
                        <input
                          type="checkbox"
                          checked={
                            filteredTransactions.length > 0 &&
                            filteredTransactions.every((t) => selectedIds.has(t.id))
                          }
                          onChange={toggleSelectAllFiltered}
                          className="rounded border-slate-300 text-[#006EFF] cursor-pointer"
                          aria-label="Select all matching transactions"
                        />
                      </th>
                      <th className="px-2.5 py-2.5 whitespace-nowrap">Date / Check</th>
                      <th className="px-2.5 py-2.5">Vendor, Raw Bank Text &amp; Source</th>
                      <th className="px-2 py-2.5">Category</th>
                      <th className="px-2 py-2.5">Schedule C Line</th>
                      <th className="px-2.5 py-2.5 text-right whitespace-nowrap">Amount</th>
                      <th className="px-2 py-2.5 text-center whitespace-nowrap">Schedule C</th>
                      <th className="px-2 py-2.5 text-center whitespace-nowrap">Audit</th>
                      <th className="px-2.5 py-2.5 text-right whitespace-nowrap">Balance</th>
                    </tr>
                  </thead>
                  <tbody>{renderTransactionRows(filteredTransactions)}</tbody>
                </table>
              </div>
            )}

            {/* VIEW 2: Monthly Log */}
            {viewMode === "monthly" && (
              <div className="divide-y divide-slate-200">
                {monthlyGroups.length === 0 ? (
                  <div className="px-4 py-10 text-center text-[13.5px] text-slate-500">
                    No monthly transactions match the current filter.
                  </div>
                ) : (
                  monthlyGroups.map((group) => {
                    const isOpen = expandedMonths[group.monthKey] ?? true;
                    return (
                      <div key={group.monthKey}>
                        <div className="px-4 py-3 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedMonths((prev) => ({
                                ...prev,
                                [group.monthKey]: !isOpen,
                              }))
                            }
                            className="flex items-center gap-2.5 text-left cursor-pointer"
                          >
                            <span className="text-[12px] text-slate-400 w-4 inline-block">
                              {isOpen ? "▾" : "▸"}
                            </span>
                            <span className="text-[14.5px] font-semibold text-slate-900">
                              {group.label}
                            </span>
                            <span className="text-[12px] text-slate-500">
                              {group.items.length} items
                            </span>
                          </button>

                          <div className="flex flex-wrap items-center gap-4 text-[12.5px] tabular-nums">
                            <span className="text-emerald-700 font-medium">
                              Deposits: {formatUsd(group.summary.depositsTotal)}
                            </span>
                            {group.summary.refundsTotal > 0 && (
                              <span className="text-sky-700 font-medium">
                                Refunds: {formatUsd(group.summary.refundsTotal)}
                              </span>
                            )}
                            <span className="text-slate-800 font-medium">
                              Deductions: {formatUsd(group.summary.deductibleExpensesTotal)}
                            </span>
                            <span
                              className={`font-semibold ${
                                group.summary.netCashFlow >= 0
                                  ? "text-[#006EFF]"
                                  : "text-red-700"
                              }`}
                            >
                              Net: {formatUsd(group.summary.netCashFlow)}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleExportAuditCsv(group.monthKey)}
                              className="text-[12px] text-[#006EFF] hover:underline cursor-pointer"
                            >
                              CSV
                            </button>
                          </div>
                        </div>

                        {isOpen && (
                          <div className="overflow-x-auto border-t border-slate-200">
                            <table className="w-full border-collapse text-left">
                              <tbody>{renderTransactionRows(group.items)}</tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* VIEW 3: By Deduction Category (Schedule C Lines) */}
            {viewMode === "categories" && (
              <div className="divide-y divide-slate-200">
                {summary.scheduleCLineTotals.length === 0 ? (
                  <div className="px-4 py-10 text-center text-[13.5px] text-slate-500">
                    No deductible expenses included yet for this year.
                  </div>
                ) : (
                  summary.scheduleCLineTotals
                    .slice()
                    .sort((a, b) => b.total - a.total)
                    .map((entry) => {
                      const pct =
                        summary.deductibleExpensesTotal > 0
                          ? (entry.total / summary.deductibleExpensesTotal) * 100
                          : 0;
                      const isExpanded = Boolean(expandedCategoryLines[entry.line]);
                      return (
                        <div key={entry.line}>
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedCategoryLines((prev) => ({
                                ...prev,
                                [entry.line]: !isExpanded,
                              }))
                            }
                            className="w-full px-5 py-3.5 hover:bg-[#F2F7FF]/60 transition flex flex-col gap-2 text-left cursor-pointer"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="text-[12px] text-slate-400 w-4 inline-block">
                                  {isExpanded ? "▾" : "▸"}
                                </span>
                                <span className="font-mono text-[12px] text-slate-500">
                                  Line {entry.line}
                                </span>
                                <span className="font-semibold text-[14px] text-slate-900 truncate">
                                  {entry.label}
                                </span>
                                <span className="text-[12px] text-slate-400">
                                  · {entry.count} {entry.count === 1 ? "item" : "items"}
                                </span>
                              </div>
                              <div className="text-right shrink-0 tabular-nums">
                                <span className="font-semibold text-[14.5px] text-slate-900">
                                  {formatUsd(entry.total)}
                                </span>
                                <span className="text-[12px] text-slate-400 ml-2">
                                  {pct.toFixed(1)}%
                                </span>
                              </div>
                            </div>
                            <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden ml-6 max-w-[calc(100%-1.5rem)]">
                              <div
                                className="h-full bg-[#006EFF] rounded-full"
                                style={{ width: `${Math.min(100, Math.max(1, pct))}%` }}
                              />
                            </div>
                          </button>

                          {isExpanded && (
                            <div className="overflow-x-auto border-t border-slate-100 bg-slate-50/40">
                              <table className="w-full border-collapse text-left">
                                <tbody>{renderTransactionRows(entry.transactions)}</tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      );
                    })
                )}
              </div>
            )}

            {/* VIEW 4: Uploaded Statements & Reconciliation */}
            {viewMode === "statements" && (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-[11.5px] font-semibold uppercase tracking-wider text-slate-500">
                      <th className="px-4 py-2.5">Statement / File</th>
                      <th className="px-3 py-2.5 whitespace-nowrap">Period</th>
                      <th className="px-3 py-2.5 text-right whitespace-nowrap">Beg. Bal</th>
                      <th className="px-3 py-2.5 text-right whitespace-nowrap">Deposits</th>
                      <th className="px-3 py-2.5 text-right whitespace-nowrap">Withdrawals</th>
                      <th className="px-3 py-2.5 text-right whitespace-nowrap">End. Bal</th>
                      <th className="px-3 py-2.5 text-center whitespace-nowrap">Reconciled</th>
                      <th className="px-4 py-2.5 text-right whitespace-nowrap">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {yearStatements.map((stmt) => (
                      <tr key={stmt.id} className="hover:bg-[#F2F7FF]/50">
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900">
                            {stmt.bankName} · {stmt.accountName}
                            {stmt.accountNumberLast4 ? ` (••${stmt.accountNumberLast4})` : ""}
                          </div>
                          <div className="text-[11.5px] text-slate-500 mt-0.5">
                            {stmt.businessName} · {stmt.fileName} · {stmt.txCount} transactions · {stmt.pageCount} pages
                            {stmt.parseMethod === "ai_fallback" ? " · AI fallback" : " · Local PDF"}
                          </div>
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap font-mono text-[12px] text-slate-700">
                          {stmt.statementStart && stmt.statementEnd
                            ? `${stmt.statementStart} → ${stmt.statementEnd}`
                            : stmt.statementMonth}
                        </td>
                        <td className="px-3 py-3 text-right whitespace-nowrap font-mono tabular-nums text-slate-700">
                          {stmt.beginningBalance !== null
                            ? formatUsd(stmt.beginningBalance)
                            : "—"}
                        </td>
                        <td className="px-3 py-3 text-right whitespace-nowrap font-mono tabular-nums text-emerald-700">
                          +{formatUsd(stmt.extractedDepositsTotal)}
                          <div className="text-[10.5px] text-slate-400">
                            {stmt.extractedDepositsCount}
                            {stmt.summaryDepositsCount !== null
                              ? ` / ${stmt.summaryDepositsCount}`
                              : ""}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right whitespace-nowrap font-mono tabular-nums text-slate-800">
                          -{formatUsd(stmt.extractedWithdrawalsTotal)}
                          <div className="text-[10.5px] text-slate-400">
                            {stmt.extractedWithdrawalsCount}
                            {stmt.summaryWithdrawalsCount !== null
                              ? ` / ${stmt.summaryWithdrawalsCount}`
                              : ""}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right whitespace-nowrap font-mono tabular-nums text-slate-700">
                          {stmt.endingBalance !== null
                            ? formatUsd(stmt.endingBalance)
                            : "—"}
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          {stmt.reconciles ? (
                            <span className="text-[12px] font-medium text-emerald-700">
                              Exact Match
                            </span>
                          ) : (
                            <span className="text-[12px] font-medium text-amber-700">
                              Diff {formatUsd(stmt.reconcileDelta)}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          {confirmDeleteStmtId === stmt.id ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  onDeleteStatement(stmt.id);
                                  setConfirmDeleteStmtId(null);
                                }}
                                className="text-[12px] font-medium text-red-700 bg-red-50 border border-red-200 rounded px-2 py-0.5 cursor-pointer"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteStmtId(null)}
                                className="text-[12px] text-slate-500 cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteStmtId(stmt.id)}
                              className="text-[12px] text-red-600 hover:underline cursor-pointer"
                            >
                              Delete
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
