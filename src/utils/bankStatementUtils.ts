import type { BankStatementDoc, BankTransaction, ReceiptCategory, ReceiptRow } from "../types";
import { getScheduleCSectionInfo, SCHEDULE_C_SECTIONS } from "./categorizer";

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export function formatMonthKeyLabel(monthKey: string): string {
  const m = monthKey.match(/^(\d{4})-(\d{2})$/);
  if (!m) return monthKey || "Unknown Month";
  const year = m[1];
  const monthIdx = Number.parseInt(m[2], 10) - 1;
  return `${MONTH_NAMES[monthIdx] || m[2]} ${year}`;
}

export function formatUsd(amount: number): string {
  return amount.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function isBankTxDeductibleExpense(tx: BankTransaction): boolean {
  return (
    tx.includedInScheduleC &&
    tx.direction === "debit" &&
    tx.kind !== "deposit" &&
    tx.kind !== "refund"
  );
}

export interface BankYearSummary {
  year: string;
  depositsTotal: number;
  depositsCount: number;
  refundsTotal: number;
  refundsCount: number;
  deductibleExpensesTotal: number;
  deductibleExpensesCount: number;
  excludedTotal: number;
  excludedCount: number;
  checksCount: number;
  checksTotal: number;
  needsReviewCount: number;
  verifiedCount: number;
  matchedReceiptsCount: number;
  netCashFlow: number;
  categoryTotals: Record<ReceiptCategory, number>;
  scheduleCLineTotals: Array<{
    line: number;
    label: string;
    total: number;
    count: number;
    transactions: BankTransaction[];
  }>;
}

export function computeBankSummary(transactions: BankTransaction[], yearLabel = "All"): BankYearSummary {
  let depositsTotal = 0;
  let depositsCount = 0;
  let refundsTotal = 0;
  let refundsCount = 0;
  let deductibleExpensesTotal = 0;
  let deductibleExpensesCount = 0;
  let excludedTotal = 0;
  let excludedCount = 0;
  let checksCount = 0;
  let checksTotal = 0;
  let needsReviewCount = 0;
  let verifiedCount = 0;
  let matchedReceiptsCount = 0;

  const categoryTotals: Record<ReceiptCategory, number> = {
    Meals: 0,
    "Fuel & Auto": 0,
    Travel: 0,
    Lodging: 0,
    "Supplies & Tools": 0,
    "Office & Utilities": 0,
    Other: 0,
  };

  const lineMap = new Map<number, { total: number; transactions: BankTransaction[] }>();
  for (const s of SCHEDULE_C_SECTIONS) {
    lineMap.set(s.line, { total: 0, transactions: [] });
  }

  for (const tx of transactions) {
    if (tx.needsReview && !tx.verified) needsReviewCount += 1;
    if (tx.verified) verifiedCount += 1;
    if (tx.matchedReceiptRowId) matchedReceiptsCount += 1;
    if (tx.kind === "check") {
      checksCount += 1;
      checksTotal += tx.amount;
    }

    if (tx.kind === "deposit" && tx.includedInScheduleC) {
      depositsTotal += tx.amount;
      depositsCount += 1;
      continue;
    }
    if (tx.kind === "refund" && tx.includedInScheduleC) {
      refundsTotal += tx.amount;
      refundsCount += 1;
      continue;
    }
    if (tx.direction === "credit") {
      if (!tx.includedInScheduleC) {
        excludedCount += 1;
      }
      continue;
    }

    if (!tx.includedInScheduleC) {
      excludedTotal += tx.amount;
      excludedCount += 1;
      continue;
    }

    deductibleExpensesTotal += tx.amount;
    deductibleExpensesCount += 1;
    categoryTotals[tx.category] = (categoryTotals[tx.category] || 0) + tx.amount;

    const bucket = lineMap.get(tx.scheduleCLine) || { total: 0, transactions: [] };
    bucket.total += tx.amount;
    bucket.transactions.push(tx);
    lineMap.set(tx.scheduleCLine, bucket);
  }

  const round = (n: number) => Math.round(n * 100) / 100;
  const scheduleCLineTotals = SCHEDULE_C_SECTIONS.map((s) => {
    const b = lineMap.get(s.line);
    return {
      line: s.line,
      label: s.name,
      total: round(b?.total || 0),
      count: b?.transactions.length || 0,
      transactions: b?.transactions || [],
    };
  }).filter((item) => item.count > 0);

  return {
    year: yearLabel,
    depositsTotal: round(depositsTotal),
    depositsCount,
    refundsTotal: round(refundsTotal),
    refundsCount,
    deductibleExpensesTotal: round(deductibleExpensesTotal),
    deductibleExpensesCount,
    excludedTotal: round(excludedTotal),
    excludedCount,
    checksCount,
    checksTotal: round(checksTotal),
    needsReviewCount,
    verifiedCount,
    matchedReceiptsCount,
    netCashFlow: round(depositsTotal - refundsTotal - deductibleExpensesTotal),
    categoryTotals: {
      Meals: round(categoryTotals.Meals),
      "Fuel & Auto": round(categoryTotals["Fuel & Auto"]),
      Travel: round(categoryTotals.Travel),
      Lodging: round(categoryTotals.Lodging),
      "Supplies & Tools": round(categoryTotals["Supplies & Tools"]),
      "Office & Utilities": round(categoryTotals["Office & Utilities"]),
      Other: round(categoryTotals.Other),
    },
    scheduleCLineTotals,
  };
}

/**
 * Links bank transactions to matching active receipt rows (same USD amount within $0.01 and date within 3 days).
 * Does not mutate receipt rows; returns updated transaction matchedReceiptRowId values only when changed.
 */
export function matchBankTransactionsToReceipts(
  transactions: BankTransaction[],
  receiptRows: ReceiptRow[]
): { transactions: BankTransaction[]; changedCount: number } {
  const activeReceipts = receiptRows.filter(
    (r) => !r.excluded && (r.final_total ?? r.printed_total ?? 0) > 0 && r.date
  );
  if (activeReceipts.length === 0) {
    let changed = 0;
    const cleared = transactions.map((tx) => {
      if (tx.matchedReceiptRowId) {
        changed += 1;
        return { ...tx, matchedReceiptRowId: null };
      }
      return tx;
    });
    return { transactions: cleared, changedCount: changed };
  }

  const usedReceiptIds = new Set<string>();
  let changedCount = 0;

  const parseDayMs = (d: string | null | undefined): number | null => {
    if (!d) return null;
    const m = d.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  };

  const next = transactions.map((tx) => {
    if (tx.direction !== "debit") return tx;
    const txMs = parseDayMs(tx.date);
    if (txMs === null) return tx;

    let bestMatchId: string | null = null;
    let bestDayDiff = Infinity;

    for (const r of activeReceipts) {
      if (usedReceiptIds.has(r.id)) continue;
      const rTotal = Number(r.final_total ?? r.printed_total ?? 0);
      if (Math.abs(rTotal - tx.amount) > 0.015) continue;
      const rMs = parseDayMs(r.date);
      if (rMs === null) continue;
      const dayDiff = Math.abs(txMs - rMs) / 86_400_000;
      if (dayDiff <= 3 && dayDiff < bestDayDiff) {
        bestDayDiff = dayDiff;
        bestMatchId = r.id;
      }
    }

    if (bestMatchId) {
      usedReceiptIds.add(bestMatchId);
    }

    if (tx.matchedReceiptRowId !== bestMatchId) {
      changedCount += 1;
      return { ...tx, matchedReceiptRowId: bestMatchId };
    }
    return tx;
  });

  return { transactions: next, changedCount };
}

function csvCell(val: string | number | boolean | null | undefined): string {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildBankAuditCsv(params: {
  transactions: BankTransaction[];
  statements: BankStatementDoc[];
  yearLabel: string;
}): string {
  const stmtMap = new Map(params.statements.map((s) => [s.id, s]));
  const headers = [
    "Tax Year",
    "Month",
    "Date",
    "Check #",
    "Type",
    "Vendor / Payee",
    "Raw Bank Statement Description",
    "Direction",
    "Amount (USD)",
    "Included in Schedule C",
    "Category",
    "Schedule C Line",
    "Schedule C Section",
    "Verification Status",
    "Receipt Matched",
    "Running Balance (USD)",
    "Bank",
    "Account (Last 4)",
    "Source Statement File",
    "Page #",
    "Audit Notes / Checkbook Memo",
  ];

  const sorted = [...params.transactions].sort((a, b) => {
    const da = a.date || "9999-99-99";
    const db = b.date || "9999-99-99";
    if (da !== db) return da.localeCompare(db);
    return a.pageNumber - b.pageNumber;
  });

  const rows = sorted.map((tx) => {
    const stmt = stmtMap.get(tx.statementId);
    const lineInfo = getScheduleCSectionInfo(tx.scheduleCLine);
    const status = tx.verified
      ? "Verified"
      : tx.needsReview
        ? "Needs Review"
        : "Auto-Classified";
    const schedLine =
      tx.kind === "deposit"
        ? "Part I - Line 1 (Gross Receipts)"
        : tx.kind === "refund"
          ? "Part I - Line 2 (Returns & Allowances)"
          : tx.includedInScheduleC
            ? `Line ${tx.scheduleCLine}`
            : "Excluded";
    const schedLabel =
      tx.kind === "deposit"
        ? "Gross Receipts / Deposits"
        : tx.kind === "refund"
          ? "Returns & Refunds"
          : tx.includedInScheduleC
            ? lineInfo.name
            : tx.kind === "transfer"
              ? "Transfer / Card Payment (Excluded)"
              : tx.kind === "personal"
                ? "Personal / Non-Deductible (Excluded)"
                : "Manually Excluded";

    return [
      tx.year,
      tx.monthKey,
      tx.date || "",
      tx.checkNumber || "",
      tx.kind,
      tx.merchant,
      tx.rawDescription,
      tx.direction,
      tx.direction === "debit" ? -tx.amount : tx.amount,
      tx.includedInScheduleC ? "Yes" : "No",
      tx.category,
      schedLine,
      schedLabel,
      status,
      tx.matchedReceiptRowId ? "Yes" : "No",
      tx.runningBalance !== null ? tx.runningBalance.toFixed(2) : "",
      stmt?.bankName || "",
      stmt?.accountNumberLast4 || "",
      tx.statementFileName,
      tx.pageNumber,
      tx.note || tx.reviewReason || "",
    ]
      .map(csvCell)
      .join(",");
  });

  return [headers.map(csvCell).join(","), ...rows].join("\n");
}

export function triggerCsvDownload(csv: string, filename: string): void {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
