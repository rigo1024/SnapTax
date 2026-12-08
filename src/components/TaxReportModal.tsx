import React, { useEffect, useMemo, useState } from "react";
import type { ComputedRow, ReconciliationResult } from "../types";
import { ALL_RECEIPT_CATEGORIES } from "../utils/categorizer";
import { formatCurrencyAmount, formatDisplayDate, generateReceiptsCsv } from "../utils/engine";

interface TaxReportModalProps {
  computedRows: ComputedRow[];
  reconciliation: ReconciliationResult;
  initialYear?: string;
  isOpen: boolean;
  onClose: () => void;
}

export const TaxReportModal: React.FC<TaxReportModalProps> = ({
  computedRows,
  reconciliation,
  initialYear = "all",
  isOpen,
  onClose,
}) => {
  const [selectedYear, setSelectedYear] = useState<string>(initialYear);
  useEffect(() => {
    if (isOpen && initialYear) {
      setSelectedYear(initialYear);
    }
  }, [isOpen, initialYear]);

  // Extract available years from receipt dates (YYYY-MM-DD)
  const availableYears = useMemo(() => {
    const yearsSet = new Set<string>();
    yearsSet.add("2026");
    yearsSet.add("2025");
    computedRows.forEach((r) => {
      if (r.date) {
        const match = /^(\d{4})/.exec(r.date.trim());
        if (match) {
          yearsSet.add(match[1]);
        }
      }
    });
    return Array.from(yearsSet).sort().reverse();
  }, [computedRows]);

  // Filter rows by selected tax year (or all)
  const yearRows = useMemo(() => {
    return computedRows.filter((r) => {
      if (r.excluded) return false;
      if (selectedYear === "all") return true;
      if (!r.date) return true; // Include un-dated receipts in current year or let dad review
      return r.date.startsWith(selectedYear);
    });
  }, [computedRows, selectedYear]);

  // Compute category totals for the selected year
  const yearCategoryTotals = useMemo(() => {
    const totals: Record<string, number> = {};
    for (const cat of ALL_RECEIPT_CATEGORIES) {
      totals[cat] = 0;
    }
    yearRows.forEach((r) => {
      const cat = r.category || "Other";
      const amt = r.converted_main_total !== null ? r.converted_main_total : r.code_calculated_total;
      totals[cat] = (totals[cat] || 0) + amt;
    });
    return totals;
  }, [yearRows]);

  const yearTotalAmount = useMemo(() => {
    return Object.values(yearCategoryTotals).reduce((a, b) => a + b, 0);
  }, [yearCategoryTotals]);

  const yearTaxTotal = useMemo(() => {
    return yearRows.reduce((acc, r) => acc + (r.tax || 0), 0);
  }, [yearRows]);

  const handlePrint = () => {
    window.print();
  };

  const handleExportYearCsv = () => {
    const csv = generateReceiptsCsv(yearRows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tax-expense-report-${selectedYear}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm overflow-y-auto">
      <div className="bg-white text-[#006EFF] w-full max-w-4xl rounded-[16px] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Modal Header */}
        <div className="bg-[#006EFF] text-white px-6 py-5 flex items-center justify-between shrink-0">
          <div>
            <span className="font-mono-badge text-white/80 text-[12px] uppercase tracking-wider">
              IRS &amp; Tax Deduction Summary
            </span>
            <h2 className="text-[24px] font-medium tracking-tight m-0 mt-0.5">
              Dad&apos;s Tax Expense Report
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

        {/* Toolbar: Year Selector & Actions */}
        <div className="bg-[#F2F7FF] px-6 py-3.5 border-b border-[#006EFF]/15 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <span className="text-[14px] font-medium text-[#006EFF]">Tax Year:</span>
            <select
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              className="bg-white text-[#006EFF] border border-[#006EFF]/30 rounded px-3 py-1.5 text-[14px] font-medium outline-none focus:ring-2 focus:ring-[#006EFF]"
            >
              {availableYears.map((yr) => (
                <option key={yr} value={yr}>
                  Tax Year {yr}
                </option>
              ))}
              <option value="all">All Years (Combined)</option>
            </select>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleExportYearCsv}
              className="shoebox-link text-[14px] text-[#006EFF] bg-white border border-[#006EFF]/30 px-3 py-1 rounded hover:bg-[#006EFF]/5"
            >
              Export Year CSV
            </button>
            <button
              type="button"
              onClick={handlePrint}
              className="shoebox-link text-[14px] text-white bg-[#006EFF] px-4 py-1.5 rounded hover:bg-[#0052cc]"
            >
              Print / Save PDF Report
            </button>
          </div>
        </div>

        {/* Modal Content Scrollable Area */}
        <div className="p-6 overflow-y-auto flex-1 space-y-6">
          {/* Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="bg-[#F2F7FF] p-4 rounded-[12px] border border-[#006EFF]/15">
              <span className="text-[12px] uppercase font-mono-badge text-[#006EFF]/70">
                Total Deductible Expenses
              </span>
              <div className="text-[28px] font-medium text-[#006EFF] mt-1 tabular-nums">
                {formatCurrencyAmount(yearTotalAmount, reconciliation.mainCurrency)}
              </div>
              <span className="text-[12px] text-[#006EFF]/70 mt-0.5 block">
                {yearRows.length} verified {yearRows.length === 1 ? "receipt" : "receipts"}
              </span>
            </div>

            <div className="bg-[#F2F7FF] p-4 rounded-[12px] border border-[#006EFF]/15">
              <span className="text-[12px] uppercase font-mono-badge text-[#006EFF]/70">
                Total Tax / VAT Paid
              </span>
              <div className="text-[28px] font-medium text-[#006EFF] mt-1 tabular-nums">
                {formatCurrencyAmount(yearTaxTotal, reconciliation.mainCurrency)}
              </div>
              <span className="text-[12px] text-[#006EFF]/70 mt-0.5 block">
                Extracted from tax invoices
              </span>
            </div>

            <div className="bg-[#F2F7FF] p-4 rounded-[12px] border border-[#006EFF]/15">
              <span className="text-[12px] uppercase font-mono-badge text-[#006EFF]/70">
                Primary Currency
              </span>
              <div className="text-[28px] font-medium text-[#006EFF] mt-1 tabular-nums">
                {reconciliation.mainCurrency}
              </div>
              <span className="text-[12px] text-[#006EFF]/70 mt-0.5 block">
                Normalized accounting ledger
              </span>
            </div>
          </div>

          {/* Category Breakdown */}
          <div>
            <h3 className="text-[16px] font-medium text-[#006EFF] mb-3">
              Expenses by Tax Category ({selectedYear === "all" ? "All Years" : selectedYear})
            </h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
              {Object.entries(yearCategoryTotals).map(([cat, amt]) => {
                const pct = yearTotalAmount > 0 ? (amt / yearTotalAmount) * 100 : 0;
                return (
                  <div key={cat} className="bg-[#F2F7FF]/60 p-3 rounded-[10px] border border-[#006EFF]/10">
                    <span className="text-[13px] font-medium text-[#006EFF] block">{cat}</span>
                    <div className="text-[18px] font-medium text-[#006EFF] mt-1 tabular-nums">
                      {formatCurrencyAmount(amt, reconciliation.mainCurrency)}
                    </div>
                    <span className="text-[11px] text-[#006EFF]/70 tabular-nums">
                      {pct.toFixed(1)}% of total
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Itemized Receipt Table */}
          <div>
            <h3 className="text-[16px] font-medium text-[#006EFF] mb-3">
              Itemized Receipt Ledger ({yearRows.length} items)
            </h3>
            {yearRows.length === 0 ? (
              <div className="text-center py-8 text-[#006EFF]/60 text-[14px]">
                No receipts found for Tax Year {selectedYear}.
              </div>
            ) : (
              <div className="border border-[#006EFF]/20 rounded-[10px] overflow-hidden">
                <table className="w-full text-left border-collapse text-[13px]">
                  <thead>
                    <tr className="bg-[#006EFF] text-white">
                      <th className="p-2.5 font-medium">#</th>
                      <th className="p-2.5 font-medium">Date</th>
                      <th className="p-2.5 font-medium">Merchant</th>
                      <th className="p-2.5 font-medium">Category</th>
                      <th className="p-2.5 font-medium text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {yearRows.map((r, idx) => (
                      <tr
                        key={r.row}
                        className={`border-t border-[#006EFF]/10 ${
                          idx % 2 === 0 ? "bg-white" : "bg-[#F2F7FF]/30"
                        }`}
                      >
                        <td className="p-2.5 font-mono-badge">{r.row}</td>
                        <td className="p-2.5 whitespace-nowrap">{formatDisplayDate(r.date)}</td>
                        <td className="p-2.5 font-medium">{r.merchant || "Unspecified"}</td>
                        <td className="p-2.5">
                          <span className="bg-[#006EFF]/10 text-[#006EFF] px-2 py-0.5 rounded text-[12px] font-medium">
                            {r.category}
                          </span>
                        </td>
                        <td className="p-2.5 text-right font-medium tabular-nums">
                          {formatCurrencyAmount(
                            r.converted_main_total !== null
                              ? r.converted_main_total
                              : r.code_calculated_total,
                            reconciliation.mainCurrency
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="bg-[#F2F7FF] px-6 py-4 border-t border-[#006EFF]/15 flex items-center justify-between shrink-0">
          <span className="text-[12px] text-[#006EFF]/75">
            SnapTax Audit Engine · Code-verified totals for tax preparation.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="shoebox-link text-[14px] text-[#006EFF] font-medium px-4 py-2 bg-white border border-[#006EFF]/30 rounded hover:bg-[#006EFF]/5"
          >
            Close Report
          </button>
        </div>
      </div>
    </div>
  );
};
