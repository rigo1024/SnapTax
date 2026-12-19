import crypto from "crypto";
import type { BankStatementDoc, BankTransaction } from "../types.ts";
import {
  classifyBankTransaction,
  extractBankReferenceDetails,
  inferBankTxDirection,
  type VendorCategoryRuleMap,
} from "../utils/categorizer.ts";

interface TextRun {
  str: string;
  x: number;
  y: number;
  width: number;
}

interface TextLine {
  y: number;
  runs: TextRun[];
  text: string;
}

interface ColumnLayout {
  dateMaxX: number;
  checkMinX: number;
  checkMaxX: number;
  descMinX: number;
  descMaxX: number;
  depositMinX: number;
  depositMaxX: number;
  withdrawalMinX: number;
  withdrawalMaxX: number;
  balanceMinX: number;
  singleAmountMode: boolean;
}

const DEFAULT_BBVA_LAYOUT: ColumnLayout = {
  dateMaxX: 68,
  checkMinX: 68,
  checkMaxX: 118,
  descMinX: 118,
  descMaxX: 325,
  depositMinX: 325,
  depositMaxX: 392,
  withdrawalMinX: 392,
  withdrawalMaxX: 458,
  balanceMinX: 458,
  singleAmountMode: false,
};

const MONTH_MAP: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseMoney(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s+/g, "").replace(/[$,+]/g, "");
  if (!cleaned) return null;
  const trailingMinus = cleaned.endsWith("-");
  const numericStr = trailingMinus ? `-${cleaned.slice(0, -1)}` : cleaned;
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(numericStr)) return null;
  const val = Number.parseFloat(numericStr);
  return Number.isFinite(val) ? val : null;
}

function isMoneyToken(str: string): boolean {
  const s = str.trim();
  return /^[-+]?\s*\$?\s*[\d,]+\.\d{2}-?$/.test(s);
}

