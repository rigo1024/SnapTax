import React, { useEffect, useMemo, useState } from "react";
import type {
  BankStatementDoc,
  BankTransaction,
  ComputedRow,
  Contractor1099Expense,
  ReconciliationResult,
} from "../types";
import {
  SCHEDULE_C_SECTIONS,
  resolveScheduleCLine,
} from "../utils/categorizer";
import {
  buildBankAuditCsv,
  formatUsd,
  triggerCsvDownload,
} from "../utils/bankStatementUtils";
import { formatCurrencyAmount, formatDisplayDate } from "../utils/engine";

export type ScheduleCDataSource = "bank" | "combined" | "receipts";

interface ScheduleCFormModalProps {
  computedRows: ComputedRow[];
  reconciliation: ReconciliationResult;
  statements?: BankStatementDoc[];
  bankTransactions?: BankTransaction[];
  contractor1099Expenses?: Contractor1099Expense[];
  initialYear?: string;
  isOpen: boolean;
  onClose: () => void;
  onSelectScheduleCLine?: (line: number) => void;
  onOpenBankStatements?: () => void;
}

// Optional 1099 income override defaults (preserved for existing receipt-only workflows)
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

interface ItemizedLineEntry {
  key: string;
  source: "bank" | "receipt" | "contractor_1099";
  label: string;
  sublabel: string;
  amount: number;
}

