import fs from "fs";
import { createWorker, PSM, type Worker } from "tesseract.js";
import { extractText } from "unpdf";
import {
  classifyReceiptCategory,
  KNOWN_MERCHANT_RULES,
  resolveScheduleCLine,
  type VendorCategoryRuleMap,
} from "../utils/categorizer.ts";
import type { ReceiptCategory } from "../types.ts";

export type LocalCategory = ReceiptCategory;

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
  category: LocalCategory;
  schedule_c_line?: number;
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
  detected_rotation_deg?: 0 | 90 | 180 | 270;
}

export interface LocalParseAttempt {
  confident: boolean;
  reason?: string;
  receipt: LocalParsedReceipt | null;
  receipts: LocalParsedReceipt[];
  rawTextLength: number;
  ocrConfidence: number;
  detected_rotation_deg?: 0 | 90 | 180 | 270;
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
      await worker.setParameters({
        preserve_interword_spaces: "1",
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
  psm: PSM = PSM.SINGLE_BLOCK,
  timeoutMs = 18000,
  rotateRadians = 0
): Promise<{ text: string; confidence: number }> {
  const task = ocrQueue.then(async () => {
    const worker = await getTesseractWorker();
    await worker.setParameters({
      tessedit_pageseg_mode: psm,
      preserve_interword_spaces: "1",
    });
    const recognizePromise =
      rotateRadians !== 0
        ? worker.recognize(imageBuffer, { rotateRadians })
        : worker.recognize(imageBuffer);
    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("Local OCR timed out")), timeoutMs);
    });
    const result = await Promise.race([recognizePromise, timeoutPromise]);
    return {
      text: result.data.text || "",
      confidence:
        typeof result.data.confidence === "number" ? result.data.confidence : 0,
    };
  });
  // Keep queue alive even if one job fails
  ocrQueue = task.catch(() => {});
  return task;
}

/**
 * Extracts embedded JPEG image streams directly from scanned PDF files
 * (such as CamScanner, Adobe Scan, or iPhone Notes scan PDFs) without needing
 * native PDF-to-image binaries.
 */
