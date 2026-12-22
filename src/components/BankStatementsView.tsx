import React, { useMemo, useRef, useState } from "react";
import type {
  BankStatementDoc,
  BankTransaction,
  CheckAmountRule,
  Contractor1099Expense,
  ReceiptCategory,
  ReceiptRow,
} from "../types";
import {
  ALL_RECEIPT_CATEGORIES,
  SCHEDULE_C_SECTIONS,
  extractBankReferenceDetails,
  getScheduleCSectionInfo,
  normalizeVendorKey,
} from "../utils/categorizer";
import {
  buildBankAuditCsv,
  computeBankSummary,
  findMatchingBankTransactionsByMerchant,
  formatMonthKeyLabel,
  formatUsd,
  getRecurringCheckAmounts,
  groupNeedsReviewByMerchant,
  isCheckBankTx,
  isGenericCheckMerchantLabel,
  isLikelyMisreadDebit,
  matchesBankMerchant,
  toAmountCents,
  triggerCsvDownload,
} from "../utils/bankStatementUtils";

export type BankViewMode =
  | "master"
  | "monthly"
  | "categories"
  | "check_rules"
  | "contractors"
  | "statements";

export type BankFilterMode =
  | "deductions"
  | "all"
  | "needs_review"
  | "checks"
  | "deposits"
  | "refunds"
  | "excluded"
  | "matched";

export interface DbSyncStatus {
  userEmail: string | null;
  status: "idle" | "syncing" | "synced" | "error";
  message: string | null;
  lastSyncedAt: number | null;
}

