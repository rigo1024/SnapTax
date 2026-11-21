import React, { useEffect, useMemo, useState } from "react";
import type { ComputedRow, ReconciliationResult } from "../types";
import { formatCurrencyAmount } from "../utils/engine";

interface ScheduleCFormModalProps {
  computedRows: ComputedRow[];
  reconciliation: ReconciliationResult;
  initialYear?: string;
  isOpen: boolean;
  onClose: () => void;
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

// Schedule C Line mapping from receipt categories and merchant keywords
function mapReceiptToScheduleCLine(row: ComputedRow): { line: number; name: string } {
  const merchant = (row.merchant || "").toLowerCase();
  const cat = row.category;

  if (merchant.includes("ad") || merchant.includes("google ads") || merchant.includes("facebook") || merchant.includes("meta") || merchant.includes("marketing")) {
    return { line: 6, name: "Advertising" };
  }
  if (merchant.includes("account") || merchant.includes("cpa") || merchant.includes("tax") || merchant.includes("bookkeep")) {
    return { line: 7, name: "Accounting" };
  }
  if (merchant.includes("bank") || merchant.includes("fee") || merchant.includes("stripe") || merchant.includes("paypal")) {
    return { line: 8, name: "Bank Charges" };
  }
  if (merchant.includes("clean") || merchant.includes("janitor")) {
    return { line: 9, name: "Cleaning" };
  }
  if (merchant.includes("contract") || merchant.includes("subcontract") || merchant.includes("labor") || merchant.includes("freelance")) {
    return { line: 10, name: "Contract Labor" };
  }
  if (merchant.includes("insurance") || merchant.includes("liability")) {
    return { line: 12, name: "Insurance" };
  }
  if (merchant.includes("loan") || merchant.includes("interest")) {
    return { line: 13, name: "Business Loan Interest" };
  }
  if (merchant.includes("legal") || merchant.includes("attorney") || merchant.includes("law")) {
    return { line: 14, name: "Legal & Professional Fees" };
  }
  if (merchant.includes("parking") || merchant.includes("toll") || merchant.includes("uber") || merchant.includes("lyft") || merchant.includes("parking")) {
    return { line: 15, name: "Parking Fees & Tolls" };
  }
  if (merchant.includes("book") || merchant.includes("subscription") || merchant.includes("software") || merchant.includes("saas")) {
    return { line: 16, name: "Books & Subscriptions" };
  }
  if (merchant.includes("tool") || merchant.includes("equipment") || merchant.includes("hardware")) {
    return { line: 17, name: "Tools / Equipment" };
  }
  if (merchant.includes("internet") || merchant.includes("cable") || merchant.includes("wifi") || merchant.includes("fiber")) {
    return { line: 18, name: "Internet / Cable" };
  }
  if (merchant.includes("computer") || merchant.includes("software") || merchant.includes("apple") || merchant.includes("dell")) {
    return { line: 19, name: "Computer Services & Supplies" };
  }
  if (merchant.includes("rent") || merchant.includes("lease") || merchant.includes("office space")) {
    return { line: 21, name: "Office Rent/Lease" };
  }
  if (merchant.includes("repair") || merchant.includes("maintenance") || merchant.includes("fix")) {
    return { line: 23, name: "Repairs & Maintenance" };
  }
  if (merchant.includes("tax") || merchant.includes("license") || merchant.includes("permit")) {
    return { line: 25, name: "Taxes & Licenses" };
  }
  if (cat === "Travel" || merchant.includes("hotel") || merchant.includes("airline") || merchant.includes("flight") || merchant.includes("airbnb")) {
    return { line: 26, name: "Travel" };
  }
  if (cat === "Meals" || merchant.includes("restaurant") || merchant.includes("cafe") || merchant.includes("coffee") || merchant.includes("dinner") || merchant.includes("lunch")) {
    return { line: 27, name: "Meals & Entertainment" };
  }
  if (merchant.includes("electric") || merchant.includes("gas") || merchant.includes("water") || merchant.includes("utility")) {
    return { line: 28, name: "Utilities" };
  }
  if (merchant.includes("phone") || merchant.includes("verizon") || merchant.includes("at&t") || merchant.includes("t-mobile")) {
    return { line: 30, name: "Telephone / Fax / Lan Line" };
  }
  if (merchant.includes("ship") || merchant.includes("post") || merchant.includes("ups") || merchant.includes("fedex") || merchant.includes("usps")) {
    return { line: 31, name: "Shipping & Postage" };
  }
  if (merchant.includes("print") || merchant.includes("copy") || merchant.includes("sign")) {
    return { line: 32, name: "Printing & Reproduction" };
  }
  if (merchant.includes("train") || merchant.includes("course") || merchant.includes("education")) {
    return { line: 33, name: "Training and Education" };
  }

  // Fallback defaults based on category
  const cStr = String(cat);
  if (cStr === "Office") return { line: 20, name: "Office Expenses" };
  if (cStr === "Lodging" || cStr === "Travel") return { line: 26, name: "Travel" };
  if (cStr === "Meals") return { line: 27, name: "Meals & Entertainment" };
  return { line: 24, name: "Supplies" };
}

const SCHEDULE_C_EXPENSES: Array<{ line: number; name: string }> = [
  { line: 6, name: "Advertising" },
  { line: 7, name: "Accounting" },
  { line: 8, name: "Bank Charges" },
  { line: 9, name: "Cleaning" },
  { line: 10, name: "Contract Labor" },
  { line: 11, name: "Depreciation" },
  { line: 12, name: "Insurance" },
  { line: 13, name: "Business Loan Interest" },
  { line: 14, name: "Legal & Professional Fees" },
  { line: 15, name: "Parking Fees & Tolls" },
  { line: 16, name: "Books & Subscriptions" },
  { line: 17, name: "Tools / Equipment" },
  { line: 18, name: "Internet / Cable" },
  { line: 19, name: "Computer Services & Supplies" },
  { line: 20, name: "Office Expenses" },
  { line: 21, name: "Office Rent/Lease" },
  { line: 22, name: "Rental of Equipment/Machinery" },
  { line: 23, name: "Repairs & Maintenance" },
  { line: 24, name: "Supplies" },
  { line: 25, name: "Taxes & Licenses" },
  { line: 26, name: "Travel" },
  { line: 27, name: "Meals & Entertainment" },
  { line: 28, name: "Utilities (Electric, Gas, Water)" },
  { line: 29, name: "Wages (Employees)" },
  { line: 30, name: "Telephone / Fax / Lan Line" },
  { line: 31, name: "Shipping & Postage" },
  { line: 32, name: "Printing & Reproduction" },
  { line: 33, name: "Training and Education" },
];

export const ScheduleCFormModal: React.FC<ScheduleCFormModalProps> = ({
  computedRows,
  reconciliation,
  initialYear = "2025",
  isOpen,
  onClose,
}) => {
  const [selectedYear, setSelectedYear] = useState<string>(initialYear);
  useEffect(() => {
    if (isOpen && initialYear) {
      setSelectedYear(initialYear);
    }
  }, [isOpen, initialYear]);
  const [customIncomeMap, setCustomIncomeMap] = useState<Record<string, number>>(DEFAULT_1099_INCOME);
  const [businessName, setBusinessName] = useState<string>("Gilberto's Consulting Services");
  const [einOrSsn, setEinOrSsn] = useState<string>("***-**-1234");
  const [businessType, setBusinessType] = useState<string>("Professional Services");

  // Extract available years
  const availableYears = useMemo(() => {
    return ["2020", "2021", "2022", "2023", "2024", "2025", "2026"];
  }, []);

  // Filter rows by selected year
  const yearRows = useMemo(() => {
    return computedRows.filter((r) => {
      if (r.excluded) return false;
      if (!r.date) return selectedYear === "2025" || selectedYear === "2026";
      return r.date.startsWith(selectedYear);
    });
  }, [computedRows, selectedYear]);

  // Aggregate expenses into Schedule C line numbers (6 through 33)
  const lineTotals = useMemo(() => {
    const totals: Record<number, number> = {};
    SCHEDULE_C_EXPENSES.forEach((item) => {
      totals[item.line] = 0;
    });

    yearRows.forEach((r) => {
      const amt = r.converted_main_total !== null ? r.converted_main_total : r.code_calculated_total;
      const mapped = mapReceiptToScheduleCLine(r);
      totals[mapped.line] = (totals[mapped.line] || 0) + amt;
    });

    return totals;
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
              SnapTax Schedule C Tax Form Filler ({selectedYear})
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
                    Tax Year {yr} {DEFAULT_1099_INCOME[yr] ? `(1099: $${DEFAULT_1099_INCOME[yr].toLocaleString()})` : ""}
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
                <span className="font-medium">1. Gross Receipts or Sales (1099-Misc &amp; Other Income for {selectedYear})</span>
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
            <div className="bg-[#006EFF] text-white px-4 py-2 font-medium text-[14px] flex items-center justify-between">
              <span>Part II: Expenses (Auto-populated from {yearRows.length} scanned receipts for {selectedYear})</span>
              <span className="text-[12px] font-mono-badge bg-white/20 px-2 py-0.5 rounded text-white">
                Total Expenses: {formatCurrencyAmount(totalExpenses, reconciliation.mainCurrency)}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 divide-x divide-y md:divide-y-0 divide-[#006EFF]/15 bg-white">
              {/* Left Column: Lines 6-19 */}
              <div className="divide-y divide-[#006EFF]/10">
                {SCHEDULE_C_EXPENSES.slice(0, 14).map((item) => {
                  const amt = lineTotals[item.line] || 0;
                  return (
                    <div key={item.line} className="flex items-center justify-between px-4 py-2">
                      <span className="text-[12.5px]">
                        <strong className="font-mono">{item.line}.</strong> {item.name}
                      </span>
                      <span className="tabular-nums font-medium text-[13px]">
                        {amt > 0 ? formatCurrencyAmount(amt, reconciliation.mainCurrency) : "$0.00"}
                      </span>
                    </div>
                  );
                })}
              </div>

              {/* Right Column: Lines 20-33 */}
              <div className="divide-y divide-[#006EFF]/10">
                {SCHEDULE_C_EXPENSES.slice(14, 28).map((item) => {
                  const amt = lineTotals[item.line] || 0;
                  return (
                    <div key={item.line} className="flex items-center justify-between px-4 py-2">
                      <span className="text-[12.5px]">
                        <strong className="font-mono">{item.line}.</strong> {item.name}
                      </span>
                      <span className="tabular-nums font-medium text-[13px]">
                        {amt > 0 ? formatCurrencyAmount(amt, reconciliation.mainCurrency) : "$0.00"}
                      </span>
                    </div>
                  );
                })}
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
