import fs from "fs";
import path from "path";
import { createWorker, type Worker } from "tesseract.js";
import { extractText } from "unpdf";

export interface LocalParsedReceipt {
  photo_index: number;
  box_2d: [number, number, number, number];
  merchant: string | null;
  date: string | null;
  time: string | null;
  item_count: number | null;
  printed_total: number | null;
  handwritten_tip: number | null;
  final_total: number | null;
  currency: string | null;
  tax: number | null;
  tax_label: string | null;
  tax_id_or_vat: string | null;
  is_tax_invoice: boolean | null;
  category: "Meals" | "Travel" | "Lodging" | "Office" | "Other";
  card_last4: string | null;
  confidence: {
    merchant: number;
    date: number;
    printed_total: number;
    handwritten_tip: number;
    currency: number;
    tax: number;
  };
  flags: Array<{ type: string; note: string }>;
  parse_method: "local_pdf" | "local_ocr";
}

export interface LocalParseAttempt {
  confident: boolean;
  reason?: string;
  receipt: LocalParsedReceipt | null;
  rawTextLength: number;
  ocrConfidence: number;
}

const TESSDATA_CACHE_DIR = "/tmp/snaptax-tessdata";
let tesseractWorkerPromise: Promise<Worker> | null = null;
let ocrQueue: Promise<unknown> = Promise.resolve();

async function getTesseractWorker(): Promise<Worker> {
  if (!tesseractWorkerPromise) {
    tesseractWorkerPromise = (async () => {
      try {
        fs.mkdirSync(TESSDATA_CACHE_DIR, { recursive: true });
      } catch {
        // ignore mkdir error
      }
      const worker = await createWorker("eng", 1, {
        cachePath: TESSDATA_CACHE_DIR,
        logger: () => {},
      });
      return worker;
    })().catch((err) => {
      tesseractWorkerPromise = null;
      throw err;
    });
  }
  return tesseractWorkerPromise;
}

function runOcrSerialized(
  imageBuffer: Buffer,
  timeoutMs = 15000
): Promise<{ text: string; confidence: number }> {
  const task = ocrQueue.then(async () => {
    const worker = await getTesseractWorker();
    const recognizePromise = worker.recognize(imageBuffer);
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("Local OCR timed out")), timeoutMs);
    });
    const result = await Promise.race([recognizePromise, timeoutPromise]);
    return {
      text: result.data.text || "",
      confidence: typeof result.data.confidence === "number" ? result.data.confidence : 0,
    };
  });
  // Keep queue alive even if one job fails
  ocrQueue = task.catch(() => {});
  return task;
}