function parseLongDate(str: string): string | null {
  const m = str.match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\s+(\d{1,2}),?\s+(\d{4})\b/i
  );
  if (!m) return null;
  const month = MONTH_MAP[m[1].toLowerCase()];
  if (!month) return null;
  const day = Number.parseInt(m[2], 10);
  const year = Number.parseInt(m[3], 10);
  if (day < 1 || day > 31 || year < 1990 || year > 2100) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function parseShortDateToken(str: string): { month: number; day: number; year?: number } | null {
  const s = str.trim();
  const m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (!m) return null;
  const month = Number.parseInt(m[1], 10);
  const day = Number.parseInt(m[2], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  let year: number | undefined;
  if (m[3]) {
    const rawY = Number.parseInt(m[3], 10);
    year = m[3].length === 2 ? (rawY >= 70 ? 1900 + rawY : 2000 + rawY) : rawY;
  }
  return { month, day, year };
}

function resolveTxDate(
  token: { month: number; day: number; year?: number },
  statementStart: string | null,
  statementEnd: string | null
): { date: string | null; monthKey: string; year: string } {
  let year = token.year;
  if (!year) {
    if (statementStart && statementEnd) {
      const startY = Number.parseInt(statementStart.slice(0, 4), 10);
      const startM = Number.parseInt(statementStart.slice(5, 7), 10);
      const endY = Number.parseInt(statementEnd.slice(0, 4), 10);
      if (startY === endY) {
        year = startY;
      } else {
        // Handle Dec-Jan rollover statements
        year = token.month >= startM ? startY : endY;
      }
    } else if (statementEnd) {
      year = Number.parseInt(statementEnd.slice(0, 4), 10);
    } else if (statementStart) {
      year = Number.parseInt(statementStart.slice(0, 4), 10);
    } else {
      year = new Date().getFullYear();
    }
  }
  const date = `${year}-${pad2(token.month)}-${pad2(token.day)}`;
  return { date, monthKey: `${year}-${pad2(token.month)}`, year: String(year) };
}

function groupRunsIntoLines(runs: TextRun[]): TextLine[] {
  const sorted = [...runs]
    .filter((r) => r.str.trim().length > 0)
    .sort((a, b) => b.y - a.y || a.x - b.x);

  const buckets: Array<{ y: number; runs: TextRun[] }> = [];
  for (const run of sorted) {
    let target = buckets.find((b) => Math.abs(b.y - run.y) <= 2.5);
    if (!target) {
      target = { y: run.y, runs: [] };
      buckets.push(target);
    }
    target.runs.push(run);
  }

  return buckets
    .sort((a, b) => b.y - a.y)
    .map((b) => {
      const orderedRuns = b.runs.sort((r1, r2) => r1.x - r2.x);
      return {
        y: b.y,
        runs: orderedRuns,
        text: orderedRuns
          .map((r) => r.str.trim())
          .join(" ")
          .replace(/\s+/g, " ")
          .trim(),
      };
    });
}

function detectColumnLayout(lines: TextLine[], currentIdx: number): ColumnLayout | null {
  const line = lines[currentIdx];
  const lower = line.text.toLowerCase();

  // Never mistake a dated transaction row immediately beneath a table header for a wrapped header!
  if (line.runs.length > 0 && parseShortDateToken(line.runs[0].str)) {
    return null;
  }
  if (!/\bdescription\b/.test(lower)) {
    return null;
  }

  // Combine with preceding line for wrapped headers like "Check/\nSerial #" or "Deposits/\nCredits"
  const windowLines = [line];
  if (currentIdx > 0 && Math.abs(lines[currentIdx - 1].y - line.y) <= 18) {
    windowLines.unshift(lines[currentIdx - 1]);
  }
  const combinedText = windowLines
    .map((l) => l.text.toLowerCase())
    .join(" ");

  const hasDep = /\bdeposits?\b|\bcredits?\b|\badditions?\b/.test(combinedText);
  const hasWd = /\bwithdrawals?\b|\bdebits?\b|\bsubtractions?\b/.test(combinedText);
  const hasSingleAmt = /\bamount\b/.test(combinedText) && !hasDep && !hasWd;
  if (!hasDep && !hasWd && !hasSingleAmt) return null;

  // Gather header tokens across the header window
  const allRuns = windowLines.flatMap((l) => l.runs);
  const findX = (re: RegExp): { x: number; right: number } | null => {
    const match = allRuns.find((r) => re.test(r.str.toLowerCase()));
    if (!match) return null;
    return { x: match.x, right: match.x + Math.max(match.width, 20) };
  };

  const datePos = findX(/\bdate\b/);
  const checkPos = findX(/\bcheck\b|\bserial\b/);
  const descPos = findX(/\bdescription\b|\btransaction\b/);
  const depPos = findX(/\bdeposits?\b|\bcredits?\b/);
  const wdPos = findX(/\bwithdrawals?\b|\bdebits?\b/);
  const amtPos = findX(/\bamount\b/);
  const balPos = findX(/\bbalance\b/);

  // Ignore summary rows that merely mention "Balance" or "Credits" without a date header
  if (!datePos && !lower.includes("date")) return null;

  const descMinX = descPos
    ? checkPos
      ? Math.min(descPos.x - 4, (checkPos.right + descPos.x) / 2)
      : descPos.x - 6
    : 118;

  const dateMaxX = checkPos
    ? Math.max(datePos ? datePos.right + 2 : 55, (datePos ? datePos.x + checkPos.x : 110) / 2)
    : descMinX - 4;

  const checkMinX = dateMaxX;
  const checkMaxX = checkPos ? descMinX : dateMaxX;

  if (hasSingleAmt && amtPos) {
    const amtStart = amtPos.x - 20;
    const balStart = balPos ? Math.max(balPos.x - 16, amtPos.right + 6) : 9999;
    return {
      dateMaxX,
      checkMinX,
      checkMaxX,
      descMinX,
      descMaxX: amtStart,
      depositMinX: amtStart,
      depositMaxX: balStart,
      withdrawalMinX: amtStart,
      withdrawalMaxX: balStart,
      balanceMinX: balStart,
      singleAmountMode: true,
    };
  }

  // Dual column mode (Deposits/Credits & Withdrawals/Debits)
  // Remember amounts are right-aligned under their header labels, so left edge of Deposits column
  // starts slightly before the label's left edge.
  const depX = depPos ? depPos.x : 335;
  const wdX = wdPos ? wdPos.x : 400;
  const balX = balPos ? balPos.x : 470;

  // Compute safe cutoffs just to the left of each right-aligned column's typical values
  const depLeft = Math.max(descPos ? descPos.x + 80 : 280, depX - 18);
  const wdLeft = Math.max(depLeft + 40, wdX - 10);
  const balLeft = Math.max(wdLeft + 45, balX - 10);

  return {
    dateMaxX,
    checkMinX,
    checkMaxX,
    descMinX,
    descMaxX: depLeft,
    depositMinX: depLeft,
    depositMaxX: wdLeft,
    withdrawalMinX: wdLeft,
    withdrawalMaxX: balLeft,
    balanceMinX: balLeft,
    singleAmountMode: false,
  };
}

function isStopLine(lower: string): boolean {
  return (
    /^ending\s+balance\b/.test(lower) ||
    /^totals?\b/.test(lower) ||
    /^summary\s+of\s+checks\b/.test(lower) ||
    /^checks\s+listed\s+are\s+also\b/.test(lower) ||
    /^how\s+to\s+balance\s+your\s+account\b/.test(lower) ||
    /^balancing\s+your\s+register\b/.test(lower) ||
    /^please\s+note,\s*certain\s+fees\b/.test(lower) ||
    /^\*\s*the\s+date\s+provided\b/.test(lower) ||
    /^page\s+\d+\s+of\s+\d+\b/.test(lower) ||
    /^daily\s+balance\s+summary\b/.test(lower) ||
    /^overdraft\s+protection\b/.test(lower)
  );
}

function extractHeaderMetadata(allPagesText: string[], page1Lines: TextLine[], fileName: string) {
  const joined = allPagesText.join("\n");

  // Bank name
  let bankName = "Bank Statement";
  if (/\bbbva\b/i.test(joined)) bankName = "BBVA";
  else if (/\bpnc\s+bank\b|\bpnc\b/i.test(joined)) bankName = "PNC Bank";
  else if (/\bchase\b|\bjpmorgan\b/i.test(joined)) bankName = "Chase";
  else if (/\bbank\s+of\s+america\b|\bbofa\b/i.test(joined)) bankName = "Bank of America";
  else if (/\bwells\s+fargo\b/i.test(joined)) bankName = "Wells Fargo";
  else if (/\bcitibank\b|\bciti\b/i.test(joined)) bankName = "Citibank";
  else if (/\bfrost\s+bank\b/i.test(joined)) bankName = "Frost Bank";
  else if (/\blone\s+star\s+national\b/i.test(joined)) bankName = "Lone Star National Bank";
  else if (/\bvantage\s+bank\b/i.test(joined)) bankName = "Vantage Bank";
  else if (/\bplains\s*capital\b/i.test(joined)) bankName = "PlainsCapital Bank";
  else if (/\bibc\s+bank\b/i.test(joined)) bankName = "IBC Bank";
  else if (/\bmercury\b/i.test(joined)) bankName = "Mercury";
  else if (/\brelay\b/i.test(joined)) bankName = "Relay";
  else if (/\bcapital\s+one\b/i.test(joined)) bankName = "Capital One";

  // Statement period dates
  let statementStart: string | null = null;
  let statementEnd: string | null = null;

  const periodMatch = joined.match(
    /Beginning\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4})\s*[-–to]+\s*(?:Ending\s+)?([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i
  );
  if (periodMatch) {
    statementStart = parseLongDate(periodMatch[1]);
    statementEnd = parseLongDate(periodMatch[2]);
  }
  if (!statementStart || !statementEnd) {
    const genericPeriod = joined.match(
      /(?:Statement\s+Period|For\s+the\s+period|Period)\s*:?\s*([A-Za-z]+\s+\d{1,2},?\s+\d{4})\s*(?:through|to|[-–])\s*([A-Za-z]+\s+\d{1,2},?\s+\d{4})/i
    );
    if (genericPeriod) {
      statementStart = parseLongDate(genericPeriod[1]);
      statementEnd = parseLongDate(genericPeriod[2]);
    }
  }
  if (!statementStart || !statementEnd) {
    const numericPeriod = joined.match(
      /(\d{1,2}\/\d{1,2}\/\d{2,4})\s*(?:through|to|[-–])\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i
    );
    if (numericPeriod) {
      const s = parseShortDateToken(numericPeriod[1]);
      const e = parseShortDateToken(numericPeriod[2]);
      if (s?.year) statementStart = `${s.year}-${pad2(s.month)}-${pad2(s.day)}`;
      if (e?.year) statementEnd = `${e.year}-${pad2(e.month)}-${pad2(e.day)}`;
    }
  }

  const refDate = statementEnd || statementStart;
  const statementYear = refDate ? refDate.slice(0, 4) : "Unknown";
  const statementMonth = refDate ? refDate.slice(0, 7) : "Unknown";

  // Account number (last 4 digits)
  let accountNumberLast4 = "";
  const acctMatch =
    joined.match(/(?:Account\s+Number|Primary\s+Account)\s*:?\s*[\dX*-\s]{4,}/i) ||
    joined.match(/\bAcct(?:\s*#|\s*No\.?)?\s*:?\s*[\dX*-]{4,}/i);
  if (acctMatch) {
    const digits = acctMatch[0].replace(/\D/g, "");
    if (digits.length >= 4) {
      accountNumberLast4 = digits.slice(-4);
    }
  }

  // Account name
  let accountName = "Business Checking";
  const acctNameMatch = joined.match(
    /(BUSINESS\s+[A-Z\s]+CHECKING|COMMERCIAL\s+CHECKING|BUSINESS\s+SAVINGS|CHECKING\s+ACCOUNT)/i
  );
  if (acctNameMatch) {
    accountName = acctNameMatch[1]
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }

  // Business name
  let businessName = "";
  const inlineBizMatch = joined.match(/Account\s+Number:\s*[\dX*-]+\s*[-–]\s*([^\n]{3,60})/i);
  if (inlineBizMatch) {
    businessName = inlineBizMatch[1].trim();
  }
  if (!businessName && page1Lines.length > 0) {
    // Look in the upper mailing address block on page 1
    for (const l of page1Lines) {
      const cleaned = l.text.replace(/^\d{1,3}\s+/, "").trim();
      if (
        /\b(LLC|INC|CORP|LAB|DENTAL|SERVICES|COMPANY|CO\.?|LTD|PLLC|LP|ENTERPRISES)\b/i.test(
          cleaned
        ) &&
        !/bbva|contacting|customer service|summary of accounts|checking|p\.?o\.?\s*box|page\s+\d/i.test(
          cleaned
        ) &&
        cleaned.length <= 60
      ) {
        businessName = cleaned;
        break;
      }
    }
  }

  // Activity summary totals
  let beginningBalance: number | null = null;
  let endingBalance: number | null = null;
  let summaryDepositsTotal: number | null = null;
  let summaryDepositsCount: number | null = null;
  let summaryWithdrawalsTotal: number | null = null;
  let summaryWithdrawalsCount: number | null = null;

  const begMatch = joined.match(
    /Beginning\s+Balance(?:\s+on\s+[\d/]+)?\s+\$?([\d,]+\.\d{2})/i
  );
  if (begMatch) beginningBalance = parseMoney(begMatch[1]);

  const endMatch = joined.match(
    /Ending\s+Balance(?:\s+on\s+[\d/]+)?\s+\$?([\d,]+\.\d{2})/i
  );
  if (endMatch) endingBalance = parseMoney(endMatch[1]);

  const depSumMatch = joined.match(
    /Deposits\/Credits\s*(?:\((\d+)\))?\s*\+?\s*\$?([\d,]+\.\d{2})/i
  );
  if (depSumMatch) {
    if (depSumMatch[1]) summaryDepositsCount = Number.parseInt(depSumMatch[1], 10);
    summaryDepositsTotal = parseMoney(depSumMatch[2]);
  }

  const wdSumMatch = joined.match(
    /Withdrawals\/Debits\s*(?:\((\d+)\))?\s*[-–]?\s*\$?([\d,]+\.\d{2})/i
  );
  if (wdSumMatch) {
    if (wdSumMatch[1]) summaryWithdrawalsCount = Number.parseInt(wdSumMatch[1], 10);
    summaryWithdrawalsTotal = parseMoney(wdSumMatch[2]);
  }

  const idSeed = `${bankName}|${accountNumberLast4}|${statementStart || ""}|${statementEnd || ""}|${fileName}`;
  const statementId = `stmt_${crypto.createHash("sha256").update(idSeed).digest("hex").slice(0, 16)}`;

  return {
    statementId,
    bankName,
    accountName,
    accountNumberLast4,
    businessName: businessName || "Business Account",
    statementStart,
    statementEnd,
    statementYear,
    statementMonth,
    beginningBalance,
    endingBalance,
    summaryDepositsTotal,
    summaryDepositsCount,
    summaryWithdrawalsTotal,
    summaryWithdrawalsCount,
  };
}

interface RawExtractedTx {
  pageNumber: number;
  dateToken: { month: number; day: number; year?: number };
  checkNumber: string | null;
  descParts: string[];
  deposit: number | null;
  withdrawal: number | null;
  singleAmount: number | null;
  balance: number | null;
  sectionDirectionHint: "debit" | "credit" | null;
}

export async function parseBankStatementPdfLocally(
  pdfBuffer: Buffer,
  fileName: string,
  customRules?: VendorCategoryRuleMap
): Promise<{
  statement: BankStatementDoc;
  transactions: BankTransaction[];
  rawText: string;
  needsAiFallback: boolean;
}> {
  const { getDocumentProxy } = await import("unpdf");
  const uint8 = new Uint8Array(pdfBuffer);
  const doc = await getDocumentProxy(uint8);
  const pageCount = doc.numPages;

  const pageLinesList: TextLine[][] = [];
  const pageRawTexts: string[] = [];

  for (let p = 1; p <= pageCount; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const runs: TextRun[] = [];
    for (const item of tc.items as Array<{ str?: string; transform?: number[]; width?: number }>) {
      if (typeof item.str === "string" && item.str.trim() && Array.isArray(item.transform)) {
        runs.push({
          str: item.str,
          x: item.transform[4] ?? 0,
          y: item.transform[5] ?? 0,
          width: typeof item.width === "number" ? item.width : item.str.length * 4.2,
        });
      }
    }
    const lines = groupRunsIntoLines(runs);
    pageLinesList.push(lines);
    pageRawTexts.push(lines.map((l) => l.text).join("\n"));
  }

  const meta = extractHeaderMetadata(pageRawTexts, pageLinesList[0] || [], fileName);

  const rawTxs: RawExtractedTx[] = [];
  let activeLayout: ColumnLayout = { ...DEFAULT_BBVA_LAYOUT };
  let inTxSection = false;
  let reachedChecksSummary = false;
  let sectionDirectionHint: "debit" | "credit" | null = null;

  for (let pIdx = 0; pIdx < pageLinesList.length; pIdx++) {
    if (reachedChecksSummary) break;
    const pageNum = pIdx + 1;
    const lines = pageLinesList[pIdx];
    const pageTextLower = pageRawTexts[pIdx].toLowerCase();

    if (
      pageTextLower.includes("how to balance your account") ||
      pageTextLower.includes("balancing your register to this statement")
    ) {
      break;
    }

    let currentTx: RawExtractedTx | null = null;
    const flushTx = () => {
      if (currentTx) {
        rawTxs.push(currentTx);
        currentTx = null;
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lower = line.text.toLowerCase();

      // Detect repeating table headers
      const detected = detectColumnLayout(lines, i);
      if (detected) {
        flushTx();
        activeLayout = detected;
        inTxSection = true;
        continue;
      }

      // Section hint tracking for single-column bank PDFs (BBVA, PNC, Chase, Wells Fargo, etc.)
      if (
        /^deposits?\s+and\s+(?:other\s+)?(?:additions?|credits?)/i.test(lower) ||
        /^additions?\s+and\s+deposits?/i.test(lower)
      ) {
        flushTx();
        sectionDirectionHint = "credit";
        continue;
      }
      if (
        /^(?:banking\/)?(?:debit\s+card\s+)?withdrawals?\s+and\s+(?:other\s+)?(?:debits?|subtractions?|purchases?)/i.test(lower) ||
        /^checks?\s+and\s+(?:substitute\s+checks?|other\s+debits?)/i.test(lower) ||
        /^other\s+(?:withdrawals?|debits?)/i.test(lower)
      ) {
        flushTx();
        sectionDirectionHint = "debit";
        continue;
      }

      if (/^transaction\s+history\b/i.test(lower)) {
        inTxSection = true;
        continue;
      }

      if (inTxSection && isStopLine(lower)) {
        flushTx();
        if (
          /^summary\s+of\s+checks\b/.test(lower) ||
          /^ending\s+balance\b/.test(lower) ||
          /^totals?\b/.test(lower) ||
          /^how\s+to\s+balance\b/.test(lower)
        ) {
          if (/^summary\s+of\s+checks\b/.test(lower) || /^ending\s+balance\b/.test(lower) || /^totals?\b/.test(lower)) {
            reachedChecksSummary = true;
            break;
          }
        }
        continue;
      }

      if (!inTxSection) continue;

      // Skip wrapped header continuation words right under header row
      if (/^(?:serial\s*#|credits?|debits?|balance|date\s*\*)$/i.test(line.text.trim())) {
        continue;
      }

      // Check if line starts with a transaction date in the date column
      const firstRun = line.runs[0];
      const dateToken =
        firstRun && firstRun.x <= activeLayout.dateMaxX + 10
          ? parseShortDateToken(firstRun.str)
          : null;

      if (dateToken) {
        // Flush previous transaction before starting new one
        flushTx();

        let checkNumber: string | null = null;
        const descParts: string[] = [];
        let deposit: number | null = null;
        let withdrawal: number | null = null;
        let singleAmount: number | null = null;
        let balance: number | null = null;

        for (let rIdx = 1; rIdx < line.runs.length; rIdx++) {
          const run = line.runs[rIdx];
          const text = run.str.trim();
          if (!text) continue;
          const runMidX = run.x + Math.max(run.width, 0) / 2;
          const runEndX = run.x + Math.max(run.width, 0);

          // Check number column
          if (
            !activeLayout.singleAmountMode &&
            run.x >= activeLayout.checkMinX - 6 &&
            runEndX <= activeLayout.checkMaxX + 12 &&
            /^\d{1,8}\*?$/.test(text)
          ) {
            checkNumber = text.replace(/\*$/, "");
            continue;
          }

          // Money columns
          if (isMoneyToken(text) && runEndX >= activeLayout.descMaxX) {
            const val = parseMoney(text);
            if (val !== null) {
              if (activeLayout.singleAmountMode) {
                if (runEndX >= activeLayout.balanceMinX || runMidX >= activeLayout.balanceMinX) {
                  balance = val;
                } else {
                  singleAmount = val;
                }
              } else if (
                runEndX >= activeLayout.balanceMinX + 18 ||
                run.x >= activeLayout.balanceMinX
              ) {
                balance = val;
              } else if (
                run.x >= activeLayout.withdrawalMinX ||
                runMidX >= activeLayout.withdrawalMinX + 6
              ) {
                withdrawal = Math.abs(val);
              } else if (
                run.x >= activeLayout.depositMinX ||
                runMidX >= activeLayout.depositMinX + 6
              ) {
                deposit = Math.abs(val);
              } else {
                descParts.push(text);
              }
              continue;
            }
          }

          descParts.push(text);
        }

        currentTx = {
          pageNumber: pageNum,
          dateToken,
          checkNumber,
          descParts,
          deposit,
          withdrawal,
          singleAmount,
          balance,
          sectionDirectionHint,
        };
      } else if (currentTx) {
        // Multi-line continuation line (only take description text to the left of money columns, plus rare trailing balance)
        const contParts: string[] = [];
        for (const run of line.runs) {
          const text = run.str.trim();
          if (!text) continue;
          if (isMoneyToken(text) && run.x >= activeLayout.depositMinX) {
            const val = parseMoney(text);
            if (val !== null) {
              if (run.x >= activeLayout.balanceMinX) {
                currentTx.balance = currentTx.balance ?? val;
              } else if (
                !activeLayout.singleAmountMode &&
                run.x >= activeLayout.withdrawalMinX &&
                currentTx.withdrawal === null &&
                currentTx.deposit === null
              ) {
                currentTx.withdrawal = Math.abs(val);
              } else if (
                !activeLayout.singleAmountMode &&
                run.x >= activeLayout.depositMinX &&
                currentTx.deposit === null &&
                currentTx.withdrawal === null
              ) {
                currentTx.deposit = Math.abs(val);
              }
            }
            continue;
          }
          if (run.x >= activeLayout.descMinX - 18) {
            contParts.push(text);
          }
        }
        if (contParts.length > 0) {
          currentTx.descParts.push(contParts.join(" "));
        }
      }
    }

    flushTx();
  }

  const now = Date.now();
  const transactions: BankTransaction[] = [];
  let extractedDepositsTotal = 0;
  let extractedDepositsCount = 0;
  let extractedWithdrawalsTotal = 0;
  let extractedWithdrawalsCount = 0;

  // Deterministic per-line sequence counter so re-uploading the same PDF updates instead of duplicating
  const seenOccurrence = new Map<string, number>();

  for (const raw of rawTxs) {
    const rawDescription = raw.descParts
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

    let direction: "debit" | "credit" | null = null;
    let amount = 0;

    if (raw.deposit !== null && raw.deposit > 0) {
      direction = "credit";
      amount = round2(raw.deposit);
    } else if (raw.withdrawal !== null && raw.withdrawal > 0) {
      direction = "debit";
      amount = round2(raw.withdrawal);
    } else if (raw.singleAmount !== null && raw.singleAmount !== 0) {
      if (raw.sectionDirectionHint === "credit") {
        direction = "credit";
        amount = round2(Math.abs(raw.singleAmount));
      } else if (raw.sectionDirectionHint === "debit") {
        direction = "debit";
        amount = round2(Math.abs(raw.singleAmount));
      } else {
        direction = raw.singleAmount > 0 ? "credit" : "debit";
        amount = round2(Math.abs(raw.singleAmount));
      }
    }

    if (!direction || amount <= 0) continue;

    const descForInference =
      rawDescription || (raw.checkNumber ? `CHECK #${raw.checkNumber}` : "Bank Transaction");
    // Override wrong sign from single-column statements when description clearly indicates a debit/purchase or credit/deposit
    direction = inferBankTxDirection(descForInference, direction, raw.checkNumber);

    const resolvedDate = resolveTxDate(raw.dateToken, meta.statementStart, meta.statementEnd);
    const classification = classifyBankTransaction({
      rawDescription: descForInference,
      direction,
      checkNumber: raw.checkNumber,
      customRules,
    });
    const finalDirection = classification.direction;

    if (finalDirection === "credit") {
      extractedDepositsCount += 1;
      extractedDepositsTotal += amount;
    } else {
      extractedWithdrawalsCount += 1;
      extractedWithdrawalsTotal += amount;
    }

    const baseKey = `${meta.statementId}|${resolvedDate.date}|${raw.checkNumber || ""}|${finalDirection}|${amount.toFixed(2)}|${rawDescription.slice(0, 48)}`;
    const occ = (seenOccurrence.get(baseKey) ?? 0) + 1;
    seenOccurrence.set(baseKey, occ);
    const txId = `btx_${crypto
      .createHash("sha256")
      .update(`${baseKey}|#${occ}`)
      .digest("hex")
      .slice(0, 18)}`;

    const finalRawDescription =
      rawDescription || (raw.checkNumber ? `CHECK CLEARED #${raw.checkNumber}` : "Bank Transaction");
    const refDetails = extractBankReferenceDetails(finalRawDescription);

    transactions.push({
      id: txId,
      statementId: meta.statementId,
      statementFileName: fileName,
      pageNumber: raw.pageNumber,
      date: resolvedDate.date,
      monthKey: resolvedDate.monthKey,
      year: resolvedDate.year,
      checkNumber: raw.checkNumber,
      referenceNumber: refDetails.referenceNumber,
      transactionNumber: refDetails.transactionNumber,
      rawDescription: finalRawDescription,
      merchant: classification.merchant,
      amount,
      direction: finalDirection,
      kind: classification.kind,
      category: classification.category,
      scheduleCLine: classification.scheduleCLine,
      runningBalance: raw.balance !== null ? round2(raw.balance) : null,
      includedInScheduleC: classification.includedInScheduleC,
      verified: false,
      needsReview: classification.needsReview,
      reviewReason: classification.reviewReason,
      matchedReceiptRowId: null,
      note: "",
      updatedAt: now,
    });
  }

  extractedDepositsTotal = round2(extractedDepositsTotal);
  extractedWithdrawalsTotal = round2(extractedWithdrawalsTotal);

  const hasSummary =
    meta.summaryDepositsTotal !== null || meta.summaryWithdrawalsTotal !== null;
  const depDiff =
    meta.summaryDepositsTotal !== null
      ? round2(extractedDepositsTotal - meta.summaryDepositsTotal)
      : 0;
  const wdDiff =
    meta.summaryWithdrawalsTotal !== null
      ? round2(extractedWithdrawalsTotal - meta.summaryWithdrawalsTotal)
      : 0;
  const reconcileDelta = round2(Math.abs(depDiff) + Math.abs(wdDiff));

  let reconciles = transactions.length > 0;
  if (hasSummary) {
    reconciles = Math.abs(depDiff) <= 0.05 && Math.abs(wdDiff) <= 0.05;
  }

  const needsAiFallback =
    transactions.length === 0 || (hasSummary && !reconciles);

  const statement: BankStatementDoc = {
    id: meta.statementId,
    fileName,
    bankName: meta.bankName,
    accountName: meta.accountName,
    accountNumberLast4: meta.accountNumberLast4,
    businessName: meta.businessName,
    statementStart: meta.statementStart,
    statementEnd: meta.statementEnd,
    statementYear: meta.statementYear,
    statementMonth: meta.statementMonth,
    beginningBalance: meta.beginningBalance,
    endingBalance: meta.endingBalance,
    summaryDepositsTotal: meta.summaryDepositsTotal,
    summaryDepositsCount: meta.summaryDepositsCount,
    summaryWithdrawalsTotal: meta.summaryWithdrawalsTotal,
    summaryWithdrawalsCount: meta.summaryWithdrawalsCount,
    extractedDepositsTotal,
    extractedDepositsCount,
    extractedWithdrawalsTotal,
    extractedWithdrawalsCount,
    reconciles,
    reconcileDelta,
    pageCount,
    txCount: transactions.length,
    parseMethod: "local_pdf",
    uploadedAt: now,
    updatedAt: now,
  };

  return {
    statement,
    transactions,
    rawText: pageRawTexts.join("\n\n--- PAGE BREAK ---\n\n"),
    needsAiFallback,
  };
}