function extractEmbeddedJpegsFromPdf(pdfBuffer: Buffer, maxImages = 12): Buffer[] {
  const images: Buffer[] = [];
  const len = pdfBuffer.length;
  let pos = 0;

  while (pos < len - 16 && images.length < maxImages) {
    // Look for JPEG SOI marker: FF D8 FF (E0/E1/E2/DB/C0/C2/FE)
    const start = pdfBuffer.indexOf(Buffer.from([0xff, 0xd8, 0xff]), pos);
    if (start === -1) break;

    const markerByte = pdfBuffer[start + 3];
    const isLikelyJpegHeader =
      markerByte === 0xe0 ||
      markerByte === 0xe1 ||
      markerByte === 0xe2 ||
      markerByte === 0xdb ||
      markerByte === 0xc0 ||
      markerByte === 0xc2 ||
      markerByte === 0xee ||
      markerByte === 0xfe;

    if (!isLikelyJpegHeader) {
      pos = start + 3;
      continue;
    }

    // Walk JPEG segments to find genuine EOI (FF D9) rather than stray bytes inside EXIF
    let scan = start + 2;
    let eoiEnd = -1;
    let validScan = true;
    while (scan < len - 1) {
      if (pdfBuffer[scan] !== 0xff) {
        // Inside entropy-coded scan data, scan forward to next FF D9
        const nextEoi = pdfBuffer.indexOf(Buffer.from([0xff, 0xd9]), scan);
        if (nextEoi !== -1) {
          eoiEnd = nextEoi + 2;
        }
        break;
      }
      // Skip fill 0xFF bytes
      while (scan < len && pdfBuffer[scan] === 0xff) scan++;
      if (scan >= len) break;
      const marker = pdfBuffer[scan++];
      if (marker === 0xd9) {
        eoiEnd = scan;
        break;
      }
      if (marker === 0xda) {
        // Start of Scan (SOS) — find the next EOI (FF D9)
        const nextEoi = pdfBuffer.indexOf(Buffer.from([0xff, 0xd9]), scan);
        if (nextEoi !== -1) {
          eoiEnd = nextEoi + 2;
        }
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (scan + 1 >= len) {
        validScan = false;
        break;
      }
      const segLen = (pdfBuffer[scan] << 8) | pdfBuffer[scan + 1];
      if (segLen < 2 || scan + segLen > len) {
        validScan = false;
        break;
      }
      scan += segLen;
    }

    if (validScan && eoiEnd > start) {
      const sliceLen = eoiEnd - start;
      // Ignore tiny thumbnails/icons (< 4KB) and guard against runaway buffers (> 15MB)
      if (sliceLen >= 4096 && sliceLen <= 15 * 1024 * 1024) {
        images.push(pdfBuffer.subarray(start, eoiEnd));
      }
      pos = eoiEnd;
    } else {
      pos = start + 3;
    }
  }

  return images;
}

/**
 * Repairs common Tesseract OCR character confusions inside numeric, date,
 * currency, and receipt keyword tokens while preserving regular merchant words.
 */
function normalizeOcrText(raw: string): string {
  let text = raw
    .replace(/\u00a0/g, " ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’`]/g, "'")
    .replace(/[—–]/g, "-");

  // Repair OCR-corrupted receipt keywords (e.g. T0TAL, SUBT0TAL, AM0UNT)
  text = text
    .replace(/\bT[0O]TAL\b/gi, "TOTAL")
    .replace(/\bSUB[\s-]*T[0O]TAL\b/gi, "SUBTOTAL")
    .replace(/\bAM[0O]UNT\b/gi, "AMOUNT")
    .replace(/\bINV[0O]ICE\b/gi, "INVOICE")
    .replace(/\bRECElPT\b/gi, "RECEIPT");

  // Repair spaces around decimal point in prices: "45 . 99" or "45. 99" -> "45.99"
  text = text.replace(/(\d)\s*\.\s*(\d{2})(?!\d)/g, "$1.$2");

  // Repair OCR letter lookalikes in currency amounts: "$45.OO", "$S4.20", "$l2.50"
  text = text.replace(
    /(\$|USD\s*|TOTAL[:\s]+|TAX[:\s]+|DUE[:\s]+|PAID[:\s]+)([0-9OoIl|SsBb,]{1,8})[.,]([0-9OoIl|Ss]{2})\b/gi,
    (_full, prefix: string, intPart: string, decPart: string) => {
      const fixDigits = (s: string) =>
        s
          .replace(/[Oo]/g, "0")
          .replace(/[Il|]/g, "1")
          .replace(/[Ss]/g, "5")
          .replace(/[B]/g, "8");
      return `${prefix}${fixDigits(intPart)}.${fixDigits(decPart)}`;
    }
  );

  // Repair standalone amounts with O/l after decimal point: "142.OO" -> "142.00"
  text = text.replace(
    /\b(\d{1,5})\.([0-9OoIl]{2})\b/g,
    (_m, whole: string, dec: string) =>
      `${whole}.${dec.replace(/[Oo]/g, "0").replace(/[Il]/g, "1")}`
  );

  // Repair comma-as-decimal right after $ sign: "$12,99" -> "$12.99" (not "$1,299")
  text = text.replace(/\$(\d{1,4}),(\d{2})\b/g, "$$$1.$2");

  // Repair OCR lookalikes inside date patterns: "0l/15/2O25", "l2-04-24"
  text = text.replace(
    /\b([0-9OoIl]{1,2})([/-])([0-9OoIl]{1,2})\2([0-9OoIl]{2,4})\b/g,
    (_m, p1: string, sep: string, p2: string, p3: string) => {
      const fix = (s: string) =>
        s.replace(/[Oo]/g, "0").replace(/[Il]/g, "1");
      return `${fix(p1)}${sep}${fix(p2)}${sep}${fix(p3)}`;
    }
  );
  text = text.replace(
    /\b(2[0O][123][0-9OoIl])\b/g,
    (m) => m.replace(/[Oo]/g, "0").replace(/[Il]/g, "1")
  );

  return text;
}

const NOISE_HEADER_PATTERNS = [
  /^welcome\b/i,
  /^thank\s*you\b/i,
  /^thanks\s*for\b/i,
  /^receipt\b/i,
  /^sales\s*receipt\b/i,
  /^customer\s*copy\b/i,
  /^merchant\s*copy\b/i,
  /^reprint\b/i,
  /^duplicate\b/i,
  /^invoice\b/i,
  /^tax\s*invoice\b/i,
  /^statement\b/i,
  /^order\s*(?:#|confirmation|summary|number)/i,
  /^store\s*#?\s*\d+/i,
  /^register\s*#?\s*\d+/i,
  /^terminal\s*#?\s*\d+/i,
  /^cashier\b/i,
  /^server\b/i,
  /^table\s*#?\s*\d+/i,
  /^check\s*#?\s*\d+/i,
  /^trans(?:action)?\s*#?/i,
  /^tel[:.\s]/i,
  /^phone[:.\s]/i,
  /^fax[:.\s]/i,
  /^\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/,
  /^\d{1,5}\s+[a-z0-9.\s]+\b(st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|hwy|highway|pkwy|parkway|fm|loop|fwy|freeway|ste|suite)\b/i,
  /\b(?:tx|texas|ca|ny|fl|il|az|co|ga|nc|wa|oh|pa|va|nv|ok|la|nm)\s+\d{5}(?:-\d{4})?\b/i,
  /^\d{1,2}[/-]\d{1,2}[/-]\d{2,4}/,
  /^www\./i,
  /^https?:\/\//i,
  /^page\s*\d+/i,
  /^date\s*:/i,
  /^time\s*:/i,
  /^how\s*doers\s*get\s*more\s*done/i,
  /^save\s*money\.?\s*live\s*better/i,
];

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

function formatValidDate(year: number, month: number, day: number): string | null {
  if (year < 2015 || year > 2030) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  // Validate real calendar day (e.g. reject Feb 30)
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function extractDateFromFilename(fileName?: string): string | null {
  if (!fileName) return null;
  // Match YYYY-MM-DD or YYYY_MM_DD
  const sepMatch = /\b(20[12]\d)[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12]\d|3[01])\b/.exec(
    fileName
  );
  if (sepMatch) {
    const formatted = formatValidDate(
      Number(sepMatch[1]),
      Number(sepMatch[2]),
      Number(sepMatch[3])
    );
    if (formatted) return formatted;
  }
  // Match compact YYYYMMDD (e.g., IMG_20250418_142011.jpg or CamScanner 20240812)
  const compactMatch = /(?:^|[^0-9])(20[12]\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:[^0-9]|$)/.exec(
    fileName
  );
  if (compactMatch) {
    const formatted = formatValidDate(
      Number(compactMatch[1]),
      Number(compactMatch[2]),
      Number(compactMatch[3])
    );
    if (formatted) return formatted;
  }
  return null;
}

function extractDate(
  lines: string[],
  fileName?: string
): { date: string | null; fromFilename: boolean; confidence: number } {
  const monthMap: Record<string, number> = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    oct: 10,
    nov: 11,
    dec: 12,
  };

  interface DateCandidate {
    iso: string;
    score: number;
  }
  const candidates: DateCandidate[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const prevLine = i > 0 ? lines[i - 1] : "";
    const context = `${prevLine} ${line}`.toLowerCase();

    let baseScore = 50;
    // Prefer dates in the top half of receipt or explicitly labeled
    if (i < Math.max(12, Math.floor(lines.length * 0.45))) baseScore += 8;
    if (
      /\b(date|invoice\s*date|order\s*date|trans(?:action)?\s*date|purchase\s*date|sale\s*date|issued|receipt\s*date|billing\s*date)\b/.test(
        line.toLowerCase()
      )
    ) {
      baseScore += 35;
    } else if (/\b(date|invoice\s*date|order\s*date)\s*:?\s*$/.test(prevLine.toLowerCase())) {
      baseScore += 25;
    }

    // Penalize expiry, return-by, due dates, print dates
    if (/\b(exp|expir|valid\s*thru|return\s*by|dob|birth|copyright|©)\b/.test(line.toLowerCase())) {
      baseScore -= 60;
    } else if (/\b(due\s*date|payment\s*due|deliver\s*by)\b/.test(context)) {
      baseScore -= 20;
    }

    // 1. ISO YYYY-MM-DD or YYYY/MM/DD
    const isoRe = /\b(20\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/g;
    let m: RegExpExecArray | null;
    while ((m = isoRe.exec(line)) !== null) {
      const iso = formatValidDate(Number(m[1]), Number(m[2]), Number(m[3]));
      if (iso) candidates.push({ iso, score: baseScore + 18 });
    }

    // 2. Named month first: "Jan 15, 2025", "January 15 2025", "Mar 04 '25"
    const namedFirstRe =
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?[,\s]+['’]?((?:20)?\d{2})\b/gi;
    while ((m = namedFirstRe.exec(line)) !== null) {
      const mo = monthMap[m[1].toLowerCase().slice(0, 3)];
      let yr = Number(m[3]);
      if (yr < 100) yr += 2000;
      const iso = formatValidDate(yr, mo, Number(m[2]));
      if (iso) candidates.push({ iso, score: baseScore + 16 });
    }

    // 3. Day then named month: "15 Jan 2025" or "15-Jan-25"
    const dayFirstRe =
      /\b(0?[1-9]|[12]\d|3[01])[\s-]+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?[\s,-]+((?:20)?\d{2})\b/gi;
    while ((m = dayFirstRe.exec(line)) !== null) {
      const mo = monthMap[m[2].toLowerCase().slice(0, 3)];
      let yr = Number(m[3]);
      if (yr < 100) yr += 2000;
      const iso = formatValidDate(yr, mo, Number(m[1]));
      if (iso) candidates.push({ iso, score: baseScore + 14 });
    }

    // 4. US numeric MM/DD/YYYY, MM-DD-YY, MM.DD.YYYY
    const usRe =
      /\b(0?[1-9]|1[0-2])([/.-])(0?[1-9]|[12]\d|3[01])\2((?:20)?\d{2})\b/g;
    while ((m = usRe.exec(line)) !== null) {
      let yr = Number(m[4]);
      if (yr < 100) yr += 2000;
      const iso = formatValidDate(yr, Number(m[1]), Number(m[3]));
      if (iso) {
        // Prefer 4-digit year slightly over 2-digit year
        const yearBonus = m[4].length === 4 ? 12 : 7;
        candidates.push({ iso, score: baseScore + yearBonus });
      }
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (best.score > 10) {
      return {
        date: best.iso,
        fromFilename: false,
        confidence: best.score >= 85 ? 0.96 : 0.9,
      };
    }
  }

  const fromName = extractDateFromFilename(fileName);
  if (fromName) {
    return { date: fromName, fromFilename: true, confidence: 0.72 };
  }

  return { date: null, fromFilename: false, confidence: 0.2 };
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

function cleanMerchantHeaderCandidate(raw: string): string {
  return raw
    .replace(/[#*_=~|<>]+/g, " ")
    .replace(/\b(?:store|loc|location|unit|branch)\s*#?\s*\d+\b/gi, "")
    .replace(/[^\w\s&'.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractDomainMerchantFallback(fullText: string): string | null {
  const domainMatch =
    /\b(?:www\.|https?:\/\/|@)([a-z0-9-]{3,30})\.(?:com|net|org|biz|co|io|us)\b/i.exec(
      fullText
    );
  if (!domainMatch) return null;
  const host = domainMatch[1].toLowerCase();
  // Ignore generic email providers and receipt software hosts
  const ignoredHosts = new Set([
    "gmail",
    "yahoo",
    "hotmail",
    "outlook",
    "icloud",
    "aol",
    "me",
    "squareup",
    "toasttab",
    "clover",
    "shopify",
    "paypal",
    "stripe",
    "receipt",
    "invoice",
    "noreply",
    "example",
  ]);
  if (ignoredHosts.has(host)) return null;

  // Check if host matches a known merchant
  for (const known of KNOWN_MERCHANT_RULES) {
    if (known.pattern.test(host)) return known.name;
  }

  // Title-case hyphenated domain name cleanly
  return host
    .split("-")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

function extractMerchant(
  lines: string[],
  fullText: string
): { merchant: string | null; knownMatch: boolean } {
  // 1. Check top portion first for known merchants (prevents footer promo mentions from overriding header)
  const topText = lines.slice(0, 14).join("\n");
  for (const known of KNOWN_MERCHANT_RULES) {
    if (known.pattern.test(topText)) {
      return { merchant: known.name, knownMatch: true };
    }
  }

  // 2. Check full receipt text for known merchants
  for (const known of KNOWN_MERCHANT_RULES) {
    if (known.pattern.test(fullText)) {
      return { merchant: known.name, knownMatch: true };
    }
  }

  // 3. Score top header lines to find clean business name
  const topLines = lines.slice(0, 12);
  let bestLine: { name: string; score: number } | null = null;

  for (let idx = 0; idx < topLines.length; idx++) {
    const rawLine = topLines[idx];
    if (NOISE_HEADER_PATTERNS.some((p) => p.test(rawLine.trim()))) continue;

    const cleaned = cleanMerchantHeaderCandidate(rawLine);
    if (cleaned.length < 3 || cleaned.length > 48) continue;
    if (!/[a-zA-Z]{2,}/.test(cleaned)) continue;
    if (NOISE_HEADER_PATTERNS.some((p) => p.test(cleaned))) continue;

    const digitCount = cleaned.match(/\d/g)?.length || 0;
    if (digitCount / cleaned.length > 0.3) continue;
    // Skip lines that contain a price (likely a line item)
    if (/\$\s*\d+\.\d{2}|\b\d+\.\d{2}\b/.test(rawLine)) continue;

    let score = 70 - idx * 4;
    if (/\b(inc|llc|corp|co|ltd|supply|hardware|auto|service|services|restaurant|cafe|grill|market|hotel|inn|plumbing|electric|lumber|tire|paint|motors|dental|medical)\b/i.test(cleaned)) {
      score += 18;
    }
    if (cleaned.length >= 5 && cleaned.length <= 32) score += 8;
    // Slight preference for title/uppercase header lines
    if (cleaned === cleaned.toUpperCase() && cleaned.length >= 4) score += 5;

    if (!bestLine || score > bestLine.score) {
      bestLine = { name: cleaned, score };
    }
  }

  if (bestLine) {
    return { merchant: bestLine.name, knownMatch: false };
  }

  // 4. Fallback to business website/email domain printed on the receipt
  const fromDomain = extractDomainMerchantFallback(fullText);
  if (fromDomain) {
    return { merchant: fromDomain, knownMatch: false };
  }

  return { merchant: null, knownMatch: false };
}

function extractMoneyAmountsInString(text: string): number[] {
  const moneyPattern =
    /(?:\$|USD|EUR|GBP|€|£)?\s*([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2}|[0-9]+\.[0-9]{2})(?!\d)/g;
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = moneyPattern.exec(text)) !== null) {
    // Skip percentages like "8.25%"
    const afterChar = text[m.index + m[0].length] || "";
    if (afterChar === "%") continue;
    const val = parseMoneyValue(m[1]);
    if (val !== null) out.push(val);
  }
  return out;
}

function extractAmounts(lines: string[]): {
  total: number | null;
  printedTotal: number | null;
  tip: number | null;
  subtotal: number | null;
  tax: number | null;
  taxLabel: string | null;
  totalConfidence: number;
  multipleReceiptSignal: boolean;
} {
  let subtotal: number | null = null;
  let tax: number | null = null;
  let taxLabel: string | null = null;
  let tip: number | null = null;
  let hasTaxKeyword = false;

  const totalCandidates: Array<{
    amount: number;
    priority: number;
    lineIdx: number;
  }> = [];
  const lineItemAmounts: number[] = [];
  const fallbackBottomAmounts: Array<{ amount: number; lineIdx: number }> = [];
  let thankYouCount = 0;

  const isExcludedLine = (lower: string) =>
    /\b(change\s*due|change|cash\s*tend|tendered|you\s*saved|total\s*savings|savings|discount|coupon|points|rewards|loyalty|balance\s*remaining|available\s*balance|gal(?:lon)?s?|price\/gal|per\s*gal|ppg|odometer)\b/.test(
      lower
    );

  // Helper to get amounts on current line OR immediately following standalone amount line
  const getAmountsHereOrNext = (idx: number): { amounts: number[]; consumedNext: boolean } => {
    const here = extractMoneyAmountsInString(lines[idx]);
    if (here.length > 0) return { amounts: here, consumedNext: false };
    if (idx + 1 < lines.length) {
      const nextLine = lines[idx + 1];
      // Only borrow next line if it looks like a standalone value (not another keyword)
      if (
        !/\b(subtotal|tax|total|change|cash|visa|mastercard|debit|credit|date)\b/i.test(
          nextLine
        )
      ) {
        const nextAmounts = extractMoneyAmountsInString(nextLine);
        if (nextAmounts.length > 0) {
          return { amounts: nextAmounts, consumedNext: true };
        }
      }
    }
    return { amounts: [], consumedNext: false };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lower = line.toLowerCase();

    if (/\bthank\s*you\b/.test(lower)) {
      thankYouCount++;
    }

    if (isExcludedLine(lower)) {
      continue;
    }

    // 1. Subtotal
    if (
      /\b(sub[\s-]*total|merchandise\s*total|net\s*total|item\s*total|items\s*subtotal|food\s*total)\b/.test(
        lower
      )
    ) {
      const { amounts, consumedNext } = getAmountsHereOrNext(i);
      if (amounts.length > 0) {
        subtotal = amounts[amounts.length - 1];
        if (consumedNext) i++;
      }
      continue;
    }

    // 2. Tax (Sales Tax, TX Tax 8.25%, VAT, GST)
    if (
      /\b(sales\s*tax|tx\s*tax|state\s*tax|local\s*tax|city\s*tax|total\s*tax|tax|vat|gst)\b/.test(
        lower
      ) &&
      !/\b(tax\s*id|tax\s*invoice|tax\s*exempt|before\s*tax|pre-?tax|subtotal)\b/.test(
        lower
      )
    ) {
      hasTaxKeyword = true;
      const withoutPct = line.replace(/\d+(?:\.\d+)?\s*%/g, "");
      let taxAmounts = extractMoneyAmountsInString(withoutPct);
      let consumedNext = false;
      if (taxAmounts.length === 0 && i + 1 < lines.length) {
        const nextClean = lines[i + 1].replace(/\d+(?:\.\d+)?\s*%/g, "");
        if (!/[a-z]{3,}/i.test(nextClean)) {
          taxAmounts = extractMoneyAmountsInString(nextClean);
          consumedNext = taxAmounts.length > 0;
        }
      }
      if (taxAmounts.length > 0) {
        const candidateTax = taxAmounts[taxAmounts.length - 1];
        // Guard against picking an entire order total on a line that says "Total incl. tax"
        if (!/\btotal\b/.test(lower) || /\btotal\s*tax\b/.test(lower)) {
          tax = candidateTax;
          const pctMatch = /(\d+(?:\.\d+)?\s*%)/.exec(line);
          taxLabel = pctMatch ? `Tax ${pctMatch[1]}` : "Sales Tax";
          if (consumedNext) i++;
          continue;
        }
      }
    }

    // 3. Printed / Added Tip or Gratuity
    if (/\b(tip|gratuity|service\s*charge)\b/.test(lower) && !/\btip\s*guide|\bsuggested\b/.test(lower)) {
      const { amounts } = getAmountsHereOrNext(i);
      if (amounts.length > 0 && amounts[amounts.length - 1] < 5000) {
        tip = amounts[amounts.length - 1];
        continue;
      }
    }

    // 4. High-priority Total labels
    if (
      /\b(grand\s*total|total\s*due|amount\s*due|balance\s*due|amount\s*paid|total\s*paid|total\s*charged|total\s*sale|order\s*total|invoice\s*total|net\s*amount\s*due|final\s*total|total\s*usd|usd\s*total)\b/.test(
        lower
      )
    ) {
      const { amounts, consumedNext } = getAmountsHereOrNext(i);
      if (amounts.length > 0) {
        totalCandidates.push({
          amount: amounts[amounts.length - 1],
          priority: 100,
          lineIdx: i,
        });
        if (consumedNext) i++;
      }
      continue;
    }

    // 5. Generic TOTAL line (excluding "total items", "total qty", "total savings")
    if (
      /\btotal\b/.test(lower) &&
      !/\b(total\s*items|total\s*qty|total\s*units|total\s*weight|total\s*tax|total\s*discount)\b/.test(
        lower
      )
    ) {
      const { amounts, consumedNext } = getAmountsHereOrNext(i);
      if (amounts.length > 0) {
        totalCandidates.push({
          amount: amounts[amounts.length - 1],
          priority: 92,
          lineIdx: i,
        });
        if (consumedNext) i++;
      }
      continue;
    }

    // 6. Card / Payment Tender lines
    if (
      /\b(visa|mastercard|mc\b|amex|discover|debit|credit|card\s*sale|apple\s*pay|contactless|approved|payment|charged|purchase|auth\s*amount|sale\s*amount)\b/.test(
        lower
      )
    ) {
      const { amounts, consumedNext } = getAmountsHereOrNext(i);
      if (amounts.length > 0) {
        totalCandidates.push({
          amount: amounts[amounts.length - 1],
          priority: 76,
          lineIdx: i,
        });
        if (consumedNext) i++;
      }
      continue;
    }

    // 7. Regular line items & fallback bottom-half amounts
    const amountsHere = extractMoneyAmountsInString(line);
    if (amountsHere.length > 0) {
      const val = amountsHere[amountsHere.length - 1];
      if (i >= Math.floor(lines.length * 0.45)) {
        fallbackBottomAmounts.push({ amount: val, lineIdx: i });
      }
      // Track probable line item price (appears in top 80% of receipt)
      if (i < Math.ceil(lines.length * 0.85) && val < 25000) {
        lineItemAmounts.push(val);
      }
    }
  }

  let bestTotal: number | null = null;
  let totalConfidence = 0.5;

  // Math Verification 1: subtotal + tax (+ optional tip) == candidate
  if (totalCandidates.length > 0) {
    if (subtotal !== null && tax !== null) {
      const expectedBase = Number((subtotal + tax).toFixed(2));
      const expectedWithTip =
        tip !== null ? Number((subtotal + tax + tip).toFixed(2)) : null;

      if (expectedWithTip !== null) {
        const tipMath = totalCandidates.find(
          (c) => Math.abs(c.amount - expectedWithTip) <= 0.05
        );
        if (tipMath) {
          bestTotal = tipMath.amount;
          totalConfidence = 0.98;
        }
      }

      if (bestTotal === null) {
        const exactMath = totalCandidates.find(
          (c) => Math.abs(c.amount - expectedBase) <= 0.05
        );
        if (exactMath) {
          bestTotal = exactMath.amount;
          totalConfidence = 0.98;
        }
      }
    }

    // Math Verification 2: subtotal + plausible sales tax (4%..11.5%, e.g. TX 8.25%) == candidate
    if (bestTotal === null && subtotal !== null && tax === null) {
      const taxMatch = totalCandidates.find((c) => {
        const diff = c.amount - subtotal!;
        const ratio = diff / subtotal!;
        return diff > 0.01 && ratio >= 0.04 && ratio <= 0.115;
      });
      if (taxMatch) {
        bestTotal = taxMatch.amount;
        totalConfidence = 0.95;
        if (hasTaxKeyword) {
          tax = Number((bestTotal - subtotal).toFixed(2));
          const pct = ((tax / subtotal) * 100).toFixed(2);
          taxLabel = `Sales Tax (~${pct}%)`;
        }
      }
    }

    // Math Verification 3: sum of line items + tax ≈ candidate
    if (bestTotal === null && lineItemAmounts.length >= 2) {
      const itemSum = lineItemAmounts.reduce((a, b) => a + b, 0);
      const expected = Number((itemSum + (tax || 0)).toFixed(2));
      const sumMatch = totalCandidates.find(
        (c) => Math.abs(c.amount - expected) <= 0.05
      );
      if (sumMatch) {
        bestTotal = sumMatch.amount;
        totalConfidence = 0.95;
      }
    }

    // Priority + bottom-most tie-breaker (filtering out candidates clearly below subtotal)
    if (bestTotal === null) {
      const validPool =
        subtotal !== null
          ? totalCandidates.filter((c) => c.amount + 0.05 >= subtotal!)
          : totalCandidates;
      const pool = validPool.length > 0 ? validPool : totalCandidates;

      pool.sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return b.lineIdx - a.lineIdx;
      });
      bestTotal = pool[0].amount;
      totalConfidence = pool[0].priority >= 92 ? 0.91 : 0.85;
    }
  } else if (subtotal !== null && tax !== null) {
    bestTotal = Number((subtotal + tax + (tip || 0)).toFixed(2));
    totalConfidence = 0.89;
  } else if (subtotal !== null) {
    bestTotal = subtotal;
    totalConfidence = 0.78;
  } else if (fallbackBottomAmounts.length > 0) {
    // Fallback when OCR mangled the word "TOTAL": take the largest sensible amount in the bottom half
    const sorted = [...fallbackBottomAmounts].sort((a, b) => b.amount - a.amount);
    bestTotal = sorted[0].amount;
    totalConfidence = 0.72;
  }

  // Sanity check against subtotal
  if (bestTotal !== null && subtotal !== null && bestTotal + 0.05 < subtotal) {
    totalConfidence = 0.55;
  }

  // If tip was found separately and total already includes tip, calculate printedTotal cleanly
  let printedTotal = bestTotal;
  if (
    bestTotal !== null &&
    tip !== null &&
    subtotal !== null &&
    Math.abs(bestTotal - (subtotal + (tax || 0) + tip)) <= 0.05
  ) {
    printedTotal = Number((bestTotal - tip).toFixed(2));
  } else if (tip !== null && bestTotal !== null && bestTotal <= tip) {
    // Ignore bogus tip larger than total
    tip = null;
  }

  const distinctHighTotals = totalCandidates.filter((c) => c.priority >= 92);
  const multipleReceiptSignal =
    thankYouCount >= 2 ||
    (distinctHighTotals.length >= 2 &&
      Math.abs(
        distinctHighTotals[0].lineIdx -
          distinctHighTotals[distinctHighTotals.length - 1].lineIdx
      ) >= 14 &&
      Math.abs(
        distinctHighTotals[0].amount -
          distinctHighTotals[distinctHighTotals.length - 1].amount
      ) > 0.05);

  return {
    total: bestTotal,
    printedTotal,
    tip,
    subtotal,
    tax,
    taxLabel,
    totalConfidence,
    multipleReceiptSignal,
  };
}

function extractCardLast4(text: string): string | null {
  const m =
    /(?:xxxx|x{4,}|\*{4,}|card\s*#?\s*\.*|ending\s*in\s*|visa\s*\*+|mastercard\s*\*+|amex\s*\*+|debit\s*\*+|acct\s*\*+)\s*(\d{4})\b/i.exec(
      text
    );
  return m ? m[1] : null;
}

function extractTaxId(text: string): string | null {
  const m =
    /\b(?:EIN|FEIN|TAX\s*ID|VAT\s*ID?|GST\s*#?|ABN)[:.\s#-]*([A-Z0-9-]{6,16})\b/i.exec(
      text
    );
  return m ? m[1].trim() : null;
}

function extractItemCount(lines: string[], fullText: string): number | null {
  const explicit =
    /\b(?:items?\s*sold|item\s*count|total\s*items|qty\s*total|number\s*of\s*items)[:.\s#]*(\d{1,3})\b/i.exec(
      fullText
    );
  if (explicit) {
    const n = Number(explicit[1]);
    if (n >= 1 && n <= 200) return n;
  }
  let count = 0;
  for (const line of lines) {
    if (
      /\b(total|subtotal|tax|change|cash|visa|mastercard|debit|credit|balance|due|savings|tip|gratuity|approved|payment)\b/i.test(
        line
      )
    ) {
      continue;
    }
    if (/\b\d+\.\d{2}\s*[A-Z]?\s*$/.test(line.trim())) {
      count++;
    }
  }
  return count > 0 ? count : null;
}

function hasHandwrittenTipSlipSignal(text: string, parsedTip: number | null): boolean {
  if (parsedTip !== null) return false;
  const hasBlankTipLine = /\b(tip|gratuity)\s*[:_]?\s*(?:_{3,}|\$?\s*$)/im.test(text);
  const hasSignature =
    /\b(signature|x\s*_{4,}|i\s*agree\s*to\s*pay|merchant\s*copy)\b/i.test(text);
  return hasBlankTipLine && hasSignature;
}

export function parseReceiptFromText(
  rawText: string,
  photoIndex: number,
  parseMethod: "local_pdf" | "local_ocr",
  ocrConfidence: number,
  fileName?: string,
  customRules?: VendorCategoryRuleMap
): LocalParseAttempt {
  const normalized = normalizeOcrText(rawText);
  const lines = normalized
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const trimmedLen = normalized.replace(/\s+/g, "").length;
  if (trimmedLen < 16 || lines.length < 2) {
    return {
      confident: false,
      reason: "Insufficient readable text extracted locally",
      receipt: null,
      receipts: [],
      rawTextLength: trimmedLen,
      ocrConfidence,
    };
  }

  const { merchant, knownMatch } = extractMerchant(lines, normalized);
  const { date, fromFilename, confidence: dateExtractConf } = extractDate(
    lines,
    fileName
  );
  const time = extractTime(normalized);
  const {
    total,
    printedTotal,
    tip,
    tax,
    taxLabel,
    totalConfidence,
    multipleReceiptSignal,
  } = extractAmounts(lines);
  const currency = detectCurrency(normalized);
  const cardLast4 = extractCardLast4(normalized);
  const taxId = extractTaxId(normalized);
  const itemCount = extractItemCount(lines, normalized);
  const category = classifyReceiptCategory(merchant, normalized, customRules);
  const scheduleCLine = resolveScheduleCLine(
    null,
    merchant,
    category,
    normalized,
    customRules
  );
  const handwrittenSlip = hasHandwrittenTipSlipSignal(normalized, tip);

  const ocrFactor =
    parseMethod === "local_pdf"
      ? 0.97
      : Math.min(0.96, Math.max(0.45, ocrConfidence / 100));

  const merchantConf = merchant
    ? Number(
        Math.min(0.97, knownMatch ? Math.max(0.92, ocrFactor + 0.14) : ocrFactor + 0.08).toFixed(2)
      )
    : 0.2;
  const dateConf = date
    ? Number(Math.min(0.97, fromFilename ? 0.72 : (dateExtractConf + ocrFactor) / 2 + 0.04).toFixed(2))
    : 0.2;
  const finalTotalConf =
    total !== null
      ? Number(
          Math.min(
            0.98,
            totalConfidence >= 0.95
              ? Math.max(0.92, (totalConfidence + ocrFactor) / 2 + 0.05)
              : (totalConfidence + ocrFactor) / 2
          ).toFixed(2)
        )
      : 0.2;

  const flags: Array<{ type: string; note: string }> = [];
  if (!merchant) flags.push({ type: "unreadable_field", note: "merchant unreadable" });
  if (!date) flags.push({ type: "unreadable_field", note: "date unreadable" });
  if (fromFilename) {
    flags.push({
      type: "low_confidence",
      note: "date inferred from filename — please verify",
    });
  }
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
    printed_total: printedTotal,
    handwritten_tip: tip,
    final_total: total,
    currency,
    tax,
    tax_label: taxLabel,
    tax_id_or_vat: taxId,
    is_tax_invoice: Boolean(
      tax !== null || taxId || /\btax\s*invoice\b/i.test(normalized)
    ),
    category,
    schedule_c_line: scheduleCLine,
    card_last4: cardLast4,
    confidence: {
      merchant: merchantConf,
      date: dateConf,
      printed_total: finalTotalConf,
      handwritten_tip: tip !== null ? 0.88 : 0.95,
      currency: 0.95,
      tax: tax !== null ? 0.92 : 0.95,
    },
    flags,
    parse_method: parseMethod,
  };

  // High-accuracy confidence gate
  const minOcrThreshold = parseMethod === "local_pdf" ? 0 : 40;
  const hasCoreFields = Boolean(merchant && date && total !== null && total > 0);
  const confident =
    hasCoreFields &&
    !handwrittenSlip &&
    !multipleReceiptSignal &&
    ocrConfidence >= minOcrThreshold &&
    finalTotalConf >= 0.7;

  let reason: string | undefined;
  if (!confident) {
    if (multipleReceiptSignal) reason = "Multiple receipts detected in one image";
    else if (handwrittenSlip) reason = "Handwritten tip/signature slip detected";
    else if (ocrConfidence < minOcrThreshold)
      reason = `Low local OCR confidence (${Math.round(ocrConfidence)}%)`;
    else if (!total) reason = "Could not confidently locate total locally";
    else if (!date) reason = "Could not confidently locate date locally";
    else if (!merchant) reason = "Could not confidently locate merchant locally";
    else reason = "Low total match confidence";
  }

  return {
    confident,
    reason,
    receipt,
    receipts: [receipt],
    rawTextLength: trimmedLen,
    ocrConfidence,
  };
}

/**
 * Merges the strongest extracted fields across two OCR passes (e.g. shadow-removed
 * high-contrast copy vs original color photo) so neither colored logos nor faded thermal
 * totals get lost.
 */
function fuseTwoPassAttempts(
  pass1: LocalParseAttempt,
  pass2: LocalParseAttempt
): LocalParseAttempt {
  if (!pass1.receipt && !pass2.receipt) {
    return pass1.rawTextLength >= pass2.rawTextLength ? pass1 : pass2;
  }
  if (!pass1.receipt) return pass2;
  if (!pass2.receipt) return pass1;

  const r1 = pass1.receipt;
  const r2 = pass2.receipt;

  // Pick stronger merchant
  const useR2Merchant =
    (!r1.merchant && Boolean(r2.merchant)) ||
    (Boolean(r2.merchant) && r2.confidence.merchant > r1.confidence.merchant + 0.04);
  const merchant = useR2Merchant ? r2.merchant : r1.merchant;
  const merchantConf = useR2Merchant ? r2.confidence.merchant : r1.confidence.merchant;

  // Pick stronger date
  const useR2Date =
    (!r1.date && Boolean(r2.date)) ||
    (Boolean(r2.date) && r2.confidence.date > r1.confidence.date + 0.04);
  const date = useR2Date ? r2.date : r1.date;
  const dateConf = useR2Date ? r2.confidence.date : r1.confidence.date;

  // Pick stronger total (and paired tax/tip from same pass)
  const useR2Total =
    (r1.final_total === null && r2.final_total !== null) ||
    (r2.final_total !== null &&
      r2.confidence.printed_total > r1.confidence.printed_total + 0.03);
  const printedTotal = useR2Total ? r2.printed_total : r1.printed_total;
  const finalTotal = useR2Total ? r2.final_total : r1.final_total;
  const tip = useR2Total
    ? r2.handwritten_tip ?? r1.handwritten_tip
    : r1.handwritten_tip ?? r2.handwritten_tip;
  const totalConf = useR2Total
    ? r2.confidence.printed_total
    : r1.confidence.printed_total;

  const tax = useR2Total ? r2.tax ?? r1.tax : r1.tax ?? r2.tax;
  const taxLabel = useR2Total
    ? r2.tax_label ?? r1.tax_label
    : r1.tax_label ?? r2.tax_label;

  const category =
    r1.category !== "Other"
      ? r1.category
      : r2.category !== "Other"
      ? r2.category
      : "Other";

  const flags: Array<{ type: string; note: string }> = [];
  if (!merchant) flags.push({ type: "unreadable_field", note: "merchant unreadable" });
  if (!date) flags.push({ type: "unreadable_field", note: "date unreadable" });
  if (finalTotal === null) flags.push({ type: "unreadable_field", note: "total unreadable" });

  const merged: LocalParsedReceipt = {
    ...r1,
    merchant,
    date,
    time: r1.time ?? r2.time,
    item_count: r1.item_count ?? r2.item_count,
    printed_total: printedTotal,
    handwritten_tip: tip,
    final_total: finalTotal,
    currency: r1.currency || r2.currency || "USD",
    tax,
    tax_label: taxLabel,
    tax_id_or_vat: r1.tax_id_or_vat ?? r2.tax_id_or_vat,
    is_tax_invoice: Boolean(r1.is_tax_invoice || r2.is_tax_invoice || tax !== null),
    category,
    schedule_c_line:
      r1.category !== "Other"
        ? r1.schedule_c_line ?? r2.schedule_c_line
        : r2.schedule_c_line ?? r1.schedule_c_line,
    card_last4: r1.card_last4 ?? r2.card_last4,
    confidence: {
      merchant: merchantConf,
      date: dateConf,
      printed_total: totalConf,
      handwritten_tip: r1.confidence.handwritten_tip,
      currency: Math.max(r1.confidence.currency, r2.confidence.currency),
      tax: tax !== null ? 0.92 : 0.95,
    },
    flags,
    parse_method: "local_ocr",
  };

  const bestOcrConf = Math.max(pass1.ocrConfidence, pass2.ocrConfidence);
  const hasCoreFields = Boolean(merchant && date && finalTotal !== null && finalTotal > 0);
  const confident = hasCoreFields && bestOcrConf >= 40 && totalConf >= 0.7;

  return {
    confident,
    reason: confident
      ? undefined
      : !finalTotal
      ? "Could not confidently locate total locally"
      : !date
      ? "Could not confidently locate date locally"
      : !merchant
      ? "Could not confidently locate merchant locally"
      : pass1.reason || pass2.reason,
    receipt: merged,
    receipts: [merged],
    rawTextLength: Math.max(pass1.rawTextLength, pass2.rawTextLength),
    ocrConfidence: bestOcrConf,
  };
}

function attachRotationDeg(
  attempt: LocalParseAttempt,
  deg: 0 | 90 | 180 | 270
): LocalParseAttempt {
  return {
    ...attempt,
    detected_rotation_deg: deg,
    receipt: attempt.receipt
      ? { ...attempt.receipt, detected_rotation_deg: deg }
      : null,
    receipts: attempt.receipts.map((r) => ({
      ...r,
      detected_rotation_deg: deg,
    })),
  };
}

function scoreParseAttempt(attempt: LocalParseAttempt, rawText: string): number {
  const r = attempt.receipt;
  let score = attempt.ocrConfidence * 0.45;
  if (r) {
    if (r.final_total !== null && r.final_total > 0) {
      score += 36 + Math.round((r.confidence?.printed_total ?? 0.7) * 10);
    }
    if (r.date) score += 26;
    if (r.merchant) {
      score += 24;
      const matchesKnown = KNOWN_MERCHANT_RULES.some((rule) =>
        rule.pattern.test(r.merchant!)
      );
      if (matchesKnown) score += 14;
    }
    if (r.tax !== null) score += 6;
    if (r.card_last4) score += 5;
  }
  const cleanWords = (rawText.match(/\b[A-Za-z]{3,}\b/g) || []).length;
  const priceTokens = (rawText.match(/\d+[.,]\d{2}\b/g) || []).length;
  score += Math.min(18, cleanWords * 1.1 + priceTokens * 3.5);
  return score;
}

/**
 * Runs Multi-Orientation Adaptive Tesseract OCR:
 * - Upright photos (0°) fast-exit on Pass 1 when confident.
 * - Sideways photos (`likelySideways` or weak 0° result) automatically test 90° CW, 270° CW
 *   (using non-cropped `ocrRotated90Buffer` when available), and 180° CW, picking the sharpest
 *   orientation and returning `detected_rotation_deg` so the UI auto-rotates the photo upright!
 */
async function parseImageWithAdaptiveOcr(
  primaryBuffer: Buffer,
  secondaryBuffer: Buffer | null,
  rot90Buffer: Buffer | null,
  likelySideways: boolean,
  photoIndex: number,
  fileName?: string,
  customRules?: VendorCategoryRuleMap
): Promise<LocalParseAttempt> {
  const runOrientation = async (
    deg: 0 | 90 | 180 | 270,
    psm: PSM
  ): Promise<{ attempt: LocalParseAttempt; rawText: string; score: number }> => {
    let buf = primaryBuffer;
    let rad = 0;
    if (deg === 180) {
      buf = primaryBuffer;
      rad = Math.PI;
    } else if (deg === 90) {
      if (rot90Buffer) {
        buf = rot90Buffer;
        rad = 0;
      } else {
        buf = primaryBuffer;
        rad = Math.PI / 2;
      }
    } else if (deg === 270) {
      if (rot90Buffer) {
        // rot90Buffer is already +90 CW, so +180 yields 270 CW with zero cropping
        buf = rot90Buffer;
        rad = Math.PI;
      } else {
        buf = primaryBuffer;
        rad = -Math.PI / 2;
      }
    }

    const ocr = await runOcrSerialized(buf, psm, 18000, rad);
    const attempt = parseReceiptFromText(
      ocr.text,
      photoIndex,
      "local_ocr",
      ocr.confidence,
      fileName,
      customRules
    );
    return {
      attempt,
      rawText: ocr.text,
      score: scoreParseAttempt(attempt, ocr.text),
    };
  };

  const isCleanWinner = (a: LocalParseAttempt) =>
    Boolean(
      a.confident &&
        a.receipt &&
        a.receipt.confidence.printed_total >= 0.85 &&
        a.receipt.confidence.merchant >= 0.80 &&
        a.ocrConfidence >= 55
    );

  // If browser ink projection already flagged vertical text lines, check 90° CW & 270° CW FIRST
  if (likelySideways) {
    const c90 = await runOrientation(90, PSM.SINGLE_BLOCK);
    const c270 = await runOrientation(270, PSM.SINGLE_BLOCK);
    const bestSide = c90.score >= c270.score ? { deg: 90 as const, res: c90 } : { deg: 270 as const, res: c270 };

    if (isCleanWinner(bestSide.res.attempt)) {
      return attachRotationDeg(bestSide.res.attempt, bestSide.deg);
    }

    // Also try 0° in case table texture caused a sideways false positive, plus 180° fallback
    const c0 = await runOrientation(0, PSM.SINGLE_BLOCK);
    const candidates: Array<{ deg: 0 | 90 | 180 | 270; res: typeof c90 }> = [
      { deg: 90, res: c90 },
      { deg: 270, res: c270 },
      { deg: 0, res: c0 },
    ];
    if (!bestSide.res.attempt.confident && !c0.attempt.confident) {
      const c180 = await runOrientation(180, PSM.SINGLE_BLOCK);
      candidates.push({ deg: 180, res: c180 });
    }
    candidates.sort((a, b) => b.res.score - a.res.score);
    const winner = candidates[0];

    // If winner is 0°, fuse with color secondaryBuffer if helpful
    if (winner.deg === 0 && !winner.res.attempt.confident && secondaryBuffer) {
      try {
        const p2Ocr = await runOcrSerialized(secondaryBuffer, PSM.AUTO, 18000);
        const pass2 = parseReceiptFromText(
          p2Ocr.text,
          photoIndex,
          "local_ocr",
          p2Ocr.confidence,
          fileName,
          customRules
        );
        return attachRotationDeg(fuseTwoPassAttempts(winner.res.attempt, pass2), 0);
      } catch {
        // ignore secondary failure
      }
    }
    return attachRotationDeg(winner.res.attempt, winner.deg);
  }

  // Standard upright-first flow
  const p1 = await runOrientation(0, PSM.SINGLE_BLOCK);
  if (isCleanWinner(p1.attempt)) {
    return attachRotationDeg(p1.attempt, 0);
  }

  // Pass 2 on 0° with AUTO layout + original photo
  let bestZero = p1.attempt;
  let bestZeroScore = p1.score;
  try {
    const p2Buf = secondaryBuffer || primaryBuffer;
    const p2Ocr = await runOcrSerialized(p2Buf, PSM.AUTO, 18000);
    const pass2 = parseReceiptFromText(
      p2Ocr.text,
      photoIndex,
      "local_ocr",
      p2Ocr.confidence,
      fileName,
      customRules
    );
    const fused = fuseTwoPassAttempts(p1.attempt, pass2);
    const fusedScore = scoreParseAttempt(
      fused,
      p1.rawText.length >= p2Ocr.text.length ? p1.rawText : p2Ocr.text
    );
    if (fusedScore >= bestZeroScore) {
      bestZero = fused;
      bestZeroScore = fusedScore;
    }
  } catch {
    // keep p1
  }

  if (bestZero.confident && bestZero.ocrConfidence >= 55) {
    return attachRotationDeg(bestZero, 0);
  }

  // Upright wasn't confident (missing fields or garbled sideways text) — probe 90°, 270°, 180°!
  const altCandidates: Array<{
    deg: 90 | 270 | 180;
    res: { attempt: LocalParseAttempt; rawText: string; score: number };
  }> = [];

  try {
    const c90 = await runOrientation(90, PSM.SINGLE_BLOCK);
    altCandidates.push({ deg: 90, res: c90 });
    const c270 = await runOrientation(270, PSM.SINGLE_BLOCK);
    altCandidates.push({ deg: 270, res: c270 });

    const bestSide = c90.score >= c270.score ? c90 : c270;
    // Only spend time testing 180° if 90/270 didn't already clearly solve the receipt
    if (!bestSide.attempt.confident) {
      const c180 = await runOrientation(180, PSM.SINGLE_BLOCK);
      altCandidates.push({ deg: 180, res: c180 });
    }
  } catch {
    // fallback safely
  }

  altCandidates.sort((a, b) => b.res.score - a.res.score);
  const topAlt = altCandidates[0];
  if (
    topAlt &&
    (topAlt.res.score > bestZeroScore + 10 ||
      (topAlt.res.attempt.confident && !bestZero.confident))
  ) {
    return attachRotationDeg(topAlt.res.attempt, topAlt.deg);
  }

  return attachRotationDeg(bestZero, 0);
}

/**
 * Super-Smart Local Receipt & PDF Parser (0 AI tokens):
 * - Digital multi-page PDFs: page-by-page extraction with continuation-page merging
 * - Scanned PDFs (CamScanner / iPhone scan): extracts embedded JPEG pages & runs OCR
 * - Photos: multi-orientation adaptive Tesseract OCR (0°, 90°, 270°, 180°) using shadow-removed + uncropped 90° buffers
 * - Intelligence: OCR error repair, 150+ US/Texas merchant dictionary, math-verified totals/tax/tip,
 *   label-prioritized dates + filename date fallback, and Texas Schedule C categorization.
 */
export async function tryParsePhotoLocally(
  photo: {
    globalIndex: number;
    mimeType: string;
    base64Data: string;
    ocrBase64Data?: string;
    ocrRotated90Base64Data?: string;
    likelySideways?: boolean;
    fileName?: string;
  },
  customRules?: VendorCategoryRuleMap
): Promise<LocalParseAttempt> {
  const mime = (photo.mimeType || "image/jpeg").toLowerCase();
  const buffer = Buffer.from(photo.base64Data || "", "base64");

  if (buffer.length === 0) {
    return {
      confident: false,
      reason: "Empty file payload",
      receipt: null,
      receipts: [],
      rawTextLength: 0,
      ocrConfidence: 0,
    };
  }

  // 1. PDF Handling: Multi-page digital text + scanned embedded JPEG fallback
  if (mime === "application/pdf") {
    try {
      const pdfResult = await extractText(new Uint8Array(buffer), {
        mergePages: false,
      });
      const rawPages: string[] = Array.isArray(pdfResult.text)
        ? pdfResult.text.map((t) => String(t || ""))
        : [String(pdfResult.text || "")];

      const combinedLen = rawPages
        .join("")
        .replace(/\s+/g, "").length;

      // Case A: Digital PDF with embedded text
      if (combinedLen >= 20) {
        // Merge continuation pages (e.g. a 2-page invoice where page 1 has header and page 2 has total)
        const logicalDocs: string[] = [];
        for (const pageText of rawPages) {
          if (pageText.replace(/\s+/g, "").length < 12) continue;
          if (logicalDocs.length === 0) {
            logicalDocs.push(pageText);
            continue;
          }
          const prevAttempt = parseReceiptFromText(
            logicalDocs[logicalDocs.length - 1],
            photo.globalIndex,
            "local_pdf",
            100,
            photo.fileName,
            customRules
          );
          const currAttempt = parseReceiptFromText(
            pageText,
            photo.globalIndex,
            "local_pdf",
            100,
            photo.fileName,
            customRules
          );
          const prevHasTotal = Boolean(prevAttempt.receipt?.final_total);
          const currHasOwnHeader = Boolean(
            currAttempt.receipt?.merchant && currAttempt.receipt?.date
          );

          // If previous page had no total and current page looks like continuation, merge into 1 invoice
          if (!prevHasTotal && !currHasOwnHeader) {
            logicalDocs[logicalDocs.length - 1] += "\n" + pageText;
          } else {
            logicalDocs.push(pageText);
          }
        }

        const attempts = logicalDocs.map((doc) =>
          parseReceiptFromText(
            doc,
            photo.globalIndex,
            "local_pdf",
            100,
            photo.fileName,
            customRules
          )
        );
        const validReceipts = attempts
          .map((a) => a.receipt)
          .filter((r): r is LocalParsedReceipt => r !== null);

        const allConfident =
          attempts.length > 0 && attempts.every((a) => a.confident);

        return {
          confident: allConfident,
          reason: allConfident
            ? undefined
            : attempts.find((a) => !a.confident)?.reason ||
              "Could not read all PDF fields cleanly",
          receipt: validReceipts[0] ?? null,
          receipts: validReceipts,
          rawTextLength: combinedLen,
          ocrConfidence: 100,
        };
      }

      // Case B: Scanned / CamScanner PDF with 0 embedded text -> extract embedded JPEG pages & OCR!
      const embeddedJpegs = extractEmbeddedJpegsFromPdf(buffer, 10);
      if (embeddedJpegs.length > 0) {
        const scannedReceipts: LocalParsedReceipt[] = [];
        let allConfident = true;
        let totalTextLen = 0;
        let confSum = 0;
        let firstReason: string | undefined;

        for (const jpegBuf of embeddedJpegs) {
          const attempt = await parseImageWithAdaptiveOcr(
            jpegBuf,
            null,
            null,
            false,
            photo.globalIndex,
            photo.fileName,
            customRules
          );
          totalTextLen += attempt.rawTextLength;
          confSum += attempt.ocrConfidence;
          if (!attempt.confident) {
            allConfident = false;
            if (!firstReason) firstReason = attempt.reason;
          }
          if (attempt.receipt) {
            scannedReceipts.push(attempt.receipt);
          }
        }

        if (scannedReceipts.length > 0) {
          return {
            confident: allConfident,
            reason: allConfident ? undefined : firstReason,
            receipt: scannedReceipts[0],
            receipts: scannedReceipts,
            rawTextLength: totalTextLen,
            ocrConfidence: Math.round(confSum / embeddedJpegs.length),
          };
        }
      }

      return {
        confident: false,
        reason:
          "Scanned PDF has no selectable text or extractable JPEG streams — try uploading a photo/screenshot of the page",
        receipt: null,
        receipts: [],
        rawTextLength: combinedLen,
        ocrConfidence: 0,
      };
    } catch (err) {
      return {
        confident: false,
        reason:
          err instanceof Error
            ? `PDF text read failed: ${err.message}`
            : "PDF text read failed",
        receipt: null,
        receipts: [],
        rawTextLength: 0,
        ocrConfidence: 0,
      };
    }
  }

  // 2. Image local OCR via Multi-Orientation Adaptive Tesseract (zero AI tokens)
  if (
    mime.startsWith("image/") &&
    mime !== "image/heic" &&
    mime !== "image/heif"
  ) {
    try {
      const enhancedBuffer = photo.ocrBase64Data
        ? Buffer.from(photo.ocrBase64Data, "base64")
        : null;
      const rot90Buffer = photo.ocrRotated90Base64Data
        ? Buffer.from(photo.ocrRotated90Base64Data, "base64")
        : null;
      const primary =
        enhancedBuffer && enhancedBuffer.length > 0 ? enhancedBuffer : buffer;
      const secondary =
        enhancedBuffer && enhancedBuffer.length > 0 ? buffer : null;

      return await parseImageWithAdaptiveOcr(
        primary,
        secondary,
        rot90Buffer && rot90Buffer.length > 0 ? rot90Buffer : null,
        Boolean(photo.likelySideways),
        photo.globalIndex,
        photo.fileName,
        customRules
      );
    } catch (err) {
      return {
        confident: false,
        reason:
          err instanceof Error
            ? `Local OCR error: ${err.message}`
            : "Local OCR error",
        receipt: null,
        receipts: [],
        rawTextLength: 0,
        ocrConfidence: 0,
      };
    }
  }

  return {
    confident: false,
    reason: `Unsupported format for local parser (${mime})`,
    receipt: null,
    receipts: [],
    rawTextLength: 0,
    ocrConfidence: 0,
  };
}