interface BankStatementsViewProps {
  statements: BankStatementDoc[];
  transactions: BankTransaction[];
  receiptRows: ReceiptRow[];
  checkAmountRules?: CheckAmountRule[];
  contractor1099Expenses?: Contractor1099Expense[];
  dbSync?: DbSyncStatus;
  onSignInDbSync?: () => Promise<void>;
  onManualDbSync?: () => Promise<void>;
  onRepairMisreadDebits?: () => void;
  onUpsertCheckAmountRule?: (rule: Omit<CheckAmountRule, "id" | "updatedAt"> & { id?: string }) => void;
  onDeleteCheckAmountRule?: (ruleId: string) => void;
  onApplyAllCheckRules?: () => void;
  onUpsertContractor1099?: (
    entry: Omit<Contractor1099Expense, "id" | "updatedAt"> & { id?: string }
  ) => void;
  onDeleteContractor1099?: (entryId: string) => void;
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
    options?: {
      learnVendorRule?: boolean;
      applyToMatchingMerchants?: boolean;
      merchantMatchText?: string;
      clearNeedsReview?: boolean;
    }
  ) => void;
  onBulkUpdateTransactions: (
    txIds: string[],
    patch: Partial<BankTransaction>,
    options?: {
      learnVendorRule?: boolean;
      applyToMatchingMerchants?: boolean;
      merchantMatchText?: string;
      clearNeedsReview?: boolean;
    }
  ) => void;
  onDeleteStatement: (statementId: string) => void;
  onDeleteStatements?: (statementIds: string[]) => void;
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
  checkAmountRules = [],
  contractor1099Expenses = [],
  dbSync,
  onSignInDbSync,
  onManualDbSync,
  onRepairMisreadDebits,
  onUpsertCheckAmountRule,
  onDeleteCheckAmountRule,
  onApplyAllCheckRules,
  onUpsertContractor1099,
  onDeleteContractor1099,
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
  onDeleteStatements,
  onOpenScheduleC,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const ruleFormRef = useRef<HTMLFormElement | null>(null);
  const ruleLabelInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [selectedYear, setSelectedYear] = useState<string>("all");
  const [viewMode, setViewMode] = useState<BankViewMode>("master");
  // Default to Deductions Only so credits/deposits don't mix into deductions unless requested
  const [filterMode, setFilterMode] = useState<BankFilterMode>("deductions");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({});
  const [expandedCategoryLines, setExpandedCategoryLines] = useState<Record<number, boolean>>({});
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectedStmtIds, setSelectedStmtIds] = useState<Set<string>>(new Set());
  const [confirmBulkDeleteStmts, setConfirmBulkDeleteStmts] = useState(false);
  const [bulkCategory, setBulkCategory] = useState<ReceiptCategory | "">("");
  const [bulkLine, setBulkLine] = useState<string>("");
  const [bulkIncluded, setBulkIncluded] = useState<"" | "include" | "exclude">("");
  const [bulkApplyToMerchant, setBulkApplyToMerchant] = useState<boolean>(true);
  const [merchantActionNotice, setMerchantActionNotice] = useState<string | null>(null);
  const [bulkBarError, setBulkBarError] = useState<string | null>(null);
  const [showReviewByMerchant, setShowReviewByMerchant] = useState<boolean>(false);
  const [merchantDrafts, setMerchantDrafts] = useState<
    Record<string, { category: ReceiptCategory; scheduleCLine: number; included: boolean }>
  >({});
  const [confirmDeleteStmtId, setConfirmDeleteStmtId] = useState<string | null>(null);
  const [activeTxId, setActiveTxId] = useState<string | null>(null);
  const [detailNoteDraft, setDetailNoteDraft] = useState<string>("");
  const [detailMerchantDraft, setDetailMerchantDraft] = useState<string>("");
  const [detailRefDraft, setDetailRefDraft] = useState<string>("");
  const [detailTxnDraft, setDetailTxnDraft] = useState<string>("");
  const [detailMatchTextDraft, setDetailMatchTextDraft] = useState<string>("");
  const [detailApplyVerify, setDetailApplyVerify] = useState<boolean>(false);

  // Check Amount Rule form state
  const [ruleEditingId, setRuleEditingId] = useState<string | null>(null);
  const [ruleAmountInput, setRuleAmountInput] = useState<string>("");
  const [ruleLabelInput, setRuleLabelInput] = useState<string>("");
  const [ruleCategoryInput, setRuleCategoryInput] = useState<ReceiptCategory>("Office & Utilities");
  const [ruleLineInput, setRuleLineInput] = useState<number>(21);
  const [ruleMatchType, setRuleMatchType] = useState<"check_only" | "any_debit">("check_only");
  const [ruleIncluded, setRuleIncluded] = useState<boolean>(true);
  const [ruleFormMsg, setRuleFormMsg] = useState<string | null>(null);

  // 1099 Contractor form state
  const defaultYearStr = String(new Date().getFullYear());
  const [cEditingId, setCEditingId] = useState<string | null>(null);
  const [cYear, setCYear] = useState<string>(defaultYearStr);
  const [cName, setCName] = useState<string>("");
  const [cRole, setCRole] = useState<string>("");
  const [cTinLast4, setCTinLast4] = useState<string>("");
  const [cAmount, setCAmount] = useState<string>("");
  const [cLine, setCLine] = useState<number>(10);
  const [cIncluded, setCIncluded] = useState<boolean>(true);
  const [cVerified, setCVerified] = useState<boolean>(true);
  const [cNotes, setCNotes] = useState<string>("");
  const [cFormMsg, setCFormMsg] = useState<string | null>(null);

  const availableYears = useMemo(() => {
    const yrs = new Set<string>();
    for (const s of statements) {
      if (s.statementYear && s.statementYear !== "Unknown") yrs.add(s.statementYear);
    }
    for (const t of transactions) {
      if (t.year && t.year !== "Unknown") yrs.add(t.year);
    }
    for (const c of contractor1099Expenses) {
      if (c.year && /^\d{4}$/.test(c.year)) yrs.add(c.year);
    }
    return Array.from(yrs).sort((a, b) => b.localeCompare(a));
  }, [statements, transactions, contractor1099Expenses]);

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

  const yearContractors = useMemo(() => {
    return contractor1099Expenses
      .filter((c) => (effectiveYear === "all" ? true : c.year === effectiveYear))
      .sort((a, b) => b.year.localeCompare(a.year) || a.contractorName.localeCompare(b.contractorName));
  }, [contractor1099Expenses, effectiveYear]);

  const summary = useMemo(
    () =>
      computeBankSummary(
        yearTransactions,
        effectiveYear === "all" ? "All Years" : effectiveYear,
        yearContractors
      ),
    [yearTransactions, effectiveYear, yearContractors]
  );

  const recurringChecks = useMemo(
    () => getRecurringCheckAmounts(transactions, checkAmountRules),
    [transactions, checkAmountRules]
  );

  const reconciledCount = useMemo(
    () => yearStatements.filter((s) => s.reconciles).length,
    [yearStatements]
  );

  const receiptById = useMemo(() => {
    return new Map(receiptRows.map((r) => [r.id, r]));
  }, [receiptRows]);

  const activeTx = useMemo(
    () => (activeTxId ? transactions.find((t) => t.id === activeTxId) || null : null),
    [activeTxId, transactions]
  );

  const statementYears = useMemo(() => {
    const yrs = new Set<string>();
    for (const s of statements) {
      yrs.add(s.statementYear || "Unknown");
    }
    return Array.from(yrs).sort((a, b) => {
      if (a === "Unknown") return 1;
      if (b === "Unknown") return -1;
      return b.localeCompare(a);
    });
  }, [statements]);

  const effectiveStmtYear =
    selectedYear !== "all" && statementYears.includes(selectedYear)
      ? selectedYear
      : effectiveYear;

  const filteredStatements = useMemo(() => {
    return statements
      .filter((s) =>
        effectiveStmtYear === "all"
          ? true
          : (s.statementYear || "Unknown") === effectiveStmtYear
      )
      .sort((a, b) =>
        (b.statementEnd || b.statementStart || b.statementMonth || "").localeCompare(
          a.statementEnd || a.statementStart || a.statementMonth || ""
        )
      );
  }, [statements, effectiveStmtYear]);

  const selectedStmtVisibleIds = useMemo(
    () => filteredStatements.map((s) => s.id).filter((id) => selectedStmtIds.has(id)),
    [filteredStatements, selectedStmtIds]
  );

  const selectedStmtTxCount = useMemo(() => {
    const idSet = new Set(selectedStmtVisibleIds);
    if (idSet.size === 0) return 0;
    return transactions.filter((t) => idSet.has(t.statementId)).length;
  }, [selectedStmtVisibleIds, transactions]);

  const toggleSelectStatement = (id: string) => {
    setConfirmBulkDeleteStmts(false);
    setSelectedStmtIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllFilteredStatements = () => {
    setConfirmBulkDeleteStmts(false);
    if (
      filteredStatements.length > 0 &&
      filteredStatements.every((s) => selectedStmtIds.has(s.id))
    ) {
      setSelectedStmtIds(new Set());
    } else {
      setSelectedStmtIds(new Set(filteredStatements.map((s) => s.id)));
    }
  };

  const handleConfirmBulkDeleteStatements = () => {
    if (selectedStmtVisibleIds.length === 0) return;
    const deletedSet = new Set(selectedStmtVisibleIds);
    if (activeTx && deletedSet.has(activeTx.statementId)) {
      setActiveTxId(null);
    }
    if (onDeleteStatements) {
      onDeleteStatements(selectedStmtVisibleIds);
    } else {
      selectedStmtVisibleIds.forEach((id) => onDeleteStatement(id));
    }
    setSelectedStmtIds(new Set());
    setConfirmBulkDeleteStmts(false);
  };

  const handleExportSingleStatementCsv = (stmt: BankStatementDoc) => {
    const rows = transactions.filter((t) => t.statementId === stmt.id);
    const safeName = stmt.fileName.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/\.pdf$/i, "");
    const csv = buildBankAuditCsv({
      transactions: rows,
      statements: [stmt],
      contractor1099Expenses: [],
      yearLabel: stmt.statementMonth || stmt.statementYear || "statement",
    });
    triggerCsvDownload(csv, `snaptax-irs-audit-${safeName}.csv`);
  };

  const openDetailForTx = (tx: BankTransaction) => {
    const fallbackRefs =
      tx.referenceNumber || tx.transactionNumber
        ? null
        : extractBankReferenceDetails(tx.rawDescription);
    setActiveTxId(tx.id);
    setDetailMerchantDraft(tx.merchant);
    setDetailNoteDraft(tx.note || "");
    setDetailRefDraft(tx.referenceNumber ?? fallbackRefs?.referenceNumber ?? "");
    setDetailTxnDraft(tx.transactionNumber ?? fallbackRefs?.transactionNumber ?? "");
    setDetailMatchTextDraft(isCheckBankTx(tx) ? "" : tx.merchant);
    setDetailApplyVerify(false);
  };

  const prefillCheckRuleFromTx = (tx: BankTransaction) => {
    const cents = toAmountCents(tx.amount);
    const existing = checkAmountRules.find((r) => r.amountCents === cents);
    setRuleEditingId(existing?.id || null);
    setRuleAmountInput((cents / 100).toFixed(2));
    setRuleLabelInput(
      existing?.label ||
        (tx.merchant && !/^Check\s+#/i.test(tx.merchant) && !/^Check Cleared/i.test(tx.merchant)
          ? tx.merchant
          : "Office Rent")
    );
    setRuleCategoryInput(existing?.category || (tx.category !== "Other" ? tx.category : "Office & Utilities"));
    setRuleLineInput(existing?.scheduleCLine || (tx.scheduleCLine !== 24 ? tx.scheduleCLine : 21));
    setRuleMatchType(
      existing?.matchType || (tx.kind === "check" || tx.checkNumber ? "check_only" : "any_debit")
    );
    setRuleIncluded(existing?.includedInScheduleC ?? true);
    setRuleFormMsg(null);
    setViewMode("check_rules");
  };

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
            return tx.kind === "check" || Boolean(tx.checkNumber);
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
        const fallbackRefs =
          tx.referenceNumber || tx.transactionNumber
            ? null
            : extractBankReferenceDetails(tx.rawDescription);
        const refStr = (tx.referenceNumber || fallbackRefs?.referenceNumber || "").toLowerCase();
        const txnStr = (tx.transactionNumber || fallbackRefs?.transactionNumber || "").toLowerCase();
        return (
          tx.merchant.toLowerCase().includes(q) ||
          tx.rawDescription.toLowerCase().includes(q) ||
          (tx.checkNumber && tx.checkNumber.toLowerCase().includes(q)) ||
          (refStr && refStr.includes(q)) ||
          (txnStr && txnStr.includes(q)) ||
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
      deductions: yearTransactions.filter((t) => t.includedInScheduleC && t.direction === "debit").length,
      all: yearTransactions.length,
      needs_review: yearTransactions.filter((t) => t.needsReview && !t.verified).length,
      checks: yearTransactions.filter((t) => t.kind === "check" || Boolean(t.checkNumber)).length,
      deposits: yearTransactions.filter((t) => t.kind === "deposit").length,
      refunds: yearTransactions.filter((t) => t.kind === "refund").length,
      excluded: yearTransactions.filter((t) => !t.includedInScheduleC || t.kind === "transfer" || t.kind === "personal").length,
      matched: yearTransactions.filter((t) => Boolean(t.matchedReceiptRowId)).length,
    };
  }, [yearTransactions]);

  const primaryBusinessName =
    yearStatements[0]?.businessName || statements[0]?.businessName || "";

  const toggleSelected = (id: string) => {
    setBulkBarError(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);

      // When exactly 1 non-deposit/non-refund row is selected, pre-fill the bulk bar dropdowns
      // so "Apply to All (N)" is immediately enabled and ready to use without silent clicks.
      if (next.size === 1) {
        const onlyId = Array.from(next)[0];
        const onlyTx = transactions.find((t) => t.id === onlyId);
        if (onlyTx && onlyTx.kind !== "deposit" && onlyTx.kind !== "refund") {
          setBulkCategory(onlyTx.category);
          setBulkLine(String(onlyTx.scheduleCLine));
          setBulkIncluded(onlyTx.includedInScheduleC ? "include" : "exclude");
        }
      } else if (next.size === 0) {
        setBulkCategory("");
        setBulkLine("");
        setBulkIncluded("");
      }
      return next;
    });
  };

  const selectedMerchantMatchInfo = useMemo(() => {
    if (selectedIds.size === 0) {
      return {
        merchantLabels: [] as string[],
        matchCount: 0,
        extraMatchCount: 0,
        reviewMatchCount: 0,
      };
    }
    const labelByKey = new Map<string, string>();
    for (const tx of transactions) {
      if (!selectedIds.has(tx.id)) continue;
      if (tx.kind === "deposit" || tx.kind === "refund") continue;
      if (isCheckBankTx(tx)) continue;
      const key = normalizeVendorKey(tx.merchant);
      if (key && key.length >= 2 && !labelByKey.has(key)) {
        labelByKey.set(key, tx.merchant);
      }
    }
    const merchantLabels = Array.from(labelByKey.values());
    if (merchantLabels.length === 0) {
      const reviewMatchCount = transactions.filter(
        (t) => selectedIds.has(t.id) && t.needsReview && !t.verified
      ).length;
      return { merchantLabels, matchCount: 0, extraMatchCount: 0, reviewMatchCount };
    }
    let matchCount = 0;
    let extraMatchCount = 0;
    let reviewMatchCount = 0;
    for (const tx of transactions) {
      if (tx.kind === "deposit" || tx.kind === "refund") continue;
      if (isCheckBankTx(tx)) continue;
      if (merchantLabels.some((m) => matchesBankMerchant(tx, m))) {
        matchCount += 1;
        if (!selectedIds.has(tx.id)) extraMatchCount += 1;
        if (tx.needsReview && !tx.verified) reviewMatchCount += 1;
      }
    }
    return { merchantLabels, matchCount, extraMatchCount, reviewMatchCount };
  }, [selectedIds, transactions]);

  const needsReviewMerchantData = useMemo(() => {
    const needsReviewTxs = yearTransactions.filter((t) => t.needsReview && !t.verified);
    return groupNeedsReviewByMerchant(needsReviewTxs, transactions);
  }, [yearTransactions, transactions]);

  const toggleSelectAllFiltered = () => {
    setBulkBarError(null);
    if (
      filteredTransactions.length > 0 &&
      filteredTransactions.every((t) => selectedIds.has(t.id))
    ) {
      setSelectedIds(new Set());
      setBulkCategory("");
      setBulkLine("");
      setBulkIncluded("");
    } else {
      const nextIds = new Set(filteredTransactions.map((t) => t.id));
      setSelectedIds(nextIds);
      if (nextIds.size === 1) {
        const onlyTx = filteredTransactions[0];
        if (onlyTx && onlyTx.kind !== "deposit" && onlyTx.kind !== "refund") {
          setBulkCategory(onlyTx.category);
          setBulkLine(String(onlyTx.scheduleCLine));
          setBulkIncluded(onlyTx.includedInScheduleC ? "include" : "exclude");
        }
      }
    }
  };

  const runBulkPatch = (
    patch: Partial<BankTransaction>,
    opts?: { clearNeedsReview?: boolean; label?: string }
  ) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBulkBarError(null);
    const applyWide =
      bulkApplyToMerchant && selectedMerchantMatchInfo.merchantLabels.length > 0;
    const finalPatch: Partial<BankTransaction> = opts?.clearNeedsReview
      ? { ...patch, needsReview: false, reviewReason: null }
      : patch;
    onBulkUpdateTransactions(ids, finalPatch, {
      applyToMatchingMerchants: applyWide,
      learnVendorRule:
        applyWide &&
        (finalPatch.category !== undefined || finalPatch.scheduleCLine !== undefined),
      clearNeedsReview: opts?.clearNeedsReview,
    });
    const affectedCount = applyWide
      ? Math.max(selectedIds.size, selectedMerchantMatchInfo.matchCount)
      : selectedIds.size;
    const clearedReviewCount = opts?.clearNeedsReview
      ? applyWide
        ? selectedMerchantMatchInfo.reviewMatchCount
        : transactions.filter((t) => selectedIds.has(t.id) && t.needsReview && !t.verified).length
      : 0;
    const targetDesc =
      applyWide && selectedMerchantMatchInfo.merchantLabels.length === 1
        ? ` matching "${selectedMerchantMatchInfo.merchantLabels[0]}"`
        : applyWide && selectedMerchantMatchInfo.merchantLabels.length > 1
          ? ` across ${selectedMerchantMatchInfo.merchantLabels.length} merchants`
          : "";
    const reviewSuffix =
      clearedReviewCount > 0 ? ` · cleared ${clearedReviewCount} from Needs Review` : "";
    setMerchantActionNotice(
      `Applied${opts?.label ? ` ${opts.label}` : ""} to ${affectedCount} charge${affectedCount === 1 ? "" : "s"}${targetDesc}${reviewSuffix}${
        applyWide && (finalPatch.category !== undefined || finalPatch.scheduleCLine !== undefined)
          ? " and saved auto-rule for future statements."
          : "."
      }`
    );
    setSelectedIds(new Set());
    setBulkCategory("");
    setBulkLine("");
    setBulkIncluded("");
  };

  const handleApplyBulkUpdate = () => {
    const patch: Partial<BankTransaction> = {};
    if (bulkCategory) patch.category = bulkCategory;
    if (bulkLine) {
      patch.scheduleCLine = Number(bulkLine);
      if (!bulkCategory) {
        patch.category = getScheduleCSectionInfo(Number(bulkLine)).defaultCategory;
      }
    }
    if (bulkIncluded === "include") {
      patch.includedInScheduleC = true;
      patch.direction = "debit";
    } else if (bulkIncluded === "exclude") {
      patch.includedInScheduleC = false;
    }

    // If user clicked Apply while 1 row is selected and dropdowns were somehow empty,
    // use that selected row's current classification instead of silently doing nothing.
    if (Object.keys(patch).length === 0 && selectedIds.size === 1) {
      const onlyId = Array.from(selectedIds)[0];
      const onlyTx = transactions.find((t) => t.id === onlyId);
      if (onlyTx && onlyTx.kind !== "deposit" && onlyTx.kind !== "refund") {
        patch.category = onlyTx.category;
        patch.scheduleCLine = onlyTx.scheduleCLine;
        patch.includedInScheduleC = onlyTx.includedInScheduleC;
      }
    }

    if (Object.keys(patch).length === 0) {
      setBulkBarError(
        "Pick a Category, Schedule C Line, or Deduction status above before clicking Apply (or click Verify / Include / Exclude)."
      );
      return;
    }

    const parts: string[] = [];
    if (patch.category) parts.push(patch.category);
    if (patch.scheduleCLine) parts.push(`Line ${patch.scheduleCLine}`);
    if (patch.includedInScheduleC === true) parts.push("Deduction (Included)");
    if (patch.includedInScheduleC === false) parts.push("Excluded");

    runBulkPatch(patch, {
      clearNeedsReview: true,
      label: parts.join(" · "),
    });
  };

  const handleExportAuditCsv = (monthKeyOverride?: string) => {
    const rows = monthKeyOverride
      ? yearTransactions.filter((t) => t.monthKey === monthKeyOverride)
      : yearTransactions;
    const label = monthKeyOverride || (effectiveYear === "all" ? "all-years" : effectiveYear);
    const csv = buildBankAuditCsv({
      transactions: rows,
      statements: yearStatements.length > 0 ? yearStatements : statements,
      contractor1099Expenses: monthKeyOverride ? [] : yearContractors,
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

  const handleSaveCheckRule = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedAmt = Number.parseFloat(ruleAmountInput.replace(/[$,\s]/g, ""));
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      setRuleFormMsg("Enter a valid USD amount greater than $0.00.");
      return;
    }
    const label = ruleLabelInput.trim();
    if (!label) {
      setRuleFormMsg("Enter a payee or label (e.g. Office Rent).");
      return;
    }
    const amountCents = Math.round(parsedAmt * 100);
    onUpsertCheckAmountRule?.({
      id: ruleEditingId || undefined,
      amountCents,
      label,
      category: ruleCategoryInput,
      scheduleCLine: ruleLineInput,
      includedInScheduleC: ruleIncluded,
      matchType: ruleMatchType,
    });
    setRuleFormMsg(`Saved rule: $${(amountCents / 100).toFixed(2)} → ${label} (Line ${ruleLineInput}). Applied across statements.`);
    setRuleEditingId(null);
    setRuleAmountInput("");
    setRuleLabelInput("");
  };

  const handleSaveContractor = (e: React.FormEvent) => {
    e.preventDefault();
    const yr = /^\d{4}$/.test(cYear.trim()) ? cYear.trim() : defaultYearStr;
    const name = cName.trim();
    if (!name) {
      setCFormMsg("Enter the contractor or employee name.");
      return;
    }
    const amt = Number.parseFloat(cAmount.replace(/[$,\s]/g, ""));
    if (!Number.isFinite(amt) || amt <= 0) {
      setCFormMsg("Enter a valid annual payment amount greater than $0.00.");
      return;
    }
    onUpsertContractor1099?.({
      id: cEditingId || undefined,
      year: yr,
      contractorName: name,
      roleOrService: cRole.trim(),
      tinLast4: cTinLast4.replace(/\D/g, "").slice(-4),
      amount: Math.round(amt * 100) / 100,
      scheduleCLine: cLine,
      includedInScheduleC: cIncluded,
      verified: cVerified,
      notes: cNotes.trim(),
    });
    setCFormMsg(
      `Saved ${name} (${formatUsd(amt)}) for ${yr} under Schedule C Line ${cLine}.`
    );
    setCEditingId(null);
    setCName("");
    setCRole("");
    setCTinLast4("");
    setCAmount("");
    setCNotes("");
  };

  const renderTransactionRows = (items: BankTransaction[]) => {
    if (items.length === 0) {
      return (
        <tr>
          <td colSpan={8} className="px-4 py-10 text-center text-[13.5px] text-slate-500">
            No bank transactions match the current filter.
          </td>
        </tr>
      );
    }

    return items.map((tx) => {
      const isSelected = selectedIds.has(tx.id);
      const isActive = activeTxId === tx.id;
      const misread = isLikelyMisreadDebit(tx);
      const matchedReceipt = tx.matchedReceiptRowId
        ? receiptById.get(tx.matchedReceiptRowId)
        : undefined;
      const isCheck = tx.kind === "check" || Boolean(tx.checkNumber);
      const rowFallbackRefs =
        tx.referenceNumber || tx.transactionNumber
          ? null
          : extractBankReferenceDetails(tx.rawDescription);
      const rowRefNum = tx.referenceNumber || rowFallbackRefs?.referenceNumber || null;
      const rowTxnNum = tx.transactionNumber || rowFallbackRefs?.transactionNumber || null;

      return (
        <tr
          key={tx.id}
          onClick={() => openDetailForTx(tx)}
          className={`border-b border-slate-100 cursor-pointer transition text-[12.5px] ${
            isActive
              ? "bg-[#E5F0FF] ring-1 ring-inset ring-[#006EFF]/35 text-slate-900"
              : misread
                ? "bg-amber-50/70 hover:bg-amber-50 text-slate-900"
                : !tx.includedInScheduleC
                  ? "bg-slate-50/70 hover:bg-[#F2F7FF]/60 text-slate-500"
                  : "bg-white hover:bg-[#F2F7FF]/60 text-slate-800"
          }`}
        >
          <td
            className="px-3 py-2.5 align-top w-9"
            onClick={(e) => e.stopPropagation()}
          >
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

          <td className="px-2.5 py-2.5 align-top min-w-[210px] max-w-[300px]">
            <div className="flex items-start justify-between gap-2">
              <div className="font-medium text-slate-900 leading-snug truncate">
                {tx.merchant}
              </div>
              <span
                className={`text-[10.5px] shrink-0 whitespace-nowrap ${
                  misread ? "text-amber-700 font-semibold" : "text-slate-400"
                }`}
              >
                {misread ? "Fix sign?" : kindDisplayLabel(tx.kind)}
              </span>
            </div>

            <div className="text-[11px] text-slate-500 mt-0.5 truncate">
              {tx.rawDescription}
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-400">
              <span className="truncate max-w-[160px]" title={tx.statementFileName}>
                {tx.statementFileName} · p.{tx.pageNumber}
              </span>
              {rowRefNum && (
                <span className="font-mono text-slate-500">
                  · Ref: {rowRefNum}
                </span>
              )}
              {rowTxnNum && (
                <span className="font-mono text-slate-500">
                  · Txn: {rowTxnNum}
                </span>
              )}
              {matchedReceipt && (
                <span className="text-emerald-700 font-medium">
                  · Receipt #{matchedReceipt.row}
                </span>
              )}
              {tx.note && (
                <span className="text-[#006EFF] font-medium truncate max-w-[160px]">
                  · {tx.note}
                </span>
              )}
              {isCheck && onUpsertCheckAmountRule && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    prefillCheckRuleFromTx(tx);
                  }}
                  className="text-[#006EFF] hover:underline font-medium cursor-pointer"
                >
                  · Match all {formatUsd(tx.amount)}
                </button>
              )}
            </div>
          </td>

          <td
            className="px-2 py-2.5 align-top"
            onClick={(e) => e.stopPropagation()}
          >
            {tx.kind === "deposit" || tx.kind === "refund" ? (
              <span className="text-[12px] text-slate-500 whitespace-nowrap">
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
                className="bg-white border border-slate-200 rounded px-1.5 py-1 text-[12px] text-slate-700 outline-none focus:border-[#006EFF] w-[122px]"
              >
                {ALL_RECEIPT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            )}
          </td>

          <td
            className="px-2 py-2.5 align-top"
            onClick={(e) => e.stopPropagation()}
          >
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
                className="bg-white border border-slate-200 rounded px-1.5 py-1 text-[12px] text-slate-700 outline-none focus:border-[#006EFF] max-w-[168px]"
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
                ? misread
                  ? "text-amber-700"
                  : "text-emerald-700"
                : !tx.includedInScheduleC
                  ? "line-through text-slate-400"
                  : "text-slate-900"
            }`}
          >
            {tx.direction === "credit" ? "+" : "-"}
            {formatUsd(tx.amount)}
          </td>

          <td
            className="px-2 py-2.5 align-top text-center whitespace-nowrap"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(tx.id, {
                  includedInScheduleC: !tx.includedInScheduleC,
                })
              }
              className={`text-[11px] font-medium px-2 py-0.5 rounded border cursor-pointer transition ${
                tx.includedInScheduleC
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                  : "border-slate-200 bg-white text-slate-500 hover:border-slate-300"
              }`}
            >
              {tx.includedInScheduleC ? "Included" : "Excluded"}
            </button>
          </td>

          <td
            className="px-2 py-2.5 align-top text-center whitespace-nowrap"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(tx.id, {
                  verified: !tx.verified,
                  needsReview: !tx.verified ? false : tx.needsReview,
                })
              }
              className={`text-[11px] font-medium px-2 py-0.5 rounded border cursor-pointer transition ${
                tx.verified
                  ? "border-[#006EFF]/30 bg-[#E5F0FF] text-[#006EFF]"
                  : "border-slate-200 bg-white text-slate-600 hover:border-[#006EFF]/40 hover:text-[#006EFF]"
              }`}
            >
              {tx.verified ? "Verified" : "Verify"}
            </button>
          </td>
        </tr>
      );
    });
  };

  const renderDetailPanel = () => {
    if (!activeTx) return null;
    const isCheck = activeTx.kind === "check" || Boolean(activeTx.checkNumber);
    const misread = isLikelyMisreadDebit(activeTx);
    const matchedReceipt = activeTx.matchedReceiptRowId
      ? receiptById.get(activeTx.matchedReceiptRowId)
      : undefined;
    const stmt = statements.find((s) => s.id === activeTx.statementId);
    const amountCents = toAmountCents(activeTx.amount);
    const matchingRule = checkAmountRules.find((r) => r.amountCents === amountCents);
    const sameAmountCount = transactions.filter(
      (t) =>
        t.direction === "debit" &&
        toAmountCents(t.amount) === amountCents &&
        (isCheck ? t.kind === "check" || Boolean(t.checkNumber) : true)
    ).length;

    return (
      <aside className="w-full xl:w-[350px] shrink-0 border-t xl:border-t-0 xl:border-l border-slate-200 bg-[#F8FBFF] p-4 flex flex-col gap-3.5 xl:sticky xl:top-2 xl:self-start xl:max-h-[calc(100vh-104px)] xl:overflow-y-auto xl:rounded-br-[12px] z-10">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[#006EFF]">
              Line Item Inspector
              {activeTx.checkNumber ? ` · Check #${activeTx.checkNumber}` : ""}
            </div>
            <h3 className="text-[16px] font-semibold text-slate-900 m-0 mt-0.5 leading-snug break-words">
              {activeTx.merchant}
            </h3>
            <div className="text-[12px] text-slate-500 mt-0.5 tabular-nums">
              {activeTx.date || "No date"} · {activeTx.statementFileName} (p.{activeTx.pageNumber})
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActiveTxId(null)}
            className="text-slate-400 hover:text-slate-700 text-[20px] leading-none px-1 cursor-pointer"
            aria-label="Close detail panel"
          >
            ×
          </button>
        </div>

        {/* Amount & Direction Override */}
        <div className="bg-white border border-slate-200 rounded-[10px] p-3 space-y-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[11.5px] font-medium text-slate-500">Amount</span>
            <span
              className={`text-[22px] font-semibold font-mono tabular-nums ${
                activeTx.direction === "credit" ? "text-emerald-700" : "text-slate-900"
              }`}
            >
              {activeTx.direction === "credit" ? "+" : "-"}
              {formatUsd(activeTx.amount)}
            </span>
          </div>
          {misread && (
            <div className="text-[11.5px] bg-amber-50 border border-amber-200 text-amber-900 rounded px-2.5 py-1.5">
              This description looks like a debit/purchase, not a deposit. Switch direction to Deduction below.
            </div>
          )}
          <div className="grid grid-cols-2 gap-1.5 text-[12px]">
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(activeTx.id, {
                  direction: "debit",
                  kind:
                    activeTx.kind === "deposit" || activeTx.kind === "refund"
                      ? activeTx.checkNumber
                        ? "check"
                        : "expense"
                      : activeTx.kind,
                  includedInScheduleC: true,
                  needsReview: false,
                  reviewReason: null,
                })
              }
              className={`py-1.5 px-2 rounded border font-medium cursor-pointer transition ${
                activeTx.direction === "debit"
                  ? "bg-[#006EFF] border-[#006EFF] text-white"
                  : "bg-white border-slate-200 text-slate-600 hover:border-[#006EFF]/50"
              }`}
            >
              Deduction / Debit (-)
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(activeTx.id, {
                  direction: "credit",
                  kind: "deposit",
                  needsReview: false,
                  reviewReason: null,
                })
              }
              className={`py-1.5 px-2 rounded border font-medium cursor-pointer transition ${
                activeTx.direction === "credit"
                  ? "bg-emerald-600 border-emerald-600 text-white"
                  : "bg-white border-slate-200 text-slate-600 hover:border-emerald-400"
              }`}
            >
              Deposit / Credit (+)
            </button>
          </div>
        </div>

        {/* Raw Bank Statement Audit Source & Reference Numbers */}
        <div className="bg-white border border-slate-200 rounded-[10px] p-3 space-y-2 text-[12px]">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            IRS Audit Source &amp; Reference IDs
          </div>
          <div className="font-mono text-[11.5px] text-slate-800 break-words leading-relaxed bg-slate-50 rounded p-2 border border-slate-100">
            {activeTx.rawDescription}
          </div>
          <div className="grid grid-cols-2 gap-2 pt-0.5">
            <div>
              <label className="block text-[10.5px] font-medium text-slate-500 mb-0.5">
                Reference #
              </label>
              <input
                type="text"
                value={detailRefDraft}
                onChange={(e) => setDetailRefDraft(e.target.value)}
                placeholder="e.g. POS03950033"
                className="w-full bg-white border border-slate-200 rounded px-2 py-1 text-[11.5px] font-mono text-slate-800 outline-none focus:border-[#006EFF]"
              />
            </div>
            <div>
              <label className="block text-[10.5px] font-medium text-slate-500 mb-0.5">
                Transaction / Trace #
              </label>
              <input
                type="text"
                value={detailTxnDraft}
                onChange={(e) => setDetailTxnDraft(e.target.value)}
                placeholder="e.g. 1753429"
                className="w-full bg-white border border-slate-200 rounded px-2 py-1 text-[11.5px] font-mono text-slate-800 outline-none focus:border-[#006EFF]"
              />
            </div>
          </div>
          <button
            type="button"
            onClick={() =>
              onUpdateTransaction(activeTx.id, {
                referenceNumber: detailRefDraft.trim() || null,
                transactionNumber: detailTxnDraft.trim() || null,
              })
            }
            className="w-full py-1 bg-[#F2F7FF] hover:bg-[#E5F0FF] text-[#006EFF] border border-[#006EFF]/25 rounded text-[11.5px] font-medium cursor-pointer"
          >
            Save Reference &amp; Transaction #
          </button>
          <div className="flex flex-wrap justify-between gap-2 pt-1 border-t border-slate-100 text-[11px] text-slate-500">
            <span>{stmt ? `${stmt.bankName} (••${stmt.accountNumberLast4 || "—"})` : activeTx.statementFileName}</span>
            <span>
              Balance:{" "}
              {activeTx.runningBalance !== null ? formatUsd(activeTx.runningBalance) : "—"}
            </span>
          </div>
          {matchedReceipt && (
            <div className="text-[11.5px] text-emerald-700 font-medium pt-0.5">
              Matched to Receipt #{matchedReceipt.row} ({matchedReceipt.merchant || "Unnamed"})
            </div>
          )}
        </div>

        {/* Editable Classification Fields */}
        <div className="bg-white border border-slate-200 rounded-[10px] p-3 space-y-3 text-[12.5px]">
          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              Payee / Merchant Name
            </label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={detailMerchantDraft}
                onChange={(e) => setDetailMerchantDraft(e.target.value)}
                className="flex-1 bg-white border border-slate-200 rounded px-2 py-1 text-[12.5px] text-slate-900 outline-none focus:border-[#006EFF]"
              />
              <button
                type="button"
                onClick={() => {
                  const trimmed = detailMerchantDraft.trim();
                  if (trimmed) onUpdateTransaction(activeTx.id, { merchant: trimmed });
                }}
                className="px-2.5 py-1 bg-[#F2F7FF] text-[#006EFF] border border-[#006EFF]/25 rounded font-medium cursor-pointer"
              >
                Save
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[11px] font-medium text-slate-500 mb-1">
                Entry Type
              </label>
              <select
                value={activeTx.kind}
                onChange={(e) => {
                  const nextKind = e.target.value as BankTransaction["kind"];
                  onUpdateTransaction(activeTx.id, {
                    kind: nextKind,
                    direction:
                      nextKind === "deposit" || nextKind === "refund" ? "credit" : "debit",
                    includedInScheduleC:
                      nextKind === "transfer" || nextKind === "personal"
                        ? false
                        : activeTx.includedInScheduleC,
                  });
                }}
                className="w-full bg-white border border-slate-200 rounded px-2 py-1 min-h-[30px] text-[12px] text-slate-900 outline-none focus:border-[#006EFF]"
              >
                <option value="expense">Expense</option>
                <option value="check">Check</option>
                <option value="fee">Bank Fee</option>
                <option value="transfer">Transfer (Exclude)</option>
                <option value="personal">Personal (Exclude)</option>
                <option value="deposit">Deposit (Income)</option>
                <option value="refund">Refund (Line 2)</option>
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-500 mb-1">
                Category
              </label>
              <select
                value={activeTx.category}
                onChange={(e) =>
                  onUpdateTransaction(
                    activeTx.id,
                    { category: e.target.value as ReceiptCategory },
                    { learnVendorRule: activeTx.kind === "expense" }
                  )
                }
                className="w-full bg-white border border-slate-200 rounded px-2 py-1 min-h-[30px] text-[12px] text-slate-900 outline-none focus:border-[#006EFF]"
              >
                {ALL_RECEIPT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              IRS Schedule C Line
            </label>
            <select
              value={activeTx.scheduleCLine}
              onChange={(e) => {
                const newLine = Number(e.target.value);
                const sec = getScheduleCSectionInfo(newLine);
                onUpdateTransaction(
                  activeTx.id,
                  { scheduleCLine: newLine, category: sec.defaultCategory },
                  { learnVendorRule: activeTx.kind === "expense" }
                );
              }}
              className="w-full bg-white border border-slate-200 rounded px-2 py-1 min-h-[30px] text-[12px] text-slate-900 outline-none focus:border-[#006EFF]"
            >
              {SCHEDULE_C_SECTIONS.map((sec) => (
                <option key={sec.line} value={sec.line}>
                  {sec.line}. {sec.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              Audit Note / Checkbook Memo
            </label>
            <textarea
              rows={2}
              value={detailNoteDraft}
              onChange={(e) => setDetailNoteDraft(e.target.value)}
              placeholder="e.g. Monthly office rent paid to landlord"
              className="w-full bg-white border border-slate-200 rounded px-2 py-1.5 text-[12px] text-slate-800 outline-none focus:border-[#006EFF] resize-none"
            />
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(activeTx.id, { note: detailNoteDraft.trim() })
              }
              className="mt-1.5 w-full py-1.5 bg-[#006EFF] hover:bg-[#0057CC] text-white rounded text-[12px] font-medium cursor-pointer"
            >
              Save Audit Note
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-100">
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(activeTx.id, {
                  includedInScheduleC: !activeTx.includedInScheduleC,
                })
              }
              className={`py-1.5 rounded border text-[12px] font-medium cursor-pointer ${
                activeTx.includedInScheduleC
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : "border-slate-200 bg-white text-slate-600"
              }`}
            >
              {activeTx.includedInScheduleC ? "Included" : "Excluded"}
            </button>
            <button
              type="button"
              onClick={() =>
                onUpdateTransaction(activeTx.id, {
                  verified: !activeTx.verified,
                  needsReview: !activeTx.verified ? false : activeTx.needsReview,
                })
              }
              className={`py-1.5 rounded border text-[12px] font-medium cursor-pointer ${
                activeTx.verified
                  ? "border-[#006EFF]/30 bg-[#E5F0FF] text-[#006EFF]"
                  : "border-slate-200 bg-white text-slate-700"
              }`}
            >
              {activeTx.verified ? "Verified ✓" : "Mark Verified"}
            </button>
          </div>
        </div>

        {/* Shortcut to auto-apply Category / Line / Deduction across ALL charges from this merchant (checks use Recurring Amount Rules below) */}
        {activeTx.kind !== "deposit" &&
          activeTx.kind !== "refund" &&
          !isCheckBankTx(activeTx) && (() => {
            const matchQuery = detailMatchTextDraft.trim();
            const matchingTxs = findMatchingBankTransactionsByMerchant(
              transactions,
              activeTx.merchant,
              matchQuery
            );
            const matchingReviewCount = matchingTxs.filter(
              (t) => t.needsReview && !t.verified
            ).length;
            const totalMatchedUsd = matchingTxs.reduce((s, t) => s + t.amount, 0);
            return (
              <div className="bg-emerald-50/70 border border-emerald-200 rounded-[10px] p-3 space-y-2 text-[12px]">
                <div className="font-semibold text-emerald-900">
                  Auto-Apply to All Charges from Merchant
                </div>
                <div className="text-[11.5px] text-emerald-800/90 leading-snug">
                  Apply <strong>{activeTx.category}</strong> ·{" "}
                  <strong>Line {activeTx.scheduleCLine}</strong> ·{" "}
                  <strong>{activeTx.includedInScheduleC ? "Deduction" : "Excluded"}</strong>{" "}
                  to every matching charge and save as an auto-rule for future uploads.
                </div>
                <div>
                  <label className="block text-[10.5px] font-medium text-emerald-900/80 mb-0.5">
                    Match merchant or keyword (editable)
                  </label>
                  <input
                    type="text"
                    value={detailMatchTextDraft}
                    onChange={(e) => setDetailMatchTextDraft(e.target.value)}
                    placeholder={activeTx.merchant}
                    className="w-full bg-white border border-emerald-300 rounded px-2 py-1 text-[12px] text-slate-900 placeholder:text-slate-400 outline-none focus:border-emerald-600"
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] text-emerald-800">
                  <span>
                    {matchingTxs.length} matching charge{matchingTxs.length === 1 ? "" : "s"} (
                    {formatUsd(totalMatchedUsd)})
                  </span>
                  {matchingReviewCount > 0 && (
                    <span className="font-medium text-amber-700">
                      {matchingReviewCount} in Needs Review
                    </span>
                  )}
                </div>
                <label className="flex items-center gap-1.5 text-[11.5px] text-emerald-900 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={detailApplyVerify}
                    onChange={(e) => setDetailApplyVerify(e.target.checked)}
                    className="rounded border-emerald-400 text-emerald-600 cursor-pointer"
                  />
                  Also mark all matching charges as Verified
                </label>
                <button
                  type="button"
                  disabled={matchingTxs.length === 0}
                  onClick={() => {
                    const patch: Partial<BankTransaction> = {
                      category: activeTx.category,
                      scheduleCLine: activeTx.scheduleCLine,
                      includedInScheduleC: activeTx.includedInScheduleC,
                      kind: activeTx.kind,
                      direction: activeTx.direction,
                      needsReview: false,
                      reviewReason: null,
                    };
                    if (detailApplyVerify) patch.verified = true;
                    onUpdateTransaction(activeTx.id, patch, {
                      applyToMatchingMerchants: true,
                      learnVendorRule: true,
                      merchantMatchText: matchQuery,
                      clearNeedsReview: true,
                    });
                    setMerchantActionNotice(
                      `Auto-applied ${activeTx.category} · Line ${activeTx.scheduleCLine} · ${
                        activeTx.includedInScheduleC ? "Included" : "Excluded"
                      } to ${matchingTxs.length} charge${matchingTxs.length === 1 ? "" : "s"} matching "${
                        matchQuery || activeTx.merchant
                      }" and saved auto-rule.`
                    );
                  }}
                  className="w-full py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded text-[12px] font-medium cursor-pointer"
                >
                  Apply to All {matchingTxs.length} Charge{matchingTxs.length === 1 ? "" : "s"}
                </button>
              </div>
            );
          })()}

        {/* Shortcut to auto-identify recurring exact check/debit amount */}
        {activeTx.direction === "debit" && onUpsertCheckAmountRule && (
          <div className="bg-[#E5F0FF]/60 border border-[#006EFF]/20 rounded-[10px] p-3 space-y-2 text-[12px]">
            <div className="font-semibold text-[#006EFF]">
              {matchingRule
                ? `Active Rule: ${matchingRule.label} (Line ${matchingRule.scheduleCLine})`
                : `Recurring Amount Rule (${formatUsd(activeTx.amount)})`}
            </div>
            <div className="text-slate-600 text-[11.5px]">
              {sameAmountCount > 1
                ? `${sameAmountCount} ${isCheck ? "checks" : "debits"} match this exact dollar amount across your statements.`
                : `Auto-identify future ${isCheck ? "checks" : "debits"} for exactly ${formatUsd(activeTx.amount)}.`}
            </div>
            <button
              type="button"
              onClick={() => prefillCheckRuleFromTx(activeTx)}
              className="w-full py-1.5 bg-white hover:bg-[#F2F7FF] border border-[#006EFF]/35 text-[#006EFF] rounded font-medium cursor-pointer"
            >
              {matchingRule
                ? `Edit ${formatUsd(activeTx.amount)} Rule`
                : `Auto-identify all ${formatUsd(activeTx.amount)} ${isCheck ? "checks" : "debits"} →`}
            </button>
          </div>
        )}
      </aside>
    );
  };

  return (
    <div
      className="space-y-5 text-slate-900"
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
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div>
          <h2 className="text-[22px] font-semibold tracking-tight text-slate-900 m-0">
            Bank Statements &amp; Audit Log
          </h2>
          <p className="text-[13.5px] text-slate-500 m-0 mt-0.5">
            {primaryBusinessName ? `${primaryBusinessName} · ` : ""}
            Deductions-first audit log with recurring check amount rules, 1099 contractors, Schedule C rollup, and database sync.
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

          {/* Compact Firestore Database Sync Control */}
          {dbSync && (
            dbSync.userEmail ? (
              <button
                type="button"
                onClick={() => void onManualDbSync?.()}
                disabled={dbSync.status === "syncing"}
                className={`whitespace-nowrap shrink-0 border rounded-[8px] px-3 py-1.5 text-[12.5px] font-medium cursor-pointer transition ${
                  dbSync.status === "error"
                    ? "bg-red-50 border-red-200 text-red-700"
                    : "bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100"
                }`}
                title={dbSync.message || `Synced as ${dbSync.userEmail}`}
              >
                {dbSync.status === "syncing"
                  ? "Syncing DB…"
                  : dbSync.status === "error"
                    ? "DB Sync Error (Retry)"
                    : `DB Synced · ${dbSync.userEmail.split("@")[0]}`}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void onSignInDbSync?.()}
                className="whitespace-nowrap shrink-0 bg-white border border-slate-200 hover:border-[#006EFF]/40 text-slate-700 hover:text-[#006EFF] rounded-[8px] px-3 py-1.5 text-[12.5px] font-medium cursor-pointer transition"
              >
                Sign in to Sync DB
              </button>
            )
          )}

          {(yearTransactions.length > 0 || yearContractors.length > 0) && (
            <button
              type="button"
              onClick={() => handleExportAuditCsv()}
              className="whitespace-nowrap shrink-0 bg-white border border-slate-200 hover:border-[#006EFF]/40 text-slate-700 hover:text-[#006EFF] rounded-[8px] px-3 py-1.5 text-[13px] font-medium cursor-pointer transition"
              title="Download detailed IRS audit CSV including Statement ID, Reference #, Transaction #, Raw Description, Schedule C Lines, and 1099 Contractors"
            >
              Export IRS Audit CSV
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

      {/* Auto-fix banner for misread debit/POS rows shown as +$ deposits */}
      {summary.misreadDebitsCount > 0 && onRepairMisreadDebits && (
        <div className="rounded-[10px] border border-amber-300 bg-amber-50 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-[13px] text-amber-950">
          <div>
            <strong>{summary.misreadDebitsCount} debit/withdrawal row(s)</strong> appear misread as deposits (+$). Click to convert them back to deductions automatically.
          </div>
          <button
            type="button"
            onClick={onRepairMisreadDebits}
            className="bg-amber-600 hover:bg-amber-700 text-white rounded-[7px] px-3.5 py-1.5 text-[12.5px] font-medium cursor-pointer shrink-0"
          >
            Fix {summary.misreadDebitsCount} Misread Debits →
          </button>
        </div>
      )}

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
      {statements.length === 0 && contractor1099Expenses.length === 0 ? (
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
            Upload monthly checking or credit card statements (digital PDFs parse locally with exact balance reconciliation; scanned PDFs fall back to AI reading). You can also enter 1099 contractor deductions or check amount rules anytime.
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
            <button
              type="button"
              onClick={() => setViewMode("contractors")}
              className="bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-[8px] px-4 py-2.5 text-[13.5px] font-medium cursor-pointer transition"
            >
              Add 1099 Contractors
            </button>
          </div>
        </div>
      ) : (
        <>
          {isDragging && (
            <div className="rounded-[10px] border-2 border-dashed border-[#006EFF] bg-[#E5F0FF]/60 py-4 text-center text-[13.5px] font-medium text-[#006EFF]">
              Release PDF files to import into Bank Statements
            </div>
          )}

          {/* Summary KPI Row */}
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                Total Deductions
              </div>
              <div className="text-[18px] font-semibold tabular-nums text-slate-900 mt-1">
                {formatUsd(summary.totalDeductionsWith1099)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {summary.deductibleExpensesCount} bank + {summary.contractor1099Count} 1099
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-[10px] p-3.5">
              <div className="text-[11.5px] text-slate-500 font-medium">
                1099 Contractors
              </div>
              <div className="text-[18px] font-semibold tabular-nums text-[#006EFF] mt-1">
                {formatUsd(summary.contractor1099Total)}
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {summary.contractor1099Count} {summary.contractor1099Count === 1 ? "entry" : "entries"} (Line 10/29)
              </div>
            </div>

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
                {summary.checksCount} checks · {checkAmountRules.length} rules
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

          {/* Sub-view tabs & search (no overflow-hidden here so the right-hand Line Item Inspector stays sticky while scrolling) */}
          <div className="bg-white border border-slate-200 rounded-[12px]">
            <div className="px-4 py-3 border-b border-slate-200 rounded-t-[12px] flex flex-col xl:flex-row xl:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "master", label: "Master Year Log" },
                    { id: "monthly", label: "Monthly Log" },
                    { id: "categories", label: "By Deduction Category" },
                    { id: "check_rules", label: `Check Rules (${checkAmountRules.length})` },
                    { id: "contractors", label: `1099 Contractors (${yearContractors.length})` },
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

              {(viewMode === "master" || viewMode === "monthly" || viewMode === "categories") && (
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search merchant, check #, raw text, memo…"
                  className="bg-slate-50 border border-slate-200 rounded-[8px] px-3 py-1.5 text-[13px] text-slate-800 outline-none focus:bg-white focus:border-[#006EFF] w-full xl:w-64"
                />
              )}
            </div>

            {/* Filter strip for Master & Monthly */}
            {(viewMode === "master" || viewMode === "monthly") && (
              <div className="px-4 py-2.5 bg-slate-50/70 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: "deductions", label: `Deductions Only (${filterCounts.deductions})` },
                      { id: "checks", label: `Checks (${filterCounts.checks})` },
                      { id: "needs_review", label: `Needs Review (${filterCounts.needs_review})` },
                      { id: "deposits", label: `Deposits (${filterCounts.deposits})` },
                      { id: "refunds", label: `Refunds (${filterCounts.refunds})` },
                      { id: "excluded", label: `Transfers / Personal (${filterCounts.excluded})` },
                      { id: "matched", label: `Matched Receipt (${filterCounts.matched})` },
                      { id: "all", label: `All (${filterCounts.all})` },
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
                <div className="flex items-center gap-2">
                  {filterMode === "needs_review" && needsReviewMerchantData.groups.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowReviewByMerchant((v) => !v)}
                      className={`whitespace-nowrap shrink-0 px-2.5 py-1 rounded-[6px] text-[12px] font-medium border cursor-pointer transition ${
                        showReviewByMerchant
                          ? "bg-[#006EFF] border-[#006EFF] text-white"
                          : "bg-white border-[#006EFF]/35 text-[#006EFF] hover:bg-[#E5F0FF]"
                      }`}
                    >
                      {showReviewByMerchant
                        ? "Hide Merchant Grouping"
                        : `Group by Merchant (${needsReviewMerchantData.groups.length})`}
                    </button>
                  )}
                  <span className="text-[11.5px] text-slate-400">
                    Click any row to inspect &amp; edit details
                  </span>
                </div>
              </div>
            )}

            {/* Inline Merchant Auto-Apply Confirmation Banner */}
            {merchantActionNotice && (
              <div className="px-4 py-2 bg-emerald-50 border-b border-emerald-200 flex items-center justify-between gap-3 text-[12.5px] text-emerald-900">
                <span>{merchantActionNotice}</span>
                <button
                  type="button"
                  onClick={() => setMerchantActionNotice(null)}
                  className="text-emerald-700 hover:underline text-[12px] font-medium cursor-pointer whitespace-nowrap"
                >
                  Dismiss
                </button>
              </div>
            )}

            {/* Needs Review: Group by Merchant Quick-Apply Table */}
            {(viewMode === "master" || viewMode === "monthly") &&
              filterMode === "needs_review" &&
              showReviewByMerchant &&
              needsReviewMerchantData.groups.length > 0 && (
                <div className="border-b border-slate-200 bg-[#F8FBFF]">
                  <div className="px-4 py-2.5 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-[13px] font-semibold text-slate-900">
                        Needs Review — Grouped by Merchant ({needsReviewMerchantData.groups.length}{" "}
                        vendors)
                      </div>
                      <div className="text-[11.5px] text-slate-500">
                        Pick a category, Schedule C line, and deduction status once per vendor to
                        apply to every matching charge across all statements and future imports.
                        {needsReviewMerchantData.genericCheckCount > 0 && (
                          <>
                            {" "}
                            ({needsReviewMerchantData.genericCheckCount} check rows stay under{" "}
                            <button
                              type="button"
                              onClick={() => setViewMode("check_rules")}
                              className="text-[#006EFF] hover:underline font-medium cursor-pointer"
                            >
                              Check Rules
                            </button>
                            .)
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="max-h-[340px] overflow-y-auto overflow-x-auto">
                    <table className="w-full border-collapse text-left text-[12px]">
                      <thead className="sticky top-0 bg-slate-100/95 z-[1]">
                        <tr className="border-b border-slate-200 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                          <th className="px-3 py-2">Merchant</th>
                          <th className="px-2.5 py-2 text-right whitespace-nowrap">Charges</th>
                          <th className="px-2.5 py-2 text-right whitespace-nowrap">Review Total</th>
                          <th className="px-2.5 py-2">Category</th>
                          <th className="px-2.5 py-2">Schedule C Line</th>
                          <th className="px-2.5 py-2 text-center whitespace-nowrap">Deduction</th>
                          <th className="px-3 py-2 text-right whitespace-nowrap">Auto-Apply</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 bg-white">
                        {needsReviewMerchantData.groups.map((grp) => {
                          const draft = merchantDrafts[grp.vendorKey] || {
                            category: grp.defaultCategory,
                            scheduleCLine: grp.defaultScheduleCLine,
                            included: grp.defaultIncluded,
                          };
                          return (
                            <tr key={grp.vendorKey} className="hover:bg-[#F2F7FF]/50">
                              <td className="px-3 py-2 max-w-[260px]">
                                <div className="font-medium text-slate-900 truncate">
                                  {grp.merchant}
                                </div>
                                <div className="text-[11px] text-slate-400 truncate">
                                  {grp.sampleRaw}
                                </div>
                              </td>
                              <td className="px-2.5 py-2 text-right whitespace-nowrap tabular-nums">
                                <span className="font-semibold text-slate-900">{grp.count}</span>
                                {grp.totalAllCount > grp.count && (
                                  <span className="text-slate-400">
                                    {" "}
                                    / {grp.totalAllCount} total
                                  </span>
                                )}
                              </td>
                              <td className="px-2.5 py-2 text-right whitespace-nowrap font-mono tabular-nums text-slate-800">
                                {formatUsd(grp.totalAmount)}
                              </td>
                              <td className="px-2.5 py-2">
                                <select
                                  value={draft.category}
                                  onChange={(e) => {
                                    const nextCat = e.target.value as ReceiptCategory;
                                    setMerchantDrafts((prev) => ({
                                      ...prev,
                                      [grp.vendorKey]: { ...draft, category: nextCat },
                                    }));
                                  }}
                                  className="bg-white border border-slate-200 rounded px-1.5 py-1 text-[12px] text-slate-900 outline-none focus:border-[#006EFF] w-[124px]"
                                >
                                  {ALL_RECEIPT_CATEGORIES.map((c) => (
                                    <option key={c} value={c}>
                                      {c}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="px-2.5 py-2">
                                <select
                                  value={draft.scheduleCLine}
                                  onChange={(e) => {
                                    const nextLine = Number(e.target.value);
                                    const sec = getScheduleCSectionInfo(nextLine);
                                    setMerchantDrafts((prev) => ({
                                      ...prev,
                                      [grp.vendorKey]: {
                                        ...draft,
                                        scheduleCLine: nextLine,
                                        category: sec.defaultCategory,
                                      },
                                    }));
                                  }}
                                  className="bg-white border border-slate-200 rounded px-1.5 py-1 text-[12px] text-slate-900 outline-none focus:border-[#006EFF] max-w-[172px]"
                                >
                                  {SCHEDULE_C_SECTIONS.map((s) => (
                                    <option key={s.line} value={s.line}>
                                      {s.line}. {s.name}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="px-2.5 py-2 text-center whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setMerchantDrafts((prev) => ({
                                      ...prev,
                                      [grp.vendorKey]: { ...draft, included: !draft.included },
                                    }))
                                  }
                                  className={`px-2 py-0.5 rounded border text-[11px] font-medium cursor-pointer ${
                                    draft.included
                                      ? "bg-emerald-50 border-emerald-200 text-emerald-700"
                                      : "bg-slate-50 border-slate-200 text-slate-500"
                                  }`}
                                >
                                  {draft.included ? "Included" : "Excluded"}
                                </button>
                              </td>
                              <td className="px-3 py-2 text-right whitespace-nowrap">
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setSearchQuery(grp.merchant)}
                                    className="text-[11.5px] text-slate-500 hover:text-[#006EFF] px-1.5 py-1 cursor-pointer"
                                    title="Filter list to this merchant"
                                  >
                                    Filter
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      onBulkUpdateTransactions(
                                        grp.txIds,
                                        {
                                          category: draft.category,
                                          scheduleCLine: draft.scheduleCLine,
                                          includedInScheduleC: draft.included,
                                          needsReview: false,
                                          reviewReason: null,
                                        },
                                        {
                                          applyToMatchingMerchants: true,
                                          learnVendorRule: true,
                                          clearNeedsReview: true,
                                        }
                                      );
                                      setMerchantActionNotice(
                                        `Applied ${draft.category} · Line ${draft.scheduleCLine} · ${
                                          draft.included ? "Included" : "Excluded"
                                        } to all ${grp.totalAllCount} charge${
                                          grp.totalAllCount === 1 ? "" : "s"
                                        } for "${grp.merchant}" and saved auto-rule for future imports.`
                                      );
                                    }}
                                    className="bg-[#006EFF] hover:bg-[#0057CC] text-white rounded px-2.5 py-1 text-[11.5px] font-medium cursor-pointer"
                                  >
                                    Apply to All ({grp.totalAllCount})
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

            {/* Bulk actions bar */}
            {selectedIds.size > 0 && (viewMode === "master" || viewMode === "monthly") && (
              <div className="px-4 py-2.5 bg-[#E5F0FF]/70 border-b border-[#006EFF]/20 flex flex-col gap-2 text-[12.5px]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-[#006EFF] mr-1">
                    {selectedIds.size} selected
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      runBulkPatch(
                        { verified: true, needsReview: false, reviewReason: null },
                        { clearNeedsReview: true, label: "Verified" }
                      )
                    }
                    className="bg-white border border-[#006EFF]/30 text-[#006EFF] rounded px-2.5 py-1 font-medium cursor-pointer hover:bg-[#F2F7FF]"
                  >
                    Verify
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      runBulkPatch(
                        {
                          direction: "debit",
                          kind: "expense",
                          includedInScheduleC: true,
                          needsReview: false,
                          reviewReason: null,
                        },
                        { clearNeedsReview: true, label: "Deduction (-)" }
                      )
                    }
                    className="bg-white border border-amber-300 text-amber-800 rounded px-2.5 py-1 font-medium cursor-pointer hover:bg-amber-50"
                  >
                    Mark as Deduction (-)
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      runBulkPatch(
                        { includedInScheduleC: true },
                        { clearNeedsReview: true, label: "Included" }
                      )
                    }
                    className="bg-white border border-emerald-300 text-emerald-700 rounded px-2.5 py-1 font-medium cursor-pointer hover:bg-emerald-50"
                  >
                    Include
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      runBulkPatch(
                        { includedInScheduleC: false },
                        { clearNeedsReview: true, label: "Excluded" }
                      )
                    }
                    className="bg-white border border-slate-300 text-slate-600 rounded px-2.5 py-1 font-medium cursor-pointer hover:bg-slate-50"
                  >
                    Exclude
                  </button>
                  <select
                    value={bulkCategory}
                    onChange={(e) => setBulkCategory(e.target.value as ReceiptCategory | "")}
                    className="bg-white border border-slate-300 rounded px-2 py-1 text-[12px] text-slate-900 outline-none"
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
                    onChange={(e) => {
                      const val = e.target.value;
                      setBulkLine(val);
                      if (val && !bulkCategory) {
                        setBulkCategory(getScheduleCSectionInfo(Number(val)).defaultCategory);
                      }
                    }}
                    className="bg-white border border-slate-300 rounded px-2 py-1 text-[12px] text-slate-900 outline-none"
                  >
                    <option value="">Set Schedule C Line…</option>
                    {SCHEDULE_C_SECTIONS.map((s) => (
                      <option key={s.line} value={String(s.line)}>
                        {s.line}. {s.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={bulkIncluded}
                    onChange={(e) => setBulkIncluded(e.target.value as "" | "include" | "exclude")}
                    className="bg-white border border-slate-300 rounded px-2 py-1 text-[12px] text-slate-900 outline-none"
                  >
                    <option value="">Deduction status…</option>
                    <option value="include">Include as Deduction</option>
                    <option value="exclude">Exclude (Personal/Transfer)</option>
                  </select>
                  <button
                    type="button"
                    onClick={handleApplyBulkUpdate}
                    className="bg-[#006EFF] hover:bg-[#0057CC] text-white rounded px-3 py-1 font-medium cursor-pointer"
                  >
                    {bulkApplyToMerchant && selectedMerchantMatchInfo.extraMatchCount > 0
                      ? `Apply to All (${selectedMerchantMatchInfo.matchCount})`
                      : "Apply"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedIds(new Set());
                      setBulkCategory("");
                      setBulkLine("");
                      setBulkIncluded("");
                      setBulkBarError(null);
                    }}
                    className="text-slate-600 hover:text-slate-900 ml-auto cursor-pointer"
                  >
                    Clear
                  </button>
                </div>

                {bulkBarError && (
                  <div className="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2.5 py-1">
                    {bulkBarError}
                  </div>
                )}

                {selectedMerchantMatchInfo.merchantLabels.length > 0 && (
                  <label className="inline-flex items-center gap-2 text-[12px] text-slate-800 cursor-pointer w-fit">
                    <input
                      type="checkbox"
                      checked={bulkApplyToMerchant}
                      onChange={(e) => setBulkApplyToMerchant(e.target.checked)}
                      className="rounded border-[#006EFF]/50 text-[#006EFF] cursor-pointer"
                    />
                    <span>
                      Auto-apply to all{" "}
                      <strong>{selectedMerchantMatchInfo.matchCount}</strong> charge
                      {selectedMerchantMatchInfo.matchCount === 1 ? "" : "s"} from{" "}
                      {selectedMerchantMatchInfo.merchantLabels.length === 1 ? (
                        <strong>&ldquo;{selectedMerchantMatchInfo.merchantLabels[0]}&rdquo;</strong>
                      ) : (
                        <strong>
                          {selectedMerchantMatchInfo.merchantLabels.length} selected merchants
                        </strong>
                      )}{" "}
                      &amp; remember for future statements
                      {selectedMerchantMatchInfo.reviewMatchCount > 0 && (
                        <span className="text-amber-700 font-medium">
                          {" "}
                          (clears {selectedMerchantMatchInfo.reviewMatchCount} from Needs Review)
                        </span>
                      )}
                    </span>
                  </label>
                )}
              </div>
            )}

            {/* Split View Body for Master / Monthly */}
            {(viewMode === "master" || viewMode === "monthly") && (
              <div className="flex flex-col xl:flex-row items-stretch">
                <div className="flex-1 min-w-0">
                  {viewMode === "master" ? (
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
                          </tr>
                        </thead>
                        <tbody>{renderTransactionRows(filteredTransactions)}</tbody>
                      </table>
                    </div>
                  ) : (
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
                                  <span className="text-slate-800 font-medium">
                                    Deductions: {formatUsd(group.summary.deductibleExpensesTotal)}
                                  </span>
                                  {group.summary.depositsTotal > 0 && (
                                    <span className="text-emerald-700 font-medium">
                                      Deposits: {formatUsd(group.summary.depositsTotal)}
                                    </span>
                                  )}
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
                </div>

                {renderDetailPanel()}
              </div>
            )}

            {/* VIEW 3: By Deduction Category (Schedule C Lines including 1099 Contractors) */}
            {viewMode === "categories" && (
              <div className="divide-y divide-slate-200">
                {summary.scheduleCLineTotals.length === 0 ? (
                  <div className="px-4 py-10 text-center text-[13.5px] text-slate-500">
                    No deductible expenses or 1099 entries included yet for this year.
                  </div>
                ) : (
                  summary.scheduleCLineTotals
                    .slice()
                    .sort((a, b) => b.total - a.total)
                    .map((entry) => {
                      const pct =
                        summary.totalDeductionsWith1099 > 0
                          ? (entry.total / summary.totalDeductionsWith1099) * 100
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
                              {entry.contractors.length > 0 && (
                                <div className="px-5 py-2.5 bg-[#F2F7FF]/60 border-b border-[#006EFF]/10 space-y-1 text-[12.5px]">
                                  <div className="text-[11px] font-semibold uppercase tracking-wider text-[#006EFF]">
                                    1099 Contractor Entries
                                  </div>
                                  {entry.contractors.map((c) => (
                                    <div key={c.id} className="flex items-center justify-between gap-2">
                                      <span>
                                        <strong>{c.contractorName}</strong>
                                        {c.roleOrService ? ` · ${c.roleOrService}` : ""} ({c.year})
                                      </span>
                                      <span className="font-mono font-medium tabular-nums text-slate-900">
                                        {formatUsd(c.amount)}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {entry.transactions.length > 0 && (
                                <table className="w-full border-collapse text-left">
                                  <tbody>{renderTransactionRows(entry.transactions)}</tbody>
                                </table>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                )}
              </div>
            )}

            {/* VIEW 4: Check Amount Auto-Identify Rules */}
            {viewMode === "check_rules" && (
              <div className="p-5 space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-[16px] font-semibold text-slate-900 m-0">
                      Check Amount Auto-Identify Rules
                    </h3>
                    <p className="text-[13px] text-slate-500 m-0 mt-0.5">
                      Assign recurring checks (or debits) by exact USD amount — for example, set <strong>$850.00</strong> to <strong>Office Rent · Line 21</strong> so every $850.00 check auto-identifies across all statements and future uploads.
                    </p>
                  </div>
                  {checkAmountRules.length > 0 && onApplyAllCheckRules && (
                    <button
                      type="button"
                      onClick={() => {
                        onApplyAllCheckRules();
                        setRuleFormMsg("Applied all check amount rules across your bank transactions.");
                      }}
                      className="bg-[#F2F7FF] hover:bg-[#E5F0FF] border border-[#006EFF]/30 text-[#006EFF] rounded-[8px] px-3 py-1.5 text-[12.5px] font-medium cursor-pointer shrink-0"
                    >
                      Apply All Rules Now
                    </button>
                  )}
                </div>

                <form
                  ref={ruleFormRef}
                  onSubmit={handleSaveCheckRule}
                  className="bg-[#F8FBFF] border border-[#006EFF]/20 rounded-[10px] p-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end"
                >
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Exact Amount ($)
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      placeholder="850.00"
                      value={ruleAmountInput}
                      onChange={(e) => setRuleAmountInput(e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 font-mono outline-none focus:border-[#006EFF]"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Payee / Label
                    </label>
                    <input
                      ref={ruleLabelInputRef}
                      type="text"
                      placeholder="e.g. Office Rent, Landlord, Dental Lab"
                      value={ruleLabelInput}
                      onChange={(e) => setRuleLabelInput(e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 outline-none focus:border-[#006EFF]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Category
                    </label>
                    <select
                      value={ruleCategoryInput}
                      onChange={(e) => setRuleCategoryInput(e.target.value as ReceiptCategory)}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2 py-1.5 text-[12.5px] text-slate-900 outline-none focus:border-[#006EFF]"
                    >
                      {ALL_RECEIPT_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Schedule C Line
                    </label>
                    <select
                      value={ruleLineInput}
                      onChange={(e) => setRuleLineInput(Number(e.target.value))}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2 py-1.5 text-[12.5px] text-slate-900 outline-none focus:border-[#006EFF]"
                    >
                      {SCHEDULE_C_SECTIONS.map((s) => (
                        <option key={s.line} value={s.line}>
                          {s.line}. {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <button
                      type="submit"
                      className="w-full bg-[#006EFF] hover:bg-[#0057CC] text-white rounded-[7px] px-3 py-1.5 text-[13px] font-medium cursor-pointer"
                    >
                      {ruleEditingId ? "Update Rule" : "Save & Apply"}
                    </button>
                  </div>

                  <div className="md:col-span-6 flex flex-wrap items-center gap-4 text-[12px] text-slate-600 pt-1">
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name="ruleMatchType"
                        checked={ruleMatchType === "check_only"}
                        onChange={() => setRuleMatchType("check_only")}
                      />
                      Match checks only
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="radio"
                        name="ruleMatchType"
                        checked={ruleMatchType === "any_debit"}
                        onChange={() => setRuleMatchType("any_debit")}
                      />
                      Match any debit of this exact amount
                    </label>
                    <label className="flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={ruleIncluded}
                        onChange={(e) => setRuleIncluded(e.target.checked)}
                      />
                      Include in Schedule C deductions
                    </label>
                    {ruleEditingId && (
                      <button
                        type="button"
                        onClick={() => {
                          setRuleEditingId(null);
                          setRuleAmountInput("");
                          setRuleLabelInput("");
                        }}
                        className="text-slate-500 hover:underline cursor-pointer ml-auto"
                      >
                        Cancel edit
                      </button>
                    )}
                  </div>
                </form>

                {ruleFormMsg && (
                  <div className="text-[12.5px] bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-[8px] px-3 py-2">
                    {ruleFormMsg}
                  </div>
                )}

                {/* Saved Rules Table */}
                {checkAmountRules.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500">
                      Saved Auto-Identify Rules ({checkAmountRules.length})
                    </div>
                    <div className="overflow-x-auto border border-slate-200 rounded-[10px]">
                      <table className="w-full text-left border-collapse text-[13px]">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500">
                            <th className="px-3.5 py-2">Amount</th>
                            <th className="px-3.5 py-2">Payee / Label</th>
                            <th className="px-3.5 py-2">Category</th>
                            <th className="px-3.5 py-2">Schedule C Line</th>
                            <th className="px-3.5 py-2">Matches</th>
                            <th className="px-3.5 py-2 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {checkAmountRules.map((rule) => {
                            const sec = getScheduleCSectionInfo(rule.scheduleCLine);
                            return (
                              <tr key={rule.id} className="hover:bg-[#F2F7FF]/50">
                                <td className="px-3.5 py-2.5 font-mono font-semibold tabular-nums text-slate-900">
                                  {formatUsd(rule.amountCents / 100)}
                                </td>
                                <td className="px-3.5 py-2.5 font-medium text-slate-900">
                                  {rule.label}
                                </td>
                                <td className="px-3.5 py-2.5 text-slate-600">{rule.category}</td>
                                <td className="px-3.5 py-2.5 text-slate-700">
                                  {sec.line}. {sec.name}
                                </td>
                                <td className="px-3.5 py-2.5 text-[12px] text-slate-500">
                                  {rule.matchType === "check_only" ? "Checks only" : "Any debit"}
                                </td>
                                <td className="px-3.5 py-2.5 text-right whitespace-nowrap space-x-3">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRuleEditingId(rule.id);
                                      setRuleAmountInput((rule.amountCents / 100).toFixed(2));
                                      setRuleLabelInput(rule.label);
                                      setRuleCategoryInput(rule.category);
                                      setRuleLineInput(rule.scheduleCLine);
                                      setRuleMatchType(rule.matchType);
                                      setRuleIncluded(rule.includedInScheduleC);
                                    }}
                                    className="text-[12px] text-[#006EFF] hover:underline cursor-pointer"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => onDeleteCheckAmountRule?.(rule.id)}
                                    className="text-[12px] text-red-600 hover:underline cursor-pointer"
                                  >
                                    Delete
                                  </button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Detected Recurring Check Amounts from Uploaded Statements */}
                <div className="space-y-2">
                  <div className="text-[12px] font-semibold uppercase tracking-wider text-slate-500">
                    Check Amounts Detected in Your Statements ({recurringChecks.length})
                  </div>
                  {recurringChecks.length === 0 ? (
                    <div className="border border-slate-200 rounded-[10px] p-6 text-center text-[13px] text-slate-500">
                      Upload bank statements containing cleared checks to see recurring check amounts here.
                    </div>
                  ) : (
                    <div className="overflow-x-auto border border-slate-200 rounded-[10px]">
                      <table className="w-full text-left border-collapse text-[13px]">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500">
                            <th className="px-3.5 py-2">Amount</th>
                            <th className="px-3.5 py-2">Count</th>
                            <th className="px-3.5 py-2">Sample Checks</th>
                            <th className="px-3.5 py-2">Current Label / Rule</th>
                            <th className="px-3.5 py-2 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {recurringChecks.map((grp) => (
                            <tr key={grp.amountCents} className="hover:bg-[#F2F7FF]/50">
                              <td className="px-3.5 py-2.5 font-mono font-semibold tabular-nums text-slate-900">
                                {formatUsd(grp.amount)}
                              </td>
                              <td className="px-3.5 py-2.5 tabular-nums text-slate-700">
                                {grp.count}×
                              </td>
                              <td className="px-3.5 py-2.5 font-mono text-[12px] text-slate-500">
                                {grp.sampleCheckNumbers.length > 0
                                  ? grp.sampleCheckNumbers.join(", ")
                                  : "Unnumbered"}
                              </td>
                              <td className="px-3.5 py-2.5 text-[12.5px]">
                                {grp.existingRule ? (
                                  <span className="text-emerald-700 font-medium">
                                    Rule: {grp.existingRule.label} (Line {grp.existingRule.scheduleCLine})
                                  </span>
                                ) : (
                                  <span className="text-slate-500">
                                    {grp.currentLabels.join(", ") || "Check Cleared"}
                                  </span>
                                )}
                              </td>
                              <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRuleEditingId(grp.existingRule?.id || null);
                                    setRuleAmountInput((grp.amountCents / 100).toFixed(2));
                                    setRuleLabelInput(grp.existingRule?.label || "Office Rent");
                                    setRuleCategoryInput(
                                      grp.existingRule?.category || "Office & Utilities"
                                    );
                                    setRuleLineInput(grp.existingRule?.scheduleCLine || 21);
                                    setRuleMatchType(grp.existingRule?.matchType || "check_only");
                                    setRuleIncluded(grp.existingRule?.includedInScheduleC ?? true);
                                    setRuleFormMsg(null);
                                    ruleFormRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
                                    setTimeout(() => {
                                      ruleLabelInputRef.current?.focus();
                                      ruleLabelInputRef.current?.select();
                                    }, 120);
                                  }}
                                  className="text-[12px] font-medium text-[#006EFF] hover:underline cursor-pointer"
                                >
                                  {grp.existingRule ? "Edit Rule" : "Set Auto-Label"}
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* VIEW 5: 1099 Contractors & Non-Employee Deductions */}
            {viewMode === "contractors" && (
              <div className="p-5 space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-[16px] font-semibold text-slate-900 m-0">
                      1099 Contractors &amp; Employees ({effectiveYear === "all" ? "All Years" : `Tax Year ${effectiveYear}`})
                    </h3>
                    <p className="text-[13px] text-slate-500 m-0 mt-0.5">
                      Add annual totals paid to 1099 contractors or employees. Included entries automatically count as deductions on <strong>Schedule C Line 10 (Contract Labor)</strong> or <strong>Line 29 (Wages)</strong>. Store only the last 4 digits of a TIN/SSN.
                    </p>
                  </div>
                  <div className="text-right tabular-nums">
                    <div className="text-[11px] uppercase tracking-wider text-slate-500">
                      Total 1099 Deductions
                    </div>
                    <div className="text-[20px] font-semibold text-[#006EFF]">
                      {formatUsd(summary.contractor1099Total)}
                    </div>
                  </div>
                </div>

                <form
                  onSubmit={handleSaveContractor}
                  className="bg-[#F8FBFF] border border-[#006EFF]/20 rounded-[10px] p-4 grid grid-cols-1 md:grid-cols-6 gap-3 items-end"
                >
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Tax Year
                    </label>
                    <input
                      type="text"
                      maxLength={4}
                      placeholder="2021"
                      value={cYear}
                      onChange={(e) => setCYear(e.target.value.replace(/\D/g, "").slice(0, 4))}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 font-mono outline-none focus:border-[#006EFF]"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Contractor / Employee Name
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Maria Lopez"
                      value={cName}
                      onChange={(e) => setCName(e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 outline-none focus:border-[#006EFF]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Role / Service
                    </label>
                    <input
                      type="text"
                      placeholder="Dental Assistant"
                      value={cRole}
                      onChange={(e) => setCRole(e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 outline-none focus:border-[#006EFF]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      TIN Last 4
                    </label>
                    <input
                      type="text"
                      maxLength={4}
                      placeholder="1234"
                      value={cTinLast4}
                      onChange={(e) => setCTinLast4(e.target.value.replace(/\D/g, "").slice(0, 4))}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 font-mono outline-none focus:border-[#006EFF]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Annual Amount ($)
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      placeholder="12000.00"
                      value={cAmount}
                      onChange={(e) => setCAmount(e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 font-mono outline-none focus:border-[#006EFF]"
                    />
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Schedule C Line
                    </label>
                    <select
                      value={cLine}
                      onChange={(e) => setCLine(Number(e.target.value))}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2 py-1.5 text-[12.5px] text-slate-900 outline-none focus:border-[#006EFF]"
                    >
                      <option value={10}>10. Contract Labor (1099-NEC)</option>
                      <option value={29}>29. Wages (Employees)</option>
                      <option value={14}>14. Legal &amp; Professional Fees</option>
                      <option value={7}>7. Accounting</option>
                    </select>
                  </div>

                  <div className="md:col-span-2">
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">
                      Notes
                    </label>
                    <input
                      type="text"
                      placeholder="Optional memo or check reference"
                      value={cNotes}
                      onChange={(e) => setCNotes(e.target.value)}
                      className="w-full bg-white border border-slate-200 rounded-[7px] px-2.5 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 outline-none focus:border-[#006EFF]"
                    />
                  </div>

                  <div className="flex items-center gap-3 text-[12px] text-slate-600 pb-1.5">
                    <label className="flex items-center gap-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cIncluded}
                        onChange={(e) => setCIncluded(e.target.checked)}
                      />
                      Deduct
                    </label>
                    <label className="flex items-center gap-1 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cVerified}
                        onChange={(e) => setCVerified(e.target.checked)}
                      />
                      Verified
                    </label>
                  </div>

                  <div>
                    <button
                      type="submit"
                      className="w-full bg-[#006EFF] hover:bg-[#0057CC] text-white rounded-[7px] px-3 py-1.5 text-[13px] font-medium cursor-pointer"
                    >
                      {cEditingId ? "Update 1099" : "+ Add 1099 Entry"}
                    </button>
                  </div>
                </form>

                {cFormMsg && (
                  <div className="text-[12.5px] bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-[8px] px-3 py-2">
                    {cFormMsg}
                  </div>
                )}

                {yearContractors.length === 0 ? (
                  <div className="border border-slate-200 rounded-[10px] p-6 text-center text-[13px] text-slate-500">
                    No 1099 contractor or employee entries added yet for this year.
                  </div>
                ) : (
                  <div className="overflow-x-auto border border-slate-200 rounded-[10px]">
                    <table className="w-full text-left border-collapse text-[13px]">
                      <thead>
                        <tr className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wider text-slate-500">
                          <th className="px-3.5 py-2">Year</th>
                          <th className="px-3.5 py-2">Contractor / Service</th>
                          <th className="px-3.5 py-2">TIN</th>
                          <th className="px-3.5 py-2">Schedule C Line</th>
                          <th className="px-3.5 py-2 text-right">Amount</th>
                          <th className="px-3.5 py-2 text-center">Status</th>
                          <th className="px-3.5 py-2 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {yearContractors.map((c) => {
                          const sec = getScheduleCSectionInfo(c.scheduleCLine);
                          return (
                            <tr key={c.id} className="hover:bg-[#F2F7FF]/50">
                              <td className="px-3.5 py-2.5 font-mono text-[12px] text-slate-700">
                                {c.year}
                              </td>
                              <td className="px-3.5 py-2.5">
                                <div className="font-medium text-slate-900">{c.contractorName}</div>
                                <div className="text-[11.5px] text-slate-500">
                                  {c.roleOrService || "1099 Contractor"}
                                  {c.notes ? ` · ${c.notes}` : ""}
                                </div>
                                {c.amount >= 600 && (
                                  <div className="text-[11px] text-amber-700 font-medium mt-0.5">
                                    $600+ paid — Form 1099-NEC filing reminder
                                  </div>
                                )}
                              </td>
                              <td className="px-3.5 py-2.5 font-mono text-[12px] text-slate-500">
                                {c.tinLast4 ? `••••${c.tinLast4}` : "—"}
                              </td>
                              <td className="px-3.5 py-2.5 text-[12.5px] text-slate-700">
                                {sec.line}. {sec.name}
                              </td>
                              <td className="px-3.5 py-2.5 text-right font-mono font-semibold tabular-nums text-slate-900">
                                {formatUsd(c.amount)}
                              </td>
                              <td className="px-3.5 py-2.5 text-center whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() =>
                                    onUpsertContractor1099?.({
                                      id: c.id,
                                      year: c.year,
                                      contractorName: c.contractorName,
                                      roleOrService: c.roleOrService,
                                      tinLast4: c.tinLast4,
                                      amount: c.amount,
                                      scheduleCLine: c.scheduleCLine,
                                      includedInScheduleC: !c.includedInScheduleC,
                                      verified: c.verified,
                                      notes: c.notes,
                                    })
                                  }
                                  className={`text-[11px] font-medium px-2 py-0.5 rounded border cursor-pointer ${
                                    c.includedInScheduleC
                                      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                      : "border-slate-200 bg-white text-slate-500"
                                  }`}
                                >
                                  {c.includedInScheduleC ? "Included" : "Excluded"}
                                </button>
                              </td>
                              <td className="px-3.5 py-2.5 text-right whitespace-nowrap space-x-3">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCEditingId(c.id);
                                    setCYear(c.year);
                                    setCName(c.contractorName);
                                    setCRole(c.roleOrService);
                                    setCTinLast4(c.tinLast4);
                                    setCAmount(c.amount.toFixed(2));
                                    setCLine(c.scheduleCLine);
                                    setCIncluded(c.includedInScheduleC);
                                    setCVerified(c.verified);
                                    setCNotes(c.notes);
                                  }}
                                  className="text-[12px] text-[#006EFF] hover:underline cursor-pointer"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onDeleteContractor1099?.(c.id)}
                                  className="text-[12px] text-red-600 hover:underline cursor-pointer"
                                >
                                  Delete
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* VIEW 6: Uploaded Statements & Reconciliation */}
            {viewMode === "statements" && (
              <div>
                {/* Statements Filter & Bulk Delete Toolbar */}
                <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5 text-[12.5px]">
                    <label className="text-slate-600 font-medium" htmlFor="stmt-year-filter">
                      Year:
                    </label>
                    <select
                      id="stmt-year-filter"
                      value={effectiveStmtYear}
                      onChange={(e) => {
                        setSelectedYear(e.target.value);
                        setSelectedStmtIds(new Set());
                        setConfirmBulkDeleteStmts(false);
                      }}
                      className="bg-white border border-slate-200 text-slate-800 rounded-[7px] px-2.5 py-1 text-[12.5px] font-medium outline-none focus:border-[#006EFF]"
                    >
                      <option value="all">All Years ({statements.length})</option>
                      {statementYears.map((yr) => {
                        const cnt = statements.filter((s) => (s.statementYear || "Unknown") === yr).length;
                        return (
                          <option key={yr} value={yr}>
                            {yr === "Unknown" ? "Unknown Year" : `Tax Year ${yr}`} ({cnt})
                          </option>
                        );
                      })}
                    </select>
                    <span className="text-slate-500">
                      Showing <strong className="text-slate-800">{filteredStatements.length}</strong> statement{filteredStatements.length === 1 ? "" : "s"}
                    </span>
                    {filteredStatements.length > 0 && (
                      <button
                        type="button"
                        onClick={toggleSelectAllFilteredStatements}
                        className="text-[#006EFF] hover:underline font-medium cursor-pointer"
                      >
                        {filteredStatements.every((s) => selectedStmtIds.has(s.id))
                          ? "Clear selection"
                          : `Select all (${filteredStatements.length})`}
                      </button>
                    )}
                  </div>

                  {selectedStmtVisibleIds.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[12px] text-slate-700 font-medium">
                        {selectedStmtVisibleIds.length} selected ({selectedStmtTxCount} line item{selectedStmtTxCount === 1 ? "" : "s"})
                      </span>
                      {confirmBulkDeleteStmts ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={handleConfirmBulkDeleteStatements}
                            className="bg-red-600 hover:bg-red-700 text-white rounded-[7px] px-3 py-1 text-[12px] font-medium cursor-pointer"
                          >
                            Confirm Delete ({selectedStmtVisibleIds.length})
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmBulkDeleteStmts(false)}
                            className="bg-white border border-slate-200 text-slate-600 hover:text-slate-800 rounded-[7px] px-2.5 py-1 text-[12px] cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmBulkDeleteStmts(true)}
                          className="bg-red-50 hover:bg-red-100 border border-red-200 text-red-700 rounded-[7px] px-3 py-1 text-[12px] font-medium cursor-pointer"
                        >
                          Delete Selected ({selectedStmtVisibleIds.length})
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-[13px]">
                    <thead>
                      <tr className="border-b border-slate-200 bg-slate-50 text-[11.5px] font-semibold uppercase tracking-wider text-slate-500">
                        <th className="px-3 py-2.5 w-9">
                          <input
                            type="checkbox"
                            checked={
                              filteredStatements.length > 0 &&
                              filteredStatements.every((s) => selectedStmtIds.has(s.id))
                            }
                            onChange={toggleSelectAllFilteredStatements}
                            className="rounded border-slate-300 text-[#006EFF] cursor-pointer"
                            aria-label="Select all visible statements"
                          />
                        </th>
                        <th className="px-3 py-2.5">Statement / File</th>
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
                      {filteredStatements.length === 0 ? (
                        <tr>
                          <td colSpan={9} className="px-4 py-10 text-center text-[13.5px] text-slate-500">
                            No statements uploaded for this year filter.
                          </td>
                        </tr>
                      ) : (
                        filteredStatements.map((stmt) => {
                          const isChecked = selectedStmtIds.has(stmt.id);
                          return (
                            <tr
                              key={stmt.id}
                              className={
                                isChecked
                                  ? "bg-[#E5F0FF]/55 hover:bg-[#E5F0FF]/70"
                                  : "hover:bg-[#F2F7FF]/50"
                              }
                            >
                              <td className="px-3 py-3 align-top">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => toggleSelectStatement(stmt.id)}
                                  className="rounded border-slate-300 text-[#006EFF] cursor-pointer mt-1"
                                  aria-label={`Select statement ${stmt.fileName}`}
                                />
                              </td>
                              <td className="px-3 py-3">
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
                                        if (activeTx && activeTx.statementId === stmt.id) {
                                          setActiveTxId(null);
                                        }
                                        onDeleteStatement(stmt.id);
                                        setSelectedStmtIds((prev) => {
                                          const next = new Set(prev);
                                          next.delete(stmt.id);
                                          return next;
                                        });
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
                                  <div className="inline-flex items-center gap-3">
                                    <button
                                      type="button"
                                      onClick={() => handleExportSingleStatementCsv(stmt)}
                                      className="text-[12px] text-[#006EFF] hover:underline cursor-pointer"
                                      title="Export detailed IRS audit CSV for this statement only"
                                    >
                                      Audit CSV
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteStmtId(stmt.id)}
                                      className="text-[12px] text-red-600 hover:underline cursor-pointer"
                                    >
                                      Delete
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
