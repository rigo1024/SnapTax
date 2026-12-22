import type {
  BankStatementDoc,
  BankTransaction,
  CheckAmountRule,
  Contractor1099Expense,
  ReceiptCategory,
  ReceiptRow,
} from "../types";
import {
  classifyBankTransaction,
  extractBankReferenceDetails,
  getScheduleCSectionInfo,
  inferBankTxDirection,
  normalizeVendorKey,
  SCHEDULE_C_SECTIONS,
  type VendorCategoryRuleMap,
} from "./categorizer";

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

export function toAmountCents(amount: number): number {
  return Math.round(Math.abs(amount) * 100);
}

export function isBankTxDeductibleExpense(tx: BankTransaction): boolean {
  return (
    tx.includedInScheduleC &&
    tx.direction === "debit" &&
    tx.kind !== "deposit" &&
    tx.kind !== "refund"
  );
}

/**
 * Generic check labels like "Check #2159", "Check Cleared (Unnumbered)", or rule-tagged
 * checks like "Office Rent (Check #2163)" should NOT be grouped as the same merchant —
 * recurring checks should be managed by exact dollar amount in Check Amount Rules.
 */
export function isGenericCheckMerchantLabel(merchant: string | null | undefined): boolean {
  const m = (merchant || "").trim();
  if (!m) return true;
  if (/^check(?:\s*(?:cleared|#\s*\d+|unnumbered|\(unnumbered\)))?$/i.test(m)) return true;
  if (/^check\s*(?:cleared|#\s*\d+|unnumbered|\(unnumbered\))/i.test(m)) return true;
  if (/\(\s*check\s*#\s*\d+\s*\)\s*$/i.test(m)) return true;
  return false;
}

export function isCheckBankTx(tx: Pick<BankTransaction, "kind" | "checkNumber" | "merchant">): boolean {
  return tx.kind === "check" || Boolean(tx.checkNumber) || isGenericCheckMerchantLabel(tx.merchant);
}

export function matchesBankMerchant(
  tx: BankTransaction,
  targetMerchant: string,
  customMatchText?: string
): boolean {
  const trimmedCustom = (customMatchText || "").trim();
  if (trimmedCustom.length >= 3) {
    // Prevent check-number labels like "Office Rent (Check #2163)" from matching all checks
    if (isGenericCheckMerchantLabel(trimmedCustom)) {
      return tx.merchant.trim().toLowerCase() === trimmedCustom.toLowerCase();
    }
    const q = trimmedCustom.toLowerCase();
    if (tx.merchant.toLowerCase().includes(q)) return true;
    if (tx.rawDescription.toLowerCase().includes(q)) return true;
    const targetNorm = normalizeVendorKey(trimmedCustom);
    if (
      targetNorm.length >= 3 &&
      !isGenericCheckMerchantLabel(tx.merchant) &&
      normalizeVendorKey(tx.merchant) === targetNorm
    ) {
      return true;
    }
    return false;
  }

  if (isGenericCheckMerchantLabel(targetMerchant) || isGenericCheckMerchantLabel(tx.merchant)) {
    return false;
  }
  const key = normalizeVendorKey(targetMerchant);
  if (!key || key.length < 2) return false;
  return normalizeVendorKey(tx.merchant) === key;
}

export function findMatchingBankTransactionsByMerchant(
  transactions: BankTransaction[],
  targetMerchant: string,
  customMatchText?: string
): BankTransaction[] {
  return transactions.filter((tx) => {
    if (tx.kind === "deposit" || tx.kind === "refund") return false;
    return matchesBankMerchant(tx, targetMerchant, customMatchText);
  });
}

export interface NeedsReviewMerchantGroup {
  vendorKey: string;
  merchant: string;
  count: number;
  totalAllCount: number;
  totalAmount: number;
  sampleRaw: string;
  defaultCategory: ReceiptCategory;
  defaultScheduleCLine: number;
  defaultIncluded: boolean;
  txIds: string[];
}

export function groupNeedsReviewByMerchant(
  needsReviewTxs: BankTransaction[],
  allTxs: BankTransaction[]
): { groups: NeedsReviewMerchantGroup[]; genericCheckCount: number } {
  const allCountByKey = new Map<string, number>();
  for (const tx of allTxs) {
    if (tx.kind === "deposit" || tx.kind === "refund") continue;
    if (isGenericCheckMerchantLabel(tx.merchant)) continue;
    const key = normalizeVendorKey(tx.merchant);
    if (!key || key.length < 2) continue;
    allCountByKey.set(key, (allCountByKey.get(key) || 0) + 1);
  }

  const map = new Map<string, NeedsReviewMerchantGroup>();
  let genericCheckCount = 0;

  for (const tx of needsReviewTxs) {
    if (tx.kind === "deposit" || tx.kind === "refund") continue;
    if (isGenericCheckMerchantLabel(tx.merchant) || (tx.kind === "check" && !tx.merchant.replace(/^check.*$/i, "").trim())) {
      genericCheckCount += 1;
      continue;
    }
    const key = normalizeVendorKey(tx.merchant);
    if (!key || key.length < 2) {
      genericCheckCount += 1;
      continue;
    }
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
      existing.totalAmount = Math.round((existing.totalAmount + tx.amount) * 100) / 100;
      existing.txIds.push(tx.id);
    } else {
      map.set(key, {
        vendorKey: key,
        merchant: tx.merchant,
        count: 1,
        totalAllCount: allCountByKey.get(key) || 1,
        totalAmount: Math.round(tx.amount * 100) / 100,
        sampleRaw: tx.rawDescription,
        defaultCategory: tx.category,
        defaultScheduleCLine: tx.scheduleCLine,
        defaultIncluded: tx.includedInScheduleC,
        txIds: [tx.id],
      });
    }
  }

  const groups = Array.from(map.values()).sort(
    (a, b) =>
      b.totalAllCount - a.totalAllCount ||
      b.count - a.count ||
      b.totalAmount - a.totalAmount
  );

  return { groups, genericCheckCount };
}

export function isLikelyMisreadDebit(tx: BankTransaction): boolean {
  if (tx.direction !== "credit") return false;
  return inferBankTxDirection(tx.rawDescription, tx.direction, tx.checkNumber) === "debit";
}

export function countMiscategorizedDebits(transactions: BankTransaction[]): number {
  let count = 0;
  for (const tx of transactions) {
    if (isLikelyMisreadDebit(tx)) count += 1;
  }
  return count;
}

export function applyCheckAmountRuleToTx(
  tx: BankTransaction,
  rule: CheckAmountRule
): BankTransaction {
  if (tx.direction !== "debit") return tx;
  if (toAmountCents(tx.amount) !== rule.amountCents) return tx;
  const isCheck = tx.kind === "check" || Boolean(tx.checkNumber) || /\bcheck\s+cleared\b/i.test(tx.rawDescription);
  if (rule.matchType === "check_only" && !isCheck) return tx;

  const merchantLabel = isCheck && tx.checkNumber
    ? `${rule.label} (Check #${tx.checkNumber})`
    : rule.label;

  return {
    ...tx,
    merchant: merchantLabel,
    category: rule.category,
    scheduleCLine: rule.scheduleCLine,
    includedInScheduleC: rule.includedInScheduleC,
    needsReview: false,
    reviewReason: null,
    note: tx.note?.trim()
      ? tx.note
      : `Auto-identified via $${(rule.amountCents / 100).toFixed(2)} rule (${rule.label})`,
    updatedAt: Date.now(),
  };
}

export function applyCheckAmountRules(
  transactions: BankTransaction[],
  rules: CheckAmountRule[]
): { transactions: BankTransaction[]; changedCount: number } {
  if (!rules || rules.length === 0) {
    return { transactions, changedCount: 0 };
  }
  const byAmount = new Map<number, CheckAmountRule>();
  for (const r of rules) {
    if (r && Number.isFinite(r.amountCents) && r.amountCents > 0) {
      byAmount.set(r.amountCents, r);
    }
  }

  let changedCount = 0;
  const next = transactions.map((tx) => {
    if (tx.direction !== "debit") return tx;
    const rule = byAmount.get(toAmountCents(tx.amount));
    if (!rule) return tx;
    const updated = applyCheckAmountRuleToTx(tx, rule);
    const changed =
      updated.merchant !== tx.merchant ||
      updated.category !== tx.category ||
      updated.scheduleCLine !== tx.scheduleCLine ||
      updated.includedInScheduleC !== tx.includedInScheduleC ||
      updated.needsReview !== tx.needsReview ||
      updated.reviewReason !== tx.reviewReason;
    if (changed) {
      changedCount += 1;
      return updated;
    }
    return tx;
  });

  return { transactions: next, changedCount };
}

/**
 * Automatically repairs any previously saved bank transactions that were misclassified
 * as deposits/credits (`+$`) despite containing clear debit/withdrawal/POS descriptions,
 * and reapplies any user-defined check amount rules.
 */
export function repairMiscategorizedBankTransactions(
  transactions: BankTransaction[],
  checkAmountRules: CheckAmountRule[] = [],
  customRules?: VendorCategoryRuleMap
): {
  transactions: BankTransaction[];
  repairedCount: number;
  ruleAppliedCount: number;
  changedIds: Set<string>;
} {
  let repairedCount = 0;
  const changedIds = new Set<string>();
  const now = Date.now();

  const fixed = transactions.map((tx) => {
    const inferredDir = inferBankTxDirection(
      tx.rawDescription,
      tx.direction,
      tx.checkNumber
    );
    if (inferredDir === "debit" && tx.direction === "credit") {
      repairedCount += 1;
      changedIds.add(tx.id);
      const classified = classifyBankTransaction({
        rawDescription: tx.rawDescription,
        direction: "debit",
        checkNumber: tx.checkNumber,
        customRules,
      });
      const refs = extractBankReferenceDetails(tx.rawDescription);
      return {
        ...tx,
        direction: "debit" as const,
        referenceNumber: tx.referenceNumber ?? refs.referenceNumber,
        transactionNumber: tx.transactionNumber ?? refs.transactionNumber,
        merchant: classified.merchant,
        kind: classified.kind,
        category: classified.category,
        scheduleCLine: classified.scheduleCLine,
        includedInScheduleC: classified.includedInScheduleC,
        needsReview: classified.needsReview,
        reviewReason: classified.reviewReason,
        updatedAt: Math.max(now, (tx.updatedAt || 0) + 1),
      };
    }
    if (tx.referenceNumber === undefined || tx.transactionNumber === undefined) {
      const refs = extractBankReferenceDetails(tx.rawDescription);
      const nextRef = tx.referenceNumber === undefined ? refs.referenceNumber : tx.referenceNumber;
      const nextTxn = tx.transactionNumber === undefined ? refs.transactionNumber : tx.transactionNumber;
      if (nextRef !== tx.referenceNumber || nextTxn !== tx.transactionNumber) {
        return {
          ...tx,
          referenceNumber: nextRef,
          transactionNumber: nextTxn,
        };
      }
    }
    return tx;
  });

  let ruleAppliedCount = 0;
  const byAmount = new Map<number, CheckAmountRule>();
  for (const r of checkAmountRules) {
    if (r && Number.isFinite(r.amountCents) && r.amountCents > 0) {
      byAmount.set(r.amountCents, r);
    }
  }

  const finalTxs =
    byAmount.size === 0
      ? fixed
      : fixed.map((tx) => {
          if (tx.direction !== "debit") return tx;
          const rule = byAmount.get(toAmountCents(tx.amount));
          if (!rule) return tx;
          const updated = applyCheckAmountRuleToTx(tx, rule);
          const changed =
            updated.merchant !== tx.merchant ||
            updated.category !== tx.category ||
            updated.scheduleCLine !== tx.scheduleCLine ||
            updated.includedInScheduleC !== tx.includedInScheduleC ||
            updated.needsReview !== tx.needsReview;
          if (changed) {
            ruleAppliedCount += 1;
            changedIds.add(tx.id);
            return {
              ...updated,
              updatedAt: Math.max(now, (tx.updatedAt || 0) + 1),
            };
          }
          return tx;
        });

  return {
    transactions: finalTxs,
    repairedCount,
    ruleAppliedCount,
    changedIds,
  };
}

export interface RecurringCheckAmountGroup {
  amountCents: number;
  amount: number;
  count: number;
  sampleCheckNumbers: string[];
  currentLabels: string[];
  existingRule?: CheckAmountRule;
}

export function getRecurringCheckAmounts(
  transactions: BankTransaction[],
  rules: CheckAmountRule[] = []
): RecurringCheckAmountGroup[] {
  const ruleByCents = new Map(rules.map((r) => [r.amountCents, r]));
  const groups = new Map<
    number,
    { count: number; checks: Set<string>; labels: Set<string> }
  >();

  for (const tx of transactions) {
    const isCheck =
      tx.direction === "debit" &&
      (tx.kind === "check" ||
        Boolean(tx.checkNumber) ||
        /\bcheck\s+cleared\b/i.test(tx.rawDescription));
    if (!isCheck) continue;

    const cents = toAmountCents(tx.amount);
    if (cents <= 0) continue;

    let entry = groups.get(cents);
    if (!entry) {
      entry = { count: 0, checks: new Set(), labels: new Set() };
      groups.set(cents, entry);
    }
    entry.count += 1;
    if (tx.checkNumber && entry.checks.size < 6) {
      entry.checks.add(`#${tx.checkNumber}`);
    }
    if (tx.merchant && entry.labels.size < 3) {
      entry.labels.add(tx.merchant);
    }
  }

  return Array.from(groups.entries())
    .map(([amountCents, data]) => ({
      amountCents,
      amount: amountCents / 100,
      count: data.count,
      sampleCheckNumbers: Array.from(data.checks),
      currentLabels: Array.from(data.labels),
      existingRule: ruleByCents.get(amountCents),
    }))
    .sort((a, b) => b.count - a.count || b.amountCents - a.amountCents);
}

export interface BankYearSummary {
  year: string;
  depositsTotal: number;
  depositsCount: number;
  refundsTotal: number;
  refundsCount: number;
  deductibleExpensesTotal: number;
  deductibleExpensesCount: number;
  contractor1099Total: number;
  contractor1099Count: number;
  totalDeductionsWith1099: number;
  excludedTotal: number;
  excludedCount: number;
  checksCount: number;
  checksTotal: number;
  needsReviewCount: number;
  verifiedCount: number;
  matchedReceiptsCount: number;
  misreadDebitsCount: number;
  netCashFlow: number;
  categoryTotals: Record<ReceiptCategory, number>;
  scheduleCLineTotals: Array<{
    line: number;
    label: string;
    total: number;
    count: number;
    transactions: BankTransaction[];
    contractors: Contractor1099Expense[];
  }>;
}

export function computeBankSummary(
  transactions: BankTransaction[],
  yearLabel = "All",
  contractor1099Expenses: Contractor1099Expense[] = []
): BankYearSummary {
  let depositsTotal = 0;
  let depositsCount = 0;
  let refundsTotal = 0;
  let refundsCount = 0;
  let deductibleExpensesTotal = 0;
  let deductibleExpensesCount = 0;
  let contractor1099Total = 0;
  let contractor1099Count = 0;
  let excludedTotal = 0;
  let excludedCount = 0;
  let checksCount = 0;
  let checksTotal = 0;
  let needsReviewCount = 0;
  let verifiedCount = 0;
  let matchedReceiptsCount = 0;
  let misreadDebitsCount = 0;

  const categoryTotals: Record<ReceiptCategory, number> = {
    Meals: 0,
    "Fuel & Auto": 0,
    Travel: 0,
    Lodging: 0,
    "Supplies & Tools": 0,
    "Office & Utilities": 0,
    Other: 0,
  };

  const lineMap = new Map<
    number,
    {
      total: number;
      transactions: BankTransaction[];
      contractors: Contractor1099Expense[];
    }
  >();
  for (const s of SCHEDULE_C_SECTIONS) {
    lineMap.set(s.line, { total: 0, transactions: [], contractors: [] });
  }

  for (const tx of transactions) {
    if (isLikelyMisreadDebit(tx)) misreadDebitsCount += 1;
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

    const bucket = lineMap.get(tx.scheduleCLine) || {
      total: 0,
      transactions: [],
      contractors: [],
    };
    bucket.total += tx.amount;
    bucket.transactions.push(tx);
    lineMap.set(tx.scheduleCLine, bucket);
  }

  for (const c of contractor1099Expenses) {
    if (!c.includedInScheduleC || c.amount <= 0) continue;
    contractor1099Total += c.amount;
    contractor1099Count += 1;
    categoryTotals.Other = (categoryTotals.Other || 0) + c.amount;
    const line = c.scheduleCLine || 10;
    const bucket = lineMap.get(line) || {
      total: 0,
      transactions: [],
      contractors: [],
    };
    bucket.total += c.amount;
    bucket.contractors.push(c);
    lineMap.set(line, bucket);
  }

  const round = (n: number) => Math.round(n * 100) / 100;
  const totalDeductionsWith1099 = round(deductibleExpensesTotal + contractor1099Total);
  const scheduleCLineTotals = SCHEDULE_C_SECTIONS.map((s) => {
    const b = lineMap.get(s.line);
    return {
      line: s.line,
      label: s.name,
      total: round(b?.total || 0),
      count: (b?.transactions.length || 0) + (b?.contractors.length || 0),
      transactions: b?.transactions || [],
      contractors: b?.contractors || [],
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
    contractor1099Total: round(contractor1099Total),
    contractor1099Count,
    totalDeductionsWith1099,
    excludedTotal: round(excludedTotal),
    excludedCount,
    checksCount,
    checksTotal: round(checksTotal),
    needsReviewCount,
    verifiedCount,
    matchedReceiptsCount,
    misreadDebitsCount,
    netCashFlow: round(depositsTotal - refundsTotal - totalDeductionsWith1099),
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
  contractor1099Expenses?: Contractor1099Expense[];
  yearLabel: string;
}): string {
  const stmtMap = new Map(params.statements.map((s) => [s.id, s]));
  const headers = [
    "Statement ID",
    "Tax Year",
    "Month",
    "Date",
    "Check #",
    "Reference #",
    "Transaction / Trace #",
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
    "Account Name",
    "Account (Last 4)",
    "Statement Period",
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
    const fallbackRefs =
      tx.referenceNumber || tx.transactionNumber
        ? null
        : extractBankReferenceDetails(tx.rawDescription);
    const refNumber = tx.referenceNumber || fallbackRefs?.referenceNumber || "";
    const txnNumber = tx.transactionNumber || fallbackRefs?.transactionNumber || "";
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
    const stmtPeriod =
      stmt?.statementStart && stmt?.statementEnd
        ? `${stmt.statementStart} to ${stmt.statementEnd}`
        : stmt?.statementMonth || "";

    return [
      tx.statementId,
      tx.year,
      tx.monthKey,
      tx.date || "",
      tx.checkNumber || "",
      refNumber,
      txnNumber,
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
      stmt?.accountName || "",
      stmt?.accountNumberLast4 || "",
      stmtPeriod,
      tx.statementFileName,
      tx.pageNumber,
      tx.note || tx.reviewReason || "",
    ]
      .map(csvCell)
      .join(",");
  });

  const contractorRows = (params.contractor1099Expenses || []).map((c) => {
    const lineInfo = getScheduleCSectionInfo(c.scheduleCLine || 10);
    return [
      "1099-MANUAL",
      c.year,
      `${c.year}-12`,
      `${c.year}-12-31`,
      "",
      "",
      "",
      "1099-NEC",
      c.contractorName,
      `${c.roleOrService || "1099 Contractor"}${c.tinLast4 ? ` (TIN ****${c.tinLast4})` : ""}`,
      "debit",
      -Math.abs(c.amount),
      c.includedInScheduleC ? "Yes" : "No",
      "Other",
      c.includedInScheduleC ? `Line ${c.scheduleCLine || 10}` : "Excluded",
      c.includedInScheduleC ? lineInfo.name : "Excluded 1099",
      c.verified ? "Verified" : "Manual Entry",
      "N/A",
      "",
      "1099 Entry",
      "Non-Employee Compensation",
      c.tinLast4 || "",
      `Tax Year ${c.year}`,
      "1099 Contractors Log",
      "",
      c.notes || (c.amount >= 600 ? "Form 1099-NEC required ($600+)" : ""),
    ]
      .map(csvCell)
      .join(",");
  });

  return [headers.map(csvCell).join(","), ...rows, ...contractorRows].join("\n");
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
