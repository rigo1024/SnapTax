import React, { useEffect, useMemo, useState } from "react";
import type { ComputedRow, ReconciliationResult } from "../types";
import {
  SCHEDULE_C_SECTIONS,
  resolveScheduleCLine,
} from "../utils/categorizer";
import { formatCurrencyAmount, formatDisplayDate } from "../utils/engine";

interface ScheduleCFormModalProps {
  computedRows: ComputedRow[];
  reconciliation: ReconciliationResult;
  initialYear?: string;
  isOpen: boolean;
  onClose: () => void;
  onSelectScheduleCLine?: (line: number) => void;
}

// Pre-populated 1099 income from caseworker email (Gee Indig / mango.tax)
const DEFAULT_1099_INCOME: Record<string, number> = {
  "2020": 96502,
  "2021": 90526,
  "2022": 55511,
  "2023": 295432,
  "2024": 623626,
  "2025": 631761,
  "2026": 0,
};

const ALL_YEARS_DEFAULT_INCOME = Object.values(DEFAULT_1099_INCOME).reduce(
  (sum, v) => sum + v,
  0
);

export const ScheduleCFormModal: React.FC<ScheduleCFormModalProps> = ({
  computedRows,
  reconciliation,
  initialYear = "all",
  isOpen,
  onClose,
  onSelectScheduleCLine,
}) => {
  const [selectedYear, setSelectedYear] = useState<string>(initialYear || "all");
  const [expandedLine, setExpandedLine] = useState<number | null>(null);
  useEffect(() => {
    if (isOpen && initialYear) {
      setSelectedYear(initialYear);
      setExpandedLine(null);
    }
  }, [isOpen, initialYear]);
  const [customIncomeMap, setCustomIncomeMap] = useState<Record<string, number>>({
    ...DEFAULT_1099_INCOME,
    all: ALL_YEARS_DEFAULT_INCOME,
  });
  const [businessName, setBusinessName] = useState<string>("Gilberto's Consulting Services");
  const [einOrSsn, setEinOrSsn] = useState<string>("***-**-1234");
  const [businessType, setBusinessType] = useState<string>("Professional Services");

  // Extract available years
  const availableYears = useMemo(() => {
    return ["all", "2026", "2025", "2024", "2023", "2022", "2021", "2020"];
  }, []);

  // Filter rows by selected year (or show all non-excluded receipts)
  const yearRows = useMemo(() => {
    return computedRows.filter((r) => {
      if (r.excluded) return false;
      if (selectedYear === "all") return true;
      if (!r.date) return selectedYear === "2025" || selectedYear === "2026";
      return r.date.startsWith(selectedYear);
    });
  }, [computedRows, selectedYear]);

  // Aggregate expenses & matched receipts into Schedule C line numbers (6 through 33)
  const { lineTotals, lineReceipts } = useMemo(() => {
    const totals: Record<number, number> = {};
    const receiptsByLine: Record<number, ComputedRow[]> = {};
    SCHEDULE_C_SECTIONS.forEach((item) => {
      totals[item.line] = 0;
      receiptsByLine[item.line] = [];
    });

    yearRows.forEach((r) => {
      const amt =
        r.converted_main_total !== null
          ? r.converted_main_total
          : r.code_calculated_total;
      const line = resolveScheduleCLine(r.schedule_c_line, r.merchant, r.category);
      totals[line] = (totals[line] || 0) + amt;
      if (!receiptsByLine[line]) receiptsByLine[line] = [];
      receiptsByLine[line].push(r);
    });

    return { lineTotals: totals, lineReceipts: receiptsByLine };
  }, [yearRows]);

  const totalExpenses = useMemo(() => {
    return Object.values(lineTotals).reduce((a, b) => a + b, 0);
  }, [lineTotals]);

  const grossIncome = customIncomeMap[selectedYear] ?? 0;
  const netProfit = grossIncome - totalExpenses;

  const handleIncomeChange = (val: string) => {
    const num = parseFloat(val) || 0;
    setCustomIncomeMap((prev) => ({
      ...prev,
      [selectedYear]: num,
    }));
  };

  const handlePrint = () => {
    window.print();
  };

  if (!isOpen) return null;

  const selectedYearLabel =
    selectedYear === "all" ? "All Years 2020–2026" : selectedYear;

  const renderSectionRow = (item: { line: number; name: string }) => {
    const amt = lineTotals[item.line] || 0;
    const matched = lineReceipts[item.line] || [];
    const isExpanded = expandedLine === item.line;
    return (
      <div key={item.line} className="bg-white">
        <div
          onClick={() => {
            if (matched.length > 0) {
              setExpandedLine(isExpanded ? null : item.line);
            }
          }}
          className={`flex items-center justify-between px-4 py-2 ${
            matched.length > 0
              ? "cursor-pointer hover:bg-[#F2F7FF]/70 transition"
              : ""
          }`}
        >
          <span className="text-[12.5px] flex items-center gap-2 min-w-0">
            <span className="truncate">
              <strong className="font-mono">{item.line}.</strong> {item.name}
            </span>
            {matched.length > 0 && (
              <span className="text-[11px] font-mono bg-[#E5F0FF] text-[#006EFF] px-1.5 py-0.5 rounded shrink-0">
                {matched.length}
              </span>
            )}
          </span>
          <span
            className={`tabular-nums font-medium text-[13px] shrink-0 ${
              amt > 0 ? "text-[#006EFF]" : "text-[#006EFF]/60"
            }`}
          >
            {amt > 0
              ? formatCurrencyAmount(amt, reconciliation.mainCurrency)
              : "$0.00"}
          </span>
        </div>

        {isExpanded && matched.length > 0 && (
          <div className="bg-[#F2F7FF]/70 border-t border-[#006EFF]/10 px-4 py-2 space-y-1.5 text-[12px]">
            <div className="flex items-center justify-between gap-2 text-[#006EFF]/80">
              <span>
                {matched.length} {matched.length === 1 ? "receipt" : "receipts"} in{" "}
                Line {item.line}
              </span>
              {onSelectScheduleCLine && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectScheduleCLine(item.line);
                    onClose();
                  }}
                  className="shoebox-link text-[12px] font-medium text-[#006EFF] cursor-pointer"
                >
                  Open in All Receipts →
                </button>
              )}
            </div>
            <div className="max-h-36 overflow-y-auto space-y-1">
              {matched.map((r) => {
                const rAmt =
                  r.converted_main_total !== null
                    ? r.converted_main_total
                    : r.code_calculated_total;
                return (
                  <div
                    key={r.id}
                    className="flex items-center justify-between gap-2 text-[#006EFF]"
                  >
                    <span className="truncate">
                      #{r.row} · {r.merchant || "Unnamed"} (
                      {formatDisplayDate(r.date)})
                    </span>
                    <span className="tabular-nums font-medium shrink-0">
                      {formatCurrencyAmount(rAmt, reconciliation.mainCurrency)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm overflow-y-auto">
      <div className="bg-white text-[#006EFF] w-full max-w-5xl rounded-[16px] shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Modal Header */}
        <div className="bg-[#006EFF] text-white px-6 py-4 flex items-center justify-between shrink-0">
          <div>
            <span className="font-mono-badge text-white/80 text-[12px] uppercase tracking-wider">
              IRS Schedule C (Profit &amp; Loss From Business) Form Assistant
            </span>
            <h2 className="text-[22px] font-medium tracking-tight m-0 mt-0.5">
              SnapTax Schedule C Tax Form Filler ({selectedYearLabel})
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-white hover:opacity-80 text-[28px] leading-none cursor-pointer p-1"
            aria-label="Close modal"
          >
            ×
          </button>
        </div>

        {/* Toolbar: Year & Basic Info */}
        <div className="bg-[#F2F7FF] px-6 py-3 border-b border-[#006EFF]/15 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-[14px] font-medium text-[#006EFF]">
              <span>Tax Year:</span>
              <select
                value={selectedYear}
                onChange={(e) => setSelectedYear(e.target.value)}
                className="bg-white text-[#006EFF] border border-[#006EFF]/30 rounded px-3 py-1 text-[14px] font-medium outline-none"
              >
                {availableYears.map((yr) => (
                  <option key={yr} value={yr}>
                    {yr === "all"
                      ? `All Years 2020–2026 (1099: $${ALL_YEARS_DEFAULT_INCOME.toLocaleString()})`
                      : `Tax Year ${yr}${
                          DEFAULT_1099_INCOME[yr]
                            ? ` (1099: $${DEFAULT_1099_INCOME[yr].toLocaleString()})`
                            : ""
                        }`}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-2 text-[14px] font-medium text-[#006EFF]">
              <span>Gross 1099 Income ($):</span>
              <input
                type="number"
                value={grossIncome}
                onChange={(e) => handleIncomeChange(e.target.value)}
                className="bg-white text-[#006EFF] border border-[#006EFF]/30 rounded px-2.5 py-1 text-[14px] font-medium w-36 outline-none tabular-nums"
              />
            </label>
          </div>

          <button
            type="button"
            onClick={handlePrint}
            className="shoebox-link text-[14px] text-white bg-[#006EFF] px-4 py-1.5 rounded hover:bg-[#0052cc]"
          >
            Print / Save Schedule C PDF 🖨️
          </button>
        </div>

        {/* Form Body */}
        <div className="p-6 overflow-y-auto flex-1 space-y-6 text-[13.5px]">
          {/* Section E Header Info */}
          <div className="border border-[#006EFF]/30 rounded-[10px] p-4 bg-[#F2F7FF]/50 grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-[12px] font-mono-badge text-[#006EFF]/80">A. Type of Business Service:</label>
              <input
                type="text"
                value={businessType}
                onChange={(e) => setBusinessType(e.target.value)}
                className="w-full mt-1 bg-white border border-[#006EFF]/30 rounded px-2.5 py-1 text-[13px] outline-none"
              />
            </div>
            <div>
              <label className="block text-[12px] font-mono-badge text-[#006EFF]/80">B. Business Name / Your Name:</label>
              <input
                type="text"
                value={businessName}
                onChange={(e) => setBusinessName(e.target.value)}
                className="w-full mt-1 bg-white border border-[#006EFF]/30 rounded px-2.5 py-1 text-[13px] outline-none"
              />
            </div>
            <div>
              <label className="block text-[12px] font-mono-badge text-[#006EFF]/80">SSN or Tax ID# (EIN):</label>
              <input
                type="text"
                value={einOrSsn}
                onChange={(e) => setEinOrSsn(e.target.value)}
                className="w-full mt-1 bg-white border border-[#006EFF]/30 rounded px-2.5 py-1 text-[13px] outline-none font-mono"
              />
            </div>
          </div>

          {/* Part I: Income */}
          <div className="border border-[#006EFF]/30 rounded-[10px] overflow-hidden">
            <div className="bg-[#006EFF] text-white px-4 py-2 font-medium text-[14px]">
              Part I: Income
            </div>
            <div className="divide-y divide-[#006EFF]/15 bg-white">
              <div className="flex items-center justify-between px-4 py-2.5">
                <span className="font-medium">1. Gross Receipts or Sales (1099-Misc &amp; Other Income for {selectedYearLabel})</span>
                <span className="font-medium tabular-nums text-[15px]">{formatCurrencyAmount(grossIncome, reconciliation.mainCurrency)}</span>
              </div>
              <div className="flex items-center justify-between px-4 py-2.5 text-[#006EFF]/75">
                <span>2. Returns and allowances</span>
                <span className="tabular-nums">$0.00</span>
              </div>
              <div className="flex items-center justify-between px-4 py-2.5 bg-[#F2F7FF]/50 font-medium">
                <span>Gross Income (Line 1 minus Line 2)</span>
                <span className="tabular-nums text-[#006EFF] text-[15px]">{formatCurrencyAmount(grossIncome, reconciliation.mainCurrency)}</span>
              </div>
            </div>
          </div>

          {/* Part II: Expenses (Lines 6 through 33) */}
          <div className="border border-[#006EFF]/30 rounded-[10px] overflow-hidden">
            <div className="bg-[#006EFF] text-white px-4 py-2 font-medium text-[14px] flex flex-wrap items-center justify-between gap-2">
              <span>
                Part II: Expenses (Auto-populated from {yearRows.length} scanned{" "}
                {yearRows.length === 1 ? "receipt" : "receipts"} for {selectedYearLabel})
              </span>
              <span className="text-[12px] font-mono-badge bg-white/20 px-2 py-0.5 rounded text-white">
                Total Expenses: {formatCurrencyAmount(totalExpenses, reconciliation.mainCurrency)}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 divide-x divide-y md:divide-y-0 divide-[#006EFF]/15 bg-white">
              {/* Left Column: Lines 6-19 */}
              <div className="divide-y divide-[#006EFF]/10">
                {SCHEDULE_C_SECTIONS.slice(0, 14).map((item) =>
                  renderSectionRow(item)
                )}
              </div>

              {/* Right Column: Lines 20-33 */}
              <div className="divide-y divide-[#006EFF]/10">
                {SCHEDULE_C_SECTIONS.slice(14, 28).map((item) =>
                  renderSectionRow(item)
                )}
              </div>
            </div>
          </div>

          {/* Summary Net Profit / Loss */}
          <div className="bg-[#F2F7FF] border-2 border-[#006EFF] rounded-[12px] p-5 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div>
              <span className="font-mono-badge text-[#006EFF]">TAX FORM SUMMARY ({selectedYear})</span>
              <h3 className="text-[20px] font-medium text-[#006EFF] m-0 mt-0.5">
                Net Profit or (Loss)
              </h3>
              <p className="m-0 text-[13px] text-[#006EFF]/75 mt-0.5">
                Gross Income ({formatCurrencyAmount(grossIncome, reconciliation.mainCurrency)}) minus Total Expenses ({formatCurrencyAmount(totalExpenses, reconciliation.mainCurrency)})
              </p>
            </div>
            <div className="text-right">
              <div className="text-[32px] font-medium text-[#006EFF] tabular-nums">
                {formatCurrencyAmount(netProfit, reconciliation.mainCurrency)}
              </div>
              <span className="text-[12px] font-mono-badge text-[#006EFF]/80">
                Ready to send to Gee Indig (gee@mango.tax)
              </span>
            </div>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="bg-[#F2F7FF] px-6 py-3.5 border-t border-[#006EFF]/15 flex items-center justify-between shrink-0">
          <span className="text-[12px] text-[#006EFF]/75">
            SnapTax Schedule C Assistant · Matches mango.tax &amp; IRS P&amp;L requirements.
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              className="shoebox-link text-[14px] text-[#006EFF] font-medium px-4 py-2 bg-white border border-[#006EFF]/30 rounded hover:bg-[#006EFF]/5"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handlePrint}
              className="shoebox-link text-[14px] text-white font-medium px-4 py-2 bg-[#006EFF] rounded hover:bg-[#0052cc]"
            >
              Print Schedule C Form 🖨️
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