const KNOWN_MERCHANTS: Array<{
  pattern: RegExp;
  name: string;
  category: "Meals" | "Travel" | "Lodging" | "Office" | "Other";
}> = [
  { pattern: /\bhome\s*depot\b/i, name: "The Home Depot", category: "Office" },
  { pattern: /\blowe'?s\b/i, name: "Lowe's", category: "Office" },
  { pattern: /\bharbor\s*freight\b/i, name: "Harbor Freight Tools", category: "Office" },
  { pattern: /\bace\s*hardware\b/i, name: "Ace Hardware", category: "Office" },
  { pattern: /\btractor\s*supply\b/i, name: "Tractor Supply Co.", category: "Office" },
  { pattern: /\bsherwin[\s-]*williams\b/i, name: "Sherwin-Williams", category: "Office" },
  { pattern: /\bwal[\s-]*mart\b/i, name: "Walmart", category: "Office" },
  { pattern: /\btarget\b/i, name: "Target", category: "Office" },
  { pattern: /\bcostco\b/i, name: "Costco", category: "Office" },
  { pattern: /\bsam'?s\s*club\b/i, name: "Sam's Club", category: "Office" },
  { pattern: /\boffice\s*depot\b|\bofficemax\b/i, name: "Office Depot", category: "Office" },
  { pattern: /\bstaples\b/i, name: "Staples", category: "Office" },
  { pattern: /\bamazon\b/i, name: "Amazon", category: "Office" },
  { pattern: /\bbest\s*buy\b/i, name: "Best Buy", category: "Office" },
  { pattern: /\bapple\s*store\b|\bapple\.com\b/i, name: "Apple", category: "Office" },
  { pattern: /\bverizon\b/i, name: "Verizon", category: "Office" },
  { pattern: /\bat&t\b|\batt\b/i, name: "AT&T", category: "Office" },
  { pattern: /\bt[\s-]*mobile\b/i, name: "T-Mobile", category: "Office" },
  { pattern: /\bfedex\b/i, name: "FedEx", category: "Office" },
  { pattern: /\bups\s*store\b|\bunited\s*parcel\b/i, name: "UPS", category: "Office" },
  { pattern: /\busps\b|\bpostal\s*service\b/i, name: "USPS", category: "Office" },
  { pattern: /\bautozone\b/i, name: "AutoZone", category: "Travel" },
  { pattern: /\bo'?reilly\s*auto\b/i, name: "O'Reilly Auto Parts", category: "Travel" },
  { pattern: /\badvance\s*auto\b/i, name: "Advance Auto Parts", category: "Travel" },
  { pattern: /\bnapa\s*auto\b/i, name: "NAPA Auto Parts", category: "Travel" },
  { pattern: /\bdiscount\s*tire\b/i, name: "Discount Tire", category: "Travel" },
  { pattern: /\bjiffy\s*lube\b/i, name: "Jiffy Lube", category: "Travel" },
  { pattern: /\bbuc[\s-]*ee'?s\b/i, name: "Buc-ee's", category: "Travel" },
  { pattern: /\bshell\b/i, name: "Shell", category: "Travel" },
  { pattern: /\bchevron\b/i, name: "Chevron", category: "Travel" },
  { pattern: /\bexxon\b|\bmobil\b/i, name: "ExxonMobil", category: "Travel" },
  { pattern: /\bvalero\b/i, name: "Valero", category: "Travel" },
  { pattern: /\btexaco\b/i, name: "Texaco", category: "Travel" },
  { pattern: /\bquiktrip\b|\bqt\s*#/i, name: "QuikTrip", category: "Travel" },
  { pattern: /\blove'?s\s*travel\b/i, name: "Love's Travel Stops", category: "Travel" },
  { pattern: /\bpilot\s*flying\s*j\b|\bflying\s*j\b/i, name: "Pilot Flying J", category: "Travel" },
  { pattern: /\bcircle\s*k\b/i, name: "Circle K", category: "Travel" },
  { pattern: /\b7[\s-]*eleven\b/i, name: "7-Eleven", category: "Travel" },
  { pattern: /\buber\s*eats\b/i, name: "Uber Eats", category: "Meals" },
  { pattern: /\buber\b/i, name: "Uber", category: "Travel" },
  { pattern: /\blyft\b/i, name: "Lyft", category: "Travel" },
  { pattern: /\bsouthwest\s*air/i, name: "Southwest Airlines", category: "Travel" },
  { pattern: /\bamerican\s*air/i, name: "American Airlines", category: "Travel" },
  { pattern: /\bunited\s*air/i, name: "United Airlines", category: "Travel" },
  { pattern: /\bdelta\s*air/i, name: "Delta Air Lines", category: "Travel" },
  { pattern: /\bmarriott\b|\bcourtyard\b|\bfairfield\b/i, name: "Marriott", category: "Lodging" },
  { pattern: /\bhilton\b|\bhampton\s*inn\b|\bdoubletree\b/i, name: "Hilton", category: "Lodging" },
  { pattern: /\bholiday\s*inn\b/i, name: "Holiday Inn", category: "Lodging" },
  { pattern: /\bhyatt\b/i, name: "Hyatt", category: "Lodging" },
  { pattern: /\bairbnb\b/i, name: "Airbnb", category: "Lodging" },
  { pattern: /\bstarbucks\b/i, name: "Starbucks", category: "Meals" },
  { pattern: /\bwhataburger\b/i, name: "Whataburger", category: "Meals" },
  { pattern: /\bchick[\s-]*fil[\s-]*a\b/i, name: "Chick-fil-A", category: "Meals" },
  { pattern: /\bmcdonald'?s\b/i, name: "McDonald's", category: "Meals" },
  { pattern: /\bchipotle\b/i, name: "Chipotle", category: "Meals" },
  { pattern: /\bpanera\b/i, name: "Panera Bread", category: "Meals" },
  { pattern: /\bsubway\b/i, name: "Subway", category: "Meals" },
  { pattern: /\bchuy'?s\b/i, name: "Chuy's", category: "Meals" },
  { pattern: /\bh[\s-]*e[\s-]*b\b/i, name: "H-E-B", category: "Meals" },
  { pattern: /\bkroger\b/i, name: "Kroger", category: "Meals" },
];

const NOISE_HEADER_PATTERNS = [
  /^welcome\b/i,
  /^thank\s*you\b/i,
  /^receipt\b/i,
  /^customer\s*copy\b/i,
  /^merchant\s*copy\b/i,
  /^invoice\b/i,
  /^tax\s*invoice\b/i,
  /^order\s*#/i,
  /^store\s*#?\s*\d+/i,
  /^tel[:.\s]/i,
  /^phone[:.\s]/i,
  /^\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/,
  /^\d{1,5}\s+[a-z0-9.\s]+\b(st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|hwy|highway|pkwy|fm|tx|texas)\b/i,
  /\btx\s+\d{5}\b/i,
  /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/,
  /^www\./i,
  /^https?:\/\//i,
];

function classifyCategory(
  merchant: string | null,
  fullText: string
): "Meals" | "Travel" | "Lodging" | "Office" | "Other" {
  const combined = `${merchant || ""} ${fullText}`.toLowerCase();

  for (const known of KNOWN_MERCHANTS) {
    if (known.pattern.test(combined)) {
      return known.category;
    }
  }

  if (
    /\b(hotel|motel|inn|resort|lodging|suite|airbnb|vrbo|room\s*charge)\b/.test(
      combined
    )
  ) {
    return "Lodging";
  }
  if (
    /\b(fuel|unleaded|diesel|gallon|pump\s*#|gas\s*station|airline|flight|parking|toll|txtag|ntta|ez\s*tag|car\s*wash|tire|oil\s*change|auto\s*parts|uber|lyft|taxi)\b/.test(
      combined
    )
  ) {
    return "Travel";
  }
  if (
    /\b(restaurant|cafe|coffee|bakery|grill|taqueria|taco|bbq|barbecue|pizza|burger|bistro|diner|kitchen|steakhouse|sushi|deli|catering|lunch|dinner|breakfast)\b/.test(
      combined
    )
  ) {
    return "Meals";
  }
  if (
    /\b(hardware|lumber|tools|paint|plumbing|electrical|supply|supplies|office|paper|ink|toner|software|internet|hosting|domain|shipping|postage|freight|printing|insurance|accounting|legal)\b/.test(
      combined
    )
  ) {
    return "Office";
  }
  return "Other";
}

function detectCurrency(text: string): string {
  if (/\bEUR\b|€/.test(text)) return "EUR";
  if (/\bGBP\b|£/.test(text)) return "GBP";
  if (/\bCAD\b|C\$/.test(text)) return "CAD";
  if (/\bMXN\b/.test(text)) return "MXN";
  if (/\bAUD\b|A\$/.test(text)) return "AUD";
  if (/\bNZD\b|NZ\$/.test(text)) return "NZD";
  if (/\bJPY\b|¥/.test(text)) return "JPY";
  if (/\$|\bUSD\b|\bTX\b|\bTEXAS\b|\bUSA\b/i.test(text)) return "USD";
  return "USD";
}

function parseMoneyValue(raw: string): number | null {
  const cleaned = raw.replace(/[^0-9.,]/g, "").trim();
  if (!cleaned) return null;
  // Handle European comma decimal only if comma followed by 2 digits at end and no dot
  let normalized = cleaned;
  if (/^\d+,\d{2}$/.test(normalized)) {
    normalized = normalized.replace(",", ".");
  } else {
    normalized = normalized.replace(/,/g, "");
  }
  const num = Number.parseFloat(normalized);
  if (!Number.isFinite(num) || num <= 0 || num > 500000) return null;
  return Number(num.toFixed(2));
}

function extractDate(text: string): string | null {
  const monthMap: Record<string, string> = {
    jan: "01",
    january: "01",
    feb: "02",
    february: "02",
    mar: "03",
    march: "03",
    apr: "04",
    april: "04",
    may: "05",
    jun: "06",
    june: "06",
    jul: "07",
    july: "07",
    aug: "08",
    august: "08",
    sep: "09",
    sept: "09",
    september: "09",
    oct: "10",
    october: "10",
    nov: "11",
    november: "11",
    dec: "12",
    december: "12",
  };

  const formatValid = (year: number, month: number, day: number): string | null => {
    if (year < 2015 || year > 2030) return null;
    if (month < 1 || month > 12) return null;
    if (day < 1 || day > 31) return null;
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  };

  // 1. ISO YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = /\b(20\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/.exec(
    text
  );
  if (isoMatch) {
    const formatted = formatValid(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3])
    );
    if (formatted) return formatted;
  }

  // 2. Named month: "Jan 15, 2024" or "January 15 2024"
  const namedFirst =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?,?\s+(20\d{2})\b/i.exec(
      text
    );
  if (namedFirst) {
    const m = Number(monthMap[namedFirst[1].toLowerCase().slice(0, 3)]);
    const formatted = formatValid(Number(namedFirst[3]), m, Number(namedFirst[2]));
    if (formatted) return formatted;
  }

  // 3. Day then named month: "15 Jan 2024"
  const dayFirstNamed =
    /\b(0?[1-9]|[12]\d|3[01])\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,?\s+(20\d{2})\b/i.exec(
      text
    );
  if (dayFirstNamed) {
    const m = Number(monthMap[dayFirstNamed[2].toLowerCase().slice(0, 3)]);
    const formatted = formatValid(
      Number(dayFirstNamed[3]),
      m,
      Number(dayFirstNamed[1])
    );
    if (formatted) return formatted;
  }

  // 4. US format MM/DD/YYYY or MM-DD-YY
  const usRegex =
    /\b(0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])[/-]((?:20)?\d{2})\b/g;
  let match: RegExpExecArray | null;
  while ((match = usRegex.exec(text)) !== null) {
    let year = Number(match[3]);
    if (year < 100) year += 2000;
    const formatted = formatValid(year, Number(match[1]), Number(match[2]));
    if (formatted) return formatted;
  }

  return null;
}

function extractTime(text: string): string | null {
  const m = /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\s*(AM|PM)?\b/i.exec(text);
  if (!m) return null;
  let hh = Number(m[1]);
  const mm = m[2];
  const ss = m[3];
  const meridiem = m[4]?.toUpperCase();
  if (meridiem === "PM" && hh < 12) hh += 12;
  if (meridiem === "AM" && hh === 12) hh = 0;
  return ss
    ? `${String(hh).padStart(2, "0")}:${mm}:${ss}`
    : `${String(hh).padStart(2, "0")}:${mm}`;
}

function extractMerchant(lines: string[], fullText: string): string | null {
  for (const known of KNOWN_MERCHANTS) {
    if (known.pattern.test(fullText)) {
      return known.name;
    }
  }

  const topLines = lines.slice(0, 10);
  for (const rawLine of topLines) {
    const line = rawLine.replace(/[^\w\s&'.-]/g, " ").replace(/\s+/g, " ").trim();
    if (line.length < 3 || line.length > 48) continue;
    if (!/[a-zA-Z]{2,}/.test(line)) continue;
    // Skip lines that are mostly digits
    const digitRatio = (line.match(/\d/g)?.length || 0) / line.length;
    if (digitRatio > 0.35) continue;
    if (NOISE_HEADER_PATTERNS.some((p) => p.test(line))) continue;
    return line;
  }
  return null;
}

function extractAmounts(lines: string[]): {
  total: number | null;
  subtotal: number | null;
  tax: number | null;
  taxLabel: string | null;
  totalConfidence: number;
  multipleReceiptSignal: boolean;
} {
  const moneyPattern = /(?:\$|USD|EUR|GBP|€|£)?\s*([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2}|[0-9]+\.[0-9]{2})\b/g;

  let subtotal: number | null = null;
  let tax: number | null = null;
  let taxLabel: string | null = null;
  const totalCandidates: Array<{ amount: number; priority: number; lineIdx: number }> = [];
  let thankYouOrTotalBlocks = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lower = line.toLowerCase();

    if (/\bthank\s*you\b/.test(lower)) {
      thankYouOrTotalBlocks++;
    }

    const amountsInLine: number[] = [];
    let m: RegExpExecArray | null;
    moneyPattern.lastIndex = 0;
    while ((m = moneyPattern.exec(line)) !== null) {
      const val = parseMoneyValue(m[1]);
      if (val !== null) amountsInLine.push(val);
    }
    if (amountsInLine.length === 0) continue;
    const lastAmt = amountsInLine[amountsInLine.length - 1];

    // Ignore cash tendered, change due, savings, discount
    if (
      /\b(change\s*due|change|cash\s*tend|tendered|you\s*saved|savings|discount|points|rewards|balance\s*remaining)\b/.test(
        lower
      )
    ) {
      continue;
    }

    if (/\bsub[\s-]*total\b|\bmerchandise\s*total\b|\bnet\s*total\b/.test(lower)) {
      subtotal = lastAmt;
      continue;
    }

    if (/\b(sales\s*tax|tx\s*tax|state\s*tax|tax|vat|gst)\b/.test(lower) && !/\btotal\b/.test(lower)) {
      // Avoid picking tax rate like 8.25% instead of dollar tax
      const withoutPct = line.replace(/\d+(?:\.\d+)?\s*%/g, "");
      const taxMatches: number[] = [];
      moneyPattern.lastIndex = 0;
      while ((m = moneyPattern.exec(withoutPct)) !== null) {
        const val = parseMoneyValue(m[1]);
        if (val !== null) taxMatches.push(val);
      }
      if (taxMatches.length > 0) {
        tax = taxMatches[taxMatches.length - 1];
        const pctMatch = /(\d+(?:\.\d+)?\s*%)/.exec(line);
        taxLabel = pctMatch ? `Tax ${pctMatch[1]}` : "Sales Tax";
      }
      continue;
    }

    if (
      /\b(grand\s*total|total\s*due|amount\s*due|balance\s*due|amount\s*paid|total\s*charged|total\s*sale|order\s*total|invoice\s*total)\b/.test(
        lower
      )
    ) {
      totalCandidates.push({ amount: lastAmt, priority: 100, lineIdx: i });
    } else if (/\btotal\b/.test(lower)) {
      totalCandidates.push({ amount: lastAmt, priority: 90, lineIdx: i });
    } else if (
      /\b(visa|mastercard|mc|amex|discover|debit|credit|card\s*sale|usd\$|approved|payment)\b/.test(
        lower
      )
    ) {
      totalCandidates.push({ amount: lastAmt, priority: 70, lineIdx: i });
    }
  }

  let bestTotal: number | null = null;
  let totalConfidence = 0.5;

  if (totalCandidates.length > 0) {
    // Prefer candidate matching subtotal + tax if available
    if (subtotal !== null && tax !== null) {
      const expected = Number((subtotal + tax).toFixed(2));
      const exactMath = totalCandidates.find(
        (c) => Math.abs(c.amount - expected) <= 0.05
      );
      if (exactMath) {
        bestTotal = exactMath.amount;
        totalConfidence = 0.96;
      }
    }

    if (bestTotal === null) {
      // Sort by highest priority, then furthest down the receipt
      totalCandidates.sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return b.lineIdx - a.lineIdx;
      });
      bestTotal = totalCandidates[0].amount;
      totalConfidence = totalCandidates[0].priority >= 90 ? 0.9 : 0.84;
    }
  } else if (subtotal !== null && tax !== null) {
    bestTotal = Number((subtotal + tax).toFixed(2));
    totalConfidence = 0.85;
  }

  // If subtotal exists and bestTotal < subtotal, something got misread
  if (bestTotal !== null && subtotal !== null && bestTotal + 0.05 < subtotal) {
    totalConfidence = 0.55;
  }

  // Detect multiple separate high-priority "TOTAL" lines far apart or multiple "Thank you" footers
  const distinctHighTotals = totalCandidates.filter((c) => c.priority >= 90);
  const multipleReceiptSignal =
    thankYouOrTotalBlocks >= 2 ||
    (distinctHighTotals.length >= 2 &&
      Math.abs(
        distinctHighTotals[0].lineIdx -
          distinctHighTotals[distinctHighTotals.length - 1].lineIdx
      ) >= 12 &&
      Math.abs(
        distinctHighTotals[0].amount -
          distinctHighTotals[distinctHighTotals.length - 1].amount
      ) > 0.05);

  return {
    total: bestTotal,
    subtotal,
    tax,
    taxLabel,
    totalConfidence,
    multipleReceiptSignal,
  };
}

function extractCardLast4(text: string): string | null {
  const m =
    /(?:xxxx|x{4,}|\*{4,}|card\s*#?\s*\.*|visa\s*\*+|mastercard\s*\*+|amex\s*\*+|debit\s*\*+)\s*(\d{4})\b/i.exec(
      text
    );
  return m ? m[1] : null;
}

function extractTaxId(text: string): string | null {
  const m =
    /\b(?:EIN|TAX\s*ID|VAT\s*ID?|GST\s*#?)[:.\s#-]*([A-Z0-9-]{6,16})\b/i.exec(text);
  return m ? m[1].trim() : null;
}

function extractItemCount(lines: string[], fullText: string): number | null {
  const explicit =
    /\b(?:items?\s*sold|item\s*count|total\s*items|qty\s*total)[:.\s#]*(\d{1,3})\b/i.exec(
      fullText
    );
  if (explicit) {
    const n = Number(explicit[1]);
    if (n >= 1 && n <= 200) return n;
  }
  // Count lines that look like item price lines (excluding total/tax/subtotal)
  let count = 0;
  for (const line of lines) {
    if (/\b(total|subtotal|tax|change|cash|visa|mastercard|debit|credit|balance|due|savings)\b/i.test(line)) {
      continue;
    }
    if (/\b\d+\.\d{2}\s*[A-Z]?\s*$/.test(line.trim())) {
      count++;
    }
  }
  return count > 0 ? count : null;
}

function hasHandwrittenTipSlipSignal(text: string): boolean {
  const hasTipLine = /\b(tip|gratuity)\s*[:_]?\s*(?:_+|\$?\s*$)/im.test(text);
  const hasSignature = /\b(signature|x\s*_{4,}|i\s*agree\s*to\s*pay|merchant\s*copy)\b/i.test(
    text
  );
  return hasTipLine && hasSignature;
}

function parseReceiptFromText(
  rawText: string,
  photoIndex: number,
  parseMethod: "local_pdf" | "local_ocr",
  ocrConfidence: number
): LocalParseAttempt {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const trimmedLen = rawText.replace(/\s+/g, "").length;
  if (trimmedLen < 20 || lines.length < 2) {
    return {
      confident: false,
      reason: "Insufficient readable text extracted locally",
      receipt: null,
      rawTextLength: trimmedLen,
      ocrConfidence,
    };
  }

  const merchant = extractMerchant(lines, rawText);
  const date = extractDate(rawText);
  const time = extractTime(rawText);
  const { total, tax, taxLabel, totalConfidence, multipleReceiptSignal } =
    extractAmounts(lines);
  const currency = detectCurrency(rawText);
  const cardLast4 = extractCardLast4(rawText);
  const taxId = extractTaxId(rawText);
  const itemCount = extractItemCount(lines, rawText);
  const category = classifyCategory(merchant, rawText);
  const handwrittenSlip = hasHandwrittenTipSlipSignal(rawText);

  const ocrFactor = parseMethod === "local_pdf" ? 0.96 : Math.min(0.95, Math.max(0.4, ocrConfidence / 100));
  const merchantConf = merchant ? Number(Math.min(0.95, ocrFactor + 0.08).toFixed(2)) : 0.2;
  const dateConf = date ? Number(Math.min(0.96, ocrFactor + 0.1).toFixed(2)) : 0.2;
  const finalTotalConf =
    total !== null ? Number(Math.min(0.96, (totalConfidence + ocrFactor) / 2).toFixed(2)) : 0.2;

  const flags: Array<{ type: string; note: string }> = [];
  if (!merchant) flags.push({ type: "unreadable_field", note: "merchant unreadable" });
  if (!date) flags.push({ type: "unreadable_field", note: "date unreadable" });
  if (total === null) flags.push({ type: "unreadable_field", note: "total unreadable" });
  if (handwrittenSlip) {
    flags.push({ type: "low_confidence", note: "possible handwritten tip slip" });
  }

  const receipt: LocalParsedReceipt = {
    photo_index: photoIndex,
    box_2d: [25, 25, 975, 975],
    merchant,
    date,
    time,
    item_count: itemCount,
    printed_total: total,
    handwritten_tip: null,
    final_total: total,
    currency,
    tax,
    tax_label: taxLabel,
    tax_id_or_vat: taxId,
    is_tax_invoice: Boolean(tax !== null || taxId || /\btax\s*invoice\b/i.test(rawText)),
    category,
    card_last4: cardLast4,
    confidence: {
      merchant: merchantConf,
      date: dateConf,
      printed_total: finalTotalConf,
      handwritten_tip: 0.95,
      currency: 0.95,
      tax: tax !== null ? 0.9 : 0.95,
    },
    flags,
    parse_method: parseMethod,
  };

  // Determine whether local parse is confident enough to skip AI completely
  const minOcrThreshold = parseMethod === "local_pdf" ? 0 : 48;
  const hasCoreFields = Boolean(merchant && date && total !== null && total > 0);
  const confident =
    hasCoreFields &&
    !handwrittenSlip &&
    !multipleReceiptSignal &&
    ocrConfidence >= minOcrThreshold &&
    finalTotalConf >= 0.72;

  let reason: string | undefined;
  if (!confident) {
    if (multipleReceiptSignal) reason = "Multiple receipts detected in one image";
    else if (handwrittenSlip) reason = "Handwritten tip/signature slip detected";
    else if (ocrConfidence < minOcrThreshold) reason = `Low local OCR confidence (${Math.round(ocrConfidence)}%)`;
    else if (!total) reason = "Could not confidently locate total locally";
    else if (!date) reason = "Could not confidently locate date locally";
    else if (!merchant) reason = "Could not confidently locate merchant locally";
    else reason = "Low total match confidence";
  }

  return {
    confident,
    reason,
    receipt,
    rawTextLength: trimmedLen,
    ocrConfidence,
  };
}

/**
 * Attempts to parse a receipt PDF or image locally WITHOUT using any AI tokens.
 * - PDFs use fast deterministic text extraction (`unpdf`)
 * - Images use local Tesseract OCR (`tesseract.js`) + regex receipt parser
 */
export async function tryParsePhotoLocally(photo: {
  globalIndex: number;
  mimeType: string;
  base64Data: string;
}): Promise<LocalParseAttempt> {
  const mime = (photo.mimeType || "image/jpeg").toLowerCase();
  const buffer = Buffer.from(photo.base64Data || "", "base64");

  if (buffer.length === 0) {
    return {
      confident: false,
      reason: "Empty file payload",
      receipt: null,
      rawTextLength: 0,
      ocrConfidence: 0,
    };
  }

  // 1. Digital PDF text extraction (zero tokens, ~10ms)
  if (mime === "application/pdf") {
    try {
      const pdfResult = await extractText(new Uint8Array(buffer), {
        mergePages: true,
      });
      const text = Array.isArray(pdfResult.text)
        ? pdfResult.text.join("\n")
        : String(pdfResult.text || "");
      return parseReceiptFromText(text, photo.globalIndex, "local_pdf", 100);
    } catch (err) {
      return {
        confident: false,
        reason: err instanceof Error ? `PDF text read failed: ${err.message}` : "PDF text read failed",
        receipt: null,
        rawTextLength: 0,
        ocrConfidence: 0,
      };
    }
  }

  // 2. Image local OCR via Tesseract.js (zero AI tokens)
  if (mime.startsWith("image/") && mime !== "image/heic" && mime !== "image/heif") {
    try {
      const { text, confidence } = await runOcrSerialized(buffer, 15000);
      return parseReceiptFromText(text, photo.globalIndex, "local_ocr", confidence);
    } catch (err) {
      return {
        confident: false,
        reason: err instanceof Error ? `Local OCR error: ${err.message}` : "Local OCR error",
        receipt: null,
        rawTextLength: 0,
        ocrConfidence: 0,
      };
    }
  }

  return {
    confident: false,
    reason: `Unsupported format for local parser (${mime})`,
    receipt: null,
    rawTextLength: 0,
    ocrConfidence: 0,
  };
}