export const ScheduleCFormModal: React.FC<ScheduleCFormModalProps> = ({
  computedRows,
  reconciliation,
  statements = [],
  bankTransactions = [],
  contractor1099Expenses = [],
  initialYear = "all",
  isOpen,
  onClose,
  onSelectScheduleCLine,
  onOpenBankStatements,
}) => {
  const hasBankData = bankTransactions.length > 0;
  const [dataSource, setDataSource] = useState<ScheduleCDataSource>(
    hasBankData || contractor1099Expenses.length > 0 ? "bank" : "receipts"
  );
  const [selectedYear, setSelectedYear] = useState<string>(initialYear || "all");
  const [expandedLine, setExpandedLine] = useState<number | null>(null);
  const [useManualIncomeOverride, setUseManualIncomeOverride] = useState(false);

  const [customIncomeMap, setCustomIncomeMap] = useState<Record<string, number>>({
    ...DEFAULT_1099_INCOME,
    all: ALL_YEARS_DEFAULT_INCOME,
  });

  const latestStatementBiz = statements[0]?.businessName || "";
  const isDentalBiz = /dental/i.test(latestStatementBiz);

  const [businessName, setBusinessName] = useState<string>(
    latestStatementBiz || "Gilberto's Consulting Services"
  );
  const [einOrSsn, setEinOrSsn] = useState<string>("***-**-1234");
  const [businessType, setBusinessType] = useState<string>(
    isDentalBiz ? "Dental Laboratory" : "Professional Services"
  );
  const [userEditedBizMeta, setUserEditedBizMeta] = useState(false);

  useEffect(() => {
    if (isOpen) {
      if (initialYear) setSelectedYear(initialYear);
      setExpandedLine(null);
      if (bankTransactions.length > 0 && dataSource === "receipts" && computedRows.length === 0) {
        setDataSource("bank");
      }
      if (!userEditedBizMeta && latestStatementBiz) {
        setBusinessName(latestStatementBiz);
        if (/dental/i.test(latestStatementBiz)) {
          setBusinessType("Dental Laboratory");
        }
      }
    }
  }, [isOpen, initialYear, latestStatementBiz, userEditedBizMeta, bankTransactions.length, computedRows.length, dataSource]);

  // Extract available years from both bank statements and receipts
  const availableYears = useMemo(() => {
    const yrs = new Set<string>(["2026", "2025", "2024", "2023", "2022", "2021", "2020"]);
    for (const s of statements) {
      if (/^\d{4}$/.test(s.statementYear)) yrs.add(s.statementYear);
    }
    for (const t of bankTransactions) {
      if (/^\d{4}$/.test(t.year)) yrs.add(t.year);
    }
    for (const c of contractor1099Expenses) {
      if (/^\d{4}$/.test(c.year)) yrs.add(c.year);
    }
    for (const r of computedRows) {
      if (r.date && /^\d{4}/.test(r.date)) yrs.add(r.date.slice(0, 4));
    }
    return ["all", ...Array.from(yrs).sort((a, b) => b.localeCompare(a))];
  }, [statements, bankTransactions, contractor1099Expenses, computedRows]);

  const matchedReceiptIdsFromBank = useMemo(() => {
    const ids = new Set<string>();
    for (const tx of bankTransactions) {
      if (tx.matchedReceiptRowId) ids.add(tx.matchedReceiptRowId);
    }
    return ids;
  }, [bankTransactions]);

  const yearBankTxs = useMemo(() => {
    return bankTransactions.filter((t) =>
      selectedYear === "all" ? true : t.year === selectedYear
    );
  }, [bankTransactions, selectedYear]);

  const yearContractors = useMemo(() => {
    return contractor1099Expenses.filter((c) =>
      selectedYear === "all" ? true : c.year === selectedYear
    );
  }, [contractor1099Expenses, selectedYear]);

  const yearRows = useMemo(() => {
    return computedRows.filter((r) => {
      if (r.excluded) return false;
      if (dataSource === "combined" && matchedReceiptIdsFromBank.has(r.id)) {
        // Avoid double-counting receipts already matched to a bank transaction
        return false;
      }
      if (selectedYear === "all") return true;
      if (!r.date) return selectedYear === "2025" || selectedYear === "2026";
      return r.date.startsWith(selectedYear);
    });
  }, [computedRows, selectedYear, dataSource, matchedReceiptIdsFromBank]);

  // Bank statement income (Part I Line 1 Deposits & Line 2 Refunds)
  const bankIncomeStats = useMemo(() => {
    let deposits = 0;
    let depositsCount = 0;
    let refunds = 0;
    let refundsCount = 0;
    for (const tx of yearBankTxs) {
      if (!tx.includedInScheduleC) continue;
      if (tx.kind === "deposit") {
        deposits += tx.amount;
        depositsCount += 1;
      } else if (tx.kind === "refund") {
        refunds += tx.amount;
        refundsCount += 1;
      }
    }
    return {
      deposits: Math.round(deposits * 100) / 100,
      depositsCount,
      refunds: Math.round(refunds * 100) / 100,
      refundsCount,
    };
  }, [yearBankTxs]);

  // Aggregate expenses into Schedule C Lines 6 through 34 (including Dental Lab Fees & 1099 Contractors)
  const {
    lineTotals,
    lineEntries,
    includedBankExpenseCount,
    includedContractorCount,
    includedReceiptCount,
  } = useMemo(() => {
    const totals: Record<number, number> = {};
    const entriesByLine: Record<number, ItemizedLineEntry[]> = {};
    SCHEDULE_C_SECTIONS.forEach((item) => {
      totals[item.line] = 0;
      entriesByLine[item.line] = [];
    });

    let bankCount = 0;
    let contractorCount = 0;
    let receiptCount = 0;

    if (dataSource === "bank" || dataSource === "combined") {
      for (const tx of yearBankTxs) {
        if (!tx.includedInScheduleC || tx.direction !== "debit") continue;
        const line = tx.scheduleCLine || 24;
        totals[line] = (totals[line] || 0) + tx.amount;
        if (!entriesByLine[line]) entriesByLine[line] = [];
        entriesByLine[line].push({
          key: `b_${tx.id}`,
          source: "bank",
          label: `${tx.date || "—"} · ${tx.checkNumber ? `Chk #${tx.checkNumber} · ` : ""}${tx.merchant}`,
          sublabel: `${tx.statementFileName} p.${tx.pageNumber}${tx.note ? ` · ${tx.note}` : ""}`,
          amount: tx.amount,
        });
        bankCount += 1;
      }

      for (const c of yearContractors) {
        if (!c.includedInScheduleC || c.amount <= 0) continue;
        const line = c.scheduleCLine || 10;
        totals[line] = (totals[line] || 0) + c.amount;
        if (!entriesByLine[line]) entriesByLine[line] = [];
        entriesByLine[line].push({
          key: `c1099_${c.id}`,
          source: "contractor_1099",
          label: `${c.year} · ${c.contractorName} (1099)`,
          sublabel: `${c.roleOrService || "1099 Contractor"}${c.tinLast4 ? ` · TIN ••••${c.tinLast4}` : ""}${c.notes ? ` · ${c.notes}` : ""}`,
          amount: c.amount,
        });
        contractorCount += 1;
      }
    }

    if (dataSource === "receipts" || dataSource === "combined") {
      for (const r of yearRows) {
        const amt =
          r.converted_main_total !== null
            ? r.converted_main_total
            : r.code_calculated_total;
        const line = resolveScheduleCLine(r.schedule_c_line, r.merchant, r.category);
        totals[line] = (totals[line] || 0) + amt;
        if (!entriesByLine[line]) entriesByLine[line] = [];
        entriesByLine[line].push({
          key: `r_${r.id}`,
          source: "receipt",
          label: `#${r.row} · ${r.merchant || "Unnamed"} (${formatDisplayDate(r.date)})`,
          sublabel: "Receipt scan",
          amount: amt,
        });
        receiptCount += 1;
      }
    }

    // Round each line to cents
    for (const k of Object.keys(totals)) {
      const numK = Number(k);
      totals[numK] = Math.round(totals[numK] * 100) / 100;
    }

    return {
      lineTotals: totals,
      lineEntries: entriesByLine,
      includedBankExpenseCount: bankCount,
      includedContractorCount: contractorCount,
      includedReceiptCount: receiptCount,
    };
  }, [dataSource, yearBankTxs, yearContractors, yearRows]);

  const totalExpenses = useMemo(() => {
    return Math.round(Object.values(lineTotals).reduce((a, b) => a + b, 0) * 100) / 100;
  }, [lineTotals]);

  const usingBankDeposits =
    (dataSource === "bank" || dataSource === "combined") &&
    hasBankData &&
    !useManualIncomeOverride;

  const grossReceipts = usingBankDeposits
    ? bankIncomeStats.deposits
    : customIncomeMap[selectedYear] ?? 0;

  const returnsAllowances =
    dataSource === "bank" || dataSource === "combined" ? bankIncomeStats.refunds : 0;

  const grossIncome = Math.round((grossReceipts - returnsAllowances) * 100) / 100;
  const netProfit = Math.round((grossIncome - totalExpenses) * 100) / 100;

  const handleIncomeChange = (val: string) => {
    const num = parseFloat(val) || 0;
    setUseManualIncomeOverride(true);
    setCustomIncomeMap((prev) => ({
      ...prev,
      [selectedYear]: num,
    }));
  };

  const handlePrint = () => {
    window.print();
  };

  const handleExportAuditCsv = () => {
    const label = selectedYear === "all" ? "all-years" : selectedYear;
    const csv = buildBankAuditCsv({
      transactions: yearBankTxs,
      statements: statements.filter((s) =>
        selectedYear === "all" ? true : s.statementYear === selectedYear
      ),
      contractor1099Expenses: yearContractors,
      yearLabel: label,
    });
    triggerCsvDownload(csv, `snaptax-schedule-c-audit-${label}.csv`);
  };

  if (!isOpen) return null;

  const selectedYearLabel =
    selectedYear === "all" ? "All Imported Years" : `Tax Year ${selectedYear}`;

  const leftSections = SCHEDULE_C_SECTIONS.slice(0, 15);
  const rightSections = SCHEDULE_C_SECTIONS.slice(15);

  const renderSectionRow = (item: { line: number; name: string }) => {
    const amt = lineTotals[item.line] || 0;
    const matched = lineEntries[item.line] || [];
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
              amt > 0 ? "text-[#006EFF]" : "text-[#006EFF]/45"
            }`}
          >
            {amt > 0 ? formatUsd(amt) : "$0.00"}
          </span>
        </div>

        {isExpanded && matched.length > 0 && (
          <div className="bg-[#F2F7FF]/70 border-t border-[#006EFF]/10 px-4 py-2 space-y-1.5 text-[12px]">
            <div className="flex items-center justify-between gap-2 text-[#006EFF]/80">
              <span>
                {matched.length} {matched.length === 1 ? "item" : "items"} in Line{" "}
                {item.line}
              </span>
              <div className="flex items-center gap-3">
                {dataSource !== "receipts" && onOpenBankStatements && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenBankStatements();
                      onClose();
                    }}
                    className="shoebox-link text-[12px] font-medium text-[#006EFF] cursor-pointer"
                  >
                    Audit Log →
                  </button>
                )}
                {dataSource !== "bank" && onSelectScheduleCLine && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectScheduleCLine(item.line);
                      onClose();
                    }}
                    className="shoebox-link text-[12px] font-medium text-[#006EFF] cursor-pointer"
                  >
                    Receipts →
                  </button>
                )}
              </div>
            </div>
            <div className="max-h-40 overflow-y-auto space-y-1">
              {matched.map((entry) => (
                <div
                  key={entry.key}
                  className="flex items-start justify-between gap-2 text-slate-800"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium">{entry.label}</div>
                    <div className="truncate text-[11px] text-slate-500">
                      {entry.sublabel}
                    </div>
                  </div>
                  <span className="tabular-nums font-medium shrink-0 text-[#006EFF]">
                    {formatUsd(entry.amount)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  };

  const sourceSummaryLabel =
    dataSource === "bank"
      ? `${includedBankExpenseCount} bank deductions${includedContractorCount > 0 ? ` + ${includedContractorCount} 1099` : ""}`
      : dataSource === "combined"
        ? `${includedBankExpenseCount} bank${includedContractorCount > 0 ? ` + ${includedContractorCount} 1099` : ""} + ${includedReceiptCount} unmatched receipts`
        : `${includedReceiptCount} scanned receipts`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm overflow-y-auto">
      <div className="bg-white text-[#006EFF] w-full max-w-5xl rounded-[16px] shadow-2xl overflow-hidden flex flex-col max-h-[92vh]">
        {/* Modal Header */}
        <div className="bg-[#006EFF] text-white px-6 py-4 flex items-center justify-between shrink-0">
          <div>
            <span className="font-mono-badge text-white/80 text-[12px] uppercase tracking-wider">
              IRS Schedule C (Profit &amp; Loss From Business)
            </span>
            <h2 className="text-[22px] font-medium tracking-tight m-0 mt-0.5">
              Schedule C Form Assistant ({selectedYearLabel})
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

        {/* Toolbar: Data Source, Year & Income */}
        <div className="bg-[#F2F7FF] px-6 py-3 border-b border-[#006EFF]/15 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex flex-wrap items-center gap-3">
            {/* Source Switcher */}
            <div className="inline-flex rounded-[8px] border border-[#006EFF]/25 bg-white p-0.5 text-[12.5px] font-medium">
              {(
                [
                  { id: "bank", label: "Bank Statements" },
                  { id: "combined", label: "Combined" },
                  { id: "receipts", label: "Receipts Only" },
                ] as Array<{ id: ScheduleCDataSource; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setDataSource(opt.id);
                    if (opt.id !== "receipts") setUseManualIncomeOverride(false);
                  }}
                  className={`px-2.5 py-1 rounded-[6px] cursor-pointer whitespace-nowrap transition ${
                    dataSource === opt.id
                      ? "bg-[#006EFF] text-white"
                      : "text-[#006EFF] hover:bg-[#F2F7FF]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <select
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              className="bg-white text-[#006EFF] border border-[#006EFF]/30 rounded-[8px] px-2.5 py-1.5 text-[13px] font-medium outline-none"
            >
              {availableYears.map((yr) => (
                <option key={yr} value={yr}>
                  {yr === "all" ? "All Years" : `Tax Year ${yr}`}
                </option>
              ))}
            </select>

            <label className="flex items-center gap-1.5 text-[12.5px] font-medium text-[#006EFF]">
              <span className="whitespace-nowrap">
                {usingBankDeposits ? "Line 1 Deposits ($):" : "Line 1 Income ($):"}
              </span>
              <input
                type="number"
                value={grossReceipts}
                onChange={(e) => handleIncomeChange(e.target.value)}
                className="bg-white text-[#006EFF] border border-[#006EFF]/30 rounded-[6px] px-2 py-1 text-[13px] font-medium w-32 outline-none tabular-nums"
              />
              {useManualIncomeOverride && hasBankData && dataSource !== "receipts" && (
                <button
                  type="button"
                  onClick={() => setUseManualIncomeOverride(false)}
                  className="text-[11px] underline text-[#006EFF]/80 cursor-pointer"
                >
                  Use deposits
                </button>
              )}
            </label>
          </div>

          <div className="flex items-center gap-2">
            {yearBankTxs.length > 0 && (
              <button
                type="button"
                onClick={handleExportAuditCsv}
                className="text-[13px] font-medium text-[#006EFF] bg-white border border-[#006EFF]/30 px-3 py-1.5 rounded-[8px] hover:bg-[#E5F0FF] cursor-pointer whitespace-nowrap"
              >
                Export Audit CSV
              </button>
            )}
            <button
              type="button"
              onClick={handlePrint}
              className="text-[13px] font-medium text-white bg-[#006EFF] px-3.5 py-1.5 rounded-[8px] hover:bg-[#0052cc] cursor-pointer whitespace-nowrap"
            >
              Print / Save PDF
            </button>
          </div>
        </div>

        {/* Form Body */}
        <div className="p-6 overflow-y-auto flex-1 space-y-5 text-[13.5px]">
          {/* Section E Header Info */}
          <div className="border border-[#006EFF]/25 rounded-[10px] p-4 bg-[#F2F7FF]/50 grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-[11.5px] font-mono-badge text-[#006EFF]/80">
                A. Type of Business Service:
              </label>
              <input
                type="text"
                value={businessType}
                onChange={(e) => {
                  setUserEditedBizMeta(true);
                  setBusinessType(e.target.value);
                }}
                className="w-full mt-1 bg-white border border-[#006EFF]/30 rounded px-2.5 py-1 text-[13px] outline-none"
              />
            </div>
            <div>
              <label className="block text-[11.5px] font-mono-badge text-[#006EFF]/80">
                B. Business Name / Your Name:
              </label>
              <input
                type="text"
                value={businessName}
                onChange={(e) => {
                  setUserEditedBizMeta(true);
                  setBusinessName(e.target.value);
                }}
                className="w-full mt-1 bg-white border border-[#006EFF]/30 rounded px-2.5 py-1 text-[13px] outline-none"
              />
            </div>
            <div>
              <label className="block text-[11.5px] font-mono-badge text-[#006EFF]/80">
                SSN or Tax ID# (EIN):
              </label>
              <input
                type="text"
                value={einOrSsn}
                onChange={(e) => setEinOrSsn(e.target.value)}
                className="w-full mt-1 bg-white border border-[#006EFF]/30 rounded px-2.5 py-1 text-[13px] outline-none font-mono"
              />
            </div>
          </div>

          {/* Part I: Income */}
          <div className="border border-[#006EFF]/25 rounded-[10px] overflow-hidden">
            <div className="bg-[#006EFF] text-white px-4 py-2 font-medium text-[14px] flex items-center justify-between gap-2">
              <span>Part I: Income</span>
              <span className="text-[11.5px] font-mono text-white/85">
                {usingBankDeposits
                  ? `Auto-filled from ${bankIncomeStats.depositsCount} bank deposits`
                  : "Manual / 1099 override"}
              </span>
            </div>
            <div className="divide-y divide-[#006EFF]/15 bg-white">
              <div className="flex items-center justify-between px-4 py-2.5">
                <span className="font-medium text-slate-800">
                  1. Gross Receipts or Sales ({selectedYearLabel})
                </span>
                <span className="font-medium tabular-nums text-[15px] text-slate-900">
                  {formatCurrencyAmount(grossReceipts, reconciliation.mainCurrency)}
                </span>
              </div>
              <div className="flex items-center justify-between px-4 py-2.5 text-slate-600">
                <span>
                  2. Returns and allowances
                  {returnsAllowances > 0
                    ? ` (${bankIncomeStats.refundsCount} bank refund credits)`
                    : ""}
                </span>
                <span className="tabular-nums">
                  {returnsAllowances > 0 ? `-${formatUsd(returnsAllowances)}` : "$0.00"}
                </span>
              </div>
              <div className="flex items-center justify-between px-4 py-2.5 bg-[#F2F7FF]/50 font-medium">
                <span>Gross Income (Line 1 minus Line 2)</span>
                <span className="tabular-nums text-[#006EFF] text-[15px]">
                  {formatCurrencyAmount(grossIncome, reconciliation.mainCurrency)}
                </span>
              </div>
            </div>
          </div>

          {/* Part II: Expenses (Lines 6 through 34) */}
          <div className="border border-[#006EFF]/25 rounded-[10px] overflow-hidden">
            <div className="bg-[#006EFF] text-white px-4 py-2 font-medium text-[14px] flex flex-wrap items-center justify-between gap-2">
              <span>
                Part II: Expenses (Lines 6–34 · {sourceSummaryLabel})
              </span>
              <span className="text-[12px] font-mono bg-white/20 px-2 py-0.5 rounded text-white">
                Total Expenses: {formatUsd(totalExpenses)}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 divide-x divide-y md:divide-y-0 divide-[#006EFF]/15 bg-white">
              <div className="divide-y divide-[#006EFF]/10">
                {leftSections.map((item) => renderSectionRow(item))}
              </div>
              <div className="divide-y divide-[#006EFF]/10">
                {rightSections.map((item) => renderSectionRow(item))}
              </div>
            </div>
          </div>

          {/* Summary Net Profit / Loss */}
          <div className="bg-[#F2F7FF] border-2 border-[#006EFF] rounded-[12px] p-5 flex flex-col sm:flex-row items-center justify-between gap-4">
            <div>
              <span className="font-mono-badge text-[#006EFF]">
                SCHEDULE C SUMMARY ({selectedYearLabel.toUpperCase()})
              </span>
              <h3 className="text-[20px] font-medium text-[#006EFF] m-0 mt-0.5">
                Net Profit or (Loss)
              </h3>
              <p className="m-0 text-[13px] text-[#006EFF]/75 mt-0.5">
                Gross Income ({formatUsd(grossIncome)}) minus Total Expenses ({formatUsd(totalExpenses)})
              </p>
            </div>
            <div className="text-right">
              <div className="text-[32px] font-medium text-[#006EFF] tabular-nums">
                {formatUsd(netProfit)}
              </div>
              <span className="text-[12px] text-[#006EFF]/75">
                Click any populated expense line above to inspect every transaction.
              </span>
            </div>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="bg-[#F2F7FF] px-6 py-3.5 border-t border-[#006EFF]/15 flex items-center justify-between shrink-0">
          <span className="text-[12px] text-[#006EFF]/75">
            {dataSource === "combined" && matchedReceiptIdsFromBank.size > 0
              ? `Combined mode automatically skipped ${matchedReceiptIdsFromBank.size} receipt(s) matched to bank transactions to prevent double-counting.`
              : "SnapTax Schedule C Assistant · Line 34 added for Dental Lab Fees."}
          </span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              className="text-[13.5px] text-[#006EFF] font-medium px-4 py-1.5 bg-white border border-[#006EFF]/30 rounded-[8px] hover:bg-[#006EFF]/5 cursor-pointer"
            >
              Close
            </button>
            <button
              type="button"
              onClick={handlePrint}
              className="text-[13.5px] text-white font-medium px-4 py-1.5 bg-[#006EFF] rounded-[8px] hover:bg-[#0052cc] cursor-pointer"
            >
              Print Schedule C Form
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
