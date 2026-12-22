import type { ReceiptCategory } from "../types";

export const ALL_RECEIPT_CATEGORIES: ReceiptCategory[] = [
  "Meals",
  "Fuel & Auto",
  "Travel",
  "Lodging",
  "Supplies & Tools",
  "Office & Utilities",
  "Other",
];

export interface ScheduleCSectionInfo {
  line: number;
  name: string;
  defaultCategory: ReceiptCategory;
}

export const SCHEDULE_C_SECTIONS: ScheduleCSectionInfo[] = [
  { line: 6, name: "Advertising", defaultCategory: "Office & Utilities" },
  { line: 7, name: "Accounting", defaultCategory: "Other" },
  { line: 8, name: "Bank Charges", defaultCategory: "Other" },
  { line: 9, name: "Cleaning", defaultCategory: "Office & Utilities" },
  { line: 10, name: "Contract Labor", defaultCategory: "Other" },
  { line: 11, name: "Depreciation", defaultCategory: "Other" },
  { line: 12, name: "Insurance", defaultCategory: "Other" },
  { line: 13, name: "Business Loan Interest", defaultCategory: "Other" },
  { line: 14, name: "Legal & Professional Fees", defaultCategory: "Other" },
  { line: 15, name: "Parking Fees & Tolls", defaultCategory: "Travel" },
  { line: 16, name: "Books & Subscriptions", defaultCategory: "Office & Utilities" },
  { line: 17, name: "Tools / Equipment", defaultCategory: "Supplies & Tools" },
  { line: 18, name: "Internet / Cable", defaultCategory: "Office & Utilities" },
  { line: 19, name: "Computer Services & Supplies", defaultCategory: "Office & Utilities" },
  { line: 20, name: "Office Expenses", defaultCategory: "Office & Utilities" },
  { line: 21, name: "Office Rent/Lease", defaultCategory: "Office & Utilities" },
  { line: 22, name: "Rental of Equipment/Machinery", defaultCategory: "Supplies & Tools" },
  { line: 23, name: "Repairs & Maintenance", defaultCategory: "Fuel & Auto" },
  { line: 24, name: "Supplies", defaultCategory: "Supplies & Tools" },
  { line: 25, name: "Taxes & Licenses", defaultCategory: "Other" },
  { line: 26, name: "Travel", defaultCategory: "Travel" },
  { line: 27, name: "Meals & Entertainment", defaultCategory: "Meals" },
  { line: 28, name: "Utilities (Electric, Gas, Water)", defaultCategory: "Office & Utilities" },
  { line: 29, name: "Wages (Employees)", defaultCategory: "Other" },
  { line: 30, name: "Telephone / Fax / Lan Line", defaultCategory: "Office & Utilities" },
  { line: 31, name: "Shipping & Postage", defaultCategory: "Office & Utilities" },
  { line: 32, name: "Printing & Reproduction", defaultCategory: "Office & Utilities" },
  { line: 33, name: "Training and Education", defaultCategory: "Office & Utilities" },
  { line: 34, name: "Dental Lab Fees", defaultCategory: "Supplies & Tools" },
];

const SCHEDULE_C_BY_LINE = new Map<number, ScheduleCSectionInfo>(
  SCHEDULE_C_SECTIONS.map((s) => [s.line, s])
);

export function isValidScheduleCLine(line: unknown): line is number {
  return (
    typeof line === "number" &&
    Number.isInteger(line) &&
    SCHEDULE_C_BY_LINE.has(line)
  );
}

export function getScheduleCSectionInfo(
  line: number | null | undefined
): ScheduleCSectionInfo {
  if (typeof line === "number" && SCHEDULE_C_BY_LINE.has(line)) {
    return SCHEDULE_C_BY_LINE.get(line)!;
  }
  return SCHEDULE_C_BY_LINE.get(24)!;
}

export interface VendorCategoryRuleEntry {
  category: ReceiptCategory;
  scheduleCLine?: number;
  vendorName: string;
  updatedAt: number;
}

export type VendorCategoryRuleMap = Record<string, VendorCategoryRuleEntry>;

const VENDOR_RULES_STORAGE_KEY = "snaptax_vendor_category_rules_v1";

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalizes a merchant / vendor string so store numbers, city suffixes, and corporate tags
 * (e.g. "El Rial #12 - San Juan", "SAM'S CLUB #6241", "Sam's Club") map to the same vendor key.
 */
export function normalizeVendorKey(merchant: string | null | undefined): string {
  const raw = (merchant || "").trim();
  if (!raw) return "";

  let cleaned = raw
    // Strip store numbers like #1234, Store #42, No. 15, Unit 4
    .replace(/\b(?:store|branch|loc|location|unit|no\.?)\s*#?\s*\d+[a-z0-9-]*\b/gi, " ")
    .replace(/#\s*\d+[a-z0-9-]*/gi, " ")
    // Strip trailing location separator suffixes like " - San Juan", " - McAllen TX", ", Austin"
    .replace(/\s+[-–—]\s+[a-z0-9\s.,]{2,}$/i, " ")
    .replace(/,\s*[a-z\s]{2,}(?:,\s*[a-z]{2})?$/i, " ")
    // Normalize apostrophes inside contractions/possessives ("sam's" -> "sams")
    .replace(/['’`]/g, "")
    // Strip common corporate entity suffixes
    .replace(/\b(?:inc|llc|ltd|corp|corporation|co|lp|llp|pllc)\b\.?/gi, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) {
    cleaned = raw
      .toLowerCase()
      .replace(/['’`]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  return cleaned;
}

export function loadVendorCategoryRules(): VendorCategoryRuleMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(VENDOR_RULES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const validSet = new Set<string>(ALL_RECEIPT_CATEGORIES);
    const out: VendorCategoryRuleMap = {};
    for (const [k, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || !val || typeof val !== "object") continue;
      const entry = val as Partial<VendorCategoryRuleEntry>;
      if (typeof entry.category === "string" && validSet.has(entry.category)) {
        out[k] = {
          category: entry.category as ReceiptCategory,
          scheduleCLine: isValidScheduleCLine(entry.scheduleCLine)
            ? entry.scheduleCLine
            : undefined,
          vendorName:
            typeof entry.vendorName === "string" && entry.vendorName.trim()
              ? entry.vendorName.trim()
              : k,
          updatedAt:
            typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function persistVendorCategoryRules(rules: VendorCategoryRuleMap): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(VENDOR_RULES_STORAGE_KEY, JSON.stringify(rules));
  } catch {
    // ignore localStorage quota errors
  }
}

export function upsertVendorCategoryRule(
  currentRules: VendorCategoryRuleMap,
  merchant: string | null | undefined,
  category: ReceiptCategory,
  scheduleCLine?: number | null
): { rules: VendorCategoryRuleMap; vendorKey: string } | null {
  const rawMerchant = (merchant || "").trim();
  if (!rawMerchant) return null;
  if (
    /^check(?:\s*(?:cleared|#\s*\d+|unnumbered|\(unnumbered\)))?$/i.test(rawMerchant) ||
    /\(\s*check\s*#\s*\d+\s*\)\s*$/i.test(rawMerchant)
  ) {
    return null;
  }
  const vendorKey = normalizeVendorKey(rawMerchant);
  if (!vendorKey || vendorKey.length < 2) return null;
  if (vendorKey === "check" || vendorKey === "check cleared" || vendorKey === "check cleared unnumbered") {
    return null;
  }
  const vendorName = rawMerchant || vendorKey;
  const resolvedLine = isValidScheduleCLine(scheduleCLine)
    ? scheduleCLine
    : inferScheduleCLine(vendorName, category);
  const nextRules: VendorCategoryRuleMap = {
    ...currentRules,
    [vendorKey]: {
      category,
      scheduleCLine: resolvedLine,
      vendorName,
      updatedAt: Date.now(),
    },
  };
  persistVendorCategoryRules(nextRules);
  return { rules: nextRules, vendorKey };
}

export function removeVendorCategoryRule(
  currentRules: VendorCategoryRuleMap,
  vendorKey: string
): VendorCategoryRuleMap {
  if (!(vendorKey in currentRules)) return currentRules;
  const next = { ...currentRules };
  delete next[vendorKey];
  persistVendorCategoryRules(next);
  return next;
}

export function findLearnedVendorRule(
  merchant: string | null | undefined,
  customRules?: VendorCategoryRuleMap | Record<string, ReceiptCategory | VendorCategoryRuleEntry>
): { category: ReceiptCategory; scheduleCLine?: number } | null {
  if (!customRules) return null;
  const mKey = normalizeVendorKey(merchant);
  if (!mKey || mKey.length < 2) return null;
  if (
    mKey === "check" ||
    mKey === "check cleared" ||
    mKey === "check cleared unnumbered" ||
    mKey.endsWith(" check")
  ) {
    return null;
  }

  const readEntry = (
    entry: ReceiptCategory | VendorCategoryRuleEntry | undefined
  ): { category: ReceiptCategory; scheduleCLine?: number } | null => {
    if (!entry) return null;
    if (typeof entry === "string") return { category: entry };
    if (!entry.category) return null;
    return {
      category: entry.category,
      scheduleCLine: isValidScheduleCLine(entry.scheduleCLine)
        ? entry.scheduleCLine
        : undefined,
    };
  };

  // 1. Exact normalized vendor key match
  const exact = readEntry(customRules[mKey]);
  if (exact) return exact;

  // 2. Word-boundary prefix/containment match (longest rule wins) for OCR noise like "el rial express"
  let bestRule: { category: ReceiptCategory; scheduleCLine?: number } | null = null;
  let bestLen = 0;
  for (const [ruleKey, val] of Object.entries(customRules)) {
    if (!ruleKey || ruleKey.length < 4) continue;
    if (
      ruleKey === "check" ||
      ruleKey === "check cleared" ||
      ruleKey === "check cleared unnumbered" ||
      ruleKey.endsWith(" check")
    ) {
      continue;
    }
    const parsed = readEntry(val);
    if (!parsed) continue;
    const ruleRegex = new RegExp(`(?:^|\\s)${escapeRegExp(ruleKey)}(?:$|\\s)`);
    if (ruleRegex.test(mKey) && ruleKey.length > bestLen) {
      bestLen = ruleKey.length;
      bestRule = parsed;
    }
  }
  return bestRule;
}

export function findLearnedVendorCategory(
  merchant: string | null | undefined,
  customRules?: VendorCategoryRuleMap | Record<string, ReceiptCategory | VendorCategoryRuleEntry>
): ReceiptCategory | null {
  return findLearnedVendorRule(merchant, customRules)?.category ?? null;
}

export interface MerchantRule {
  pattern: RegExp;
  name: string;
  category: ReceiptCategory;
}

export const KNOWN_MERCHANT_RULES: MerchantRule[] = [
  // Fuel, Gas Stations, Convenience Stores & Truck Stops
  { pattern: /\bcitgo\b/i, name: "CITGO", category: "Fuel & Auto" },
  { pattern: /\bel\s*rial\b/i, name: "El Rial", category: "Fuel & Auto" },
  { pattern: /\bstripes\b|\bsunoco\s*stripes\b/i, name: "Stripes", category: "Fuel & Auto" },
  { pattern: /\bbuc[\s-]*ee'?s\b/i, name: "Buc-ee's", category: "Fuel & Auto" },
  { pattern: /\bshell\s*(?:oil|service|station|food)?\b/i, name: "Shell", category: "Fuel & Auto" },
  { pattern: /\bchevron\b/i, name: "Chevron", category: "Fuel & Auto" },
  { pattern: /\bexxon\b|\bmobil\b/i, name: "ExxonMobil", category: "Fuel & Auto" },
  { pattern: /\bvalero\b/i, name: "Valero", category: "Fuel & Auto" },
  { pattern: /\btexaco\b/i, name: "Texaco", category: "Fuel & Auto" },
  { pattern: /\bphillips\s*66\b/i, name: "Phillips 66", category: "Fuel & Auto" },
  { pattern: /\bconoco\b/i, name: "Conoco", category: "Fuel & Auto" },
  { pattern: /\bsunoco\b/i, name: "Sunoco", category: "Fuel & Auto" },
  { pattern: /\bbp\b|\bbp\s*connect\b|\bamoco\b/i, name: "BP", category: "Fuel & Auto" },
  { pattern: /\bmarathon\s*(?:petro|gas|oil)?\b/i, name: "Marathon", category: "Fuel & Auto" },
  { pattern: /\bmurphy\s*usa\b|\bmurphy\s*express\b/i, name: "Murphy USA", category: "Fuel & Auto" },
  { pattern: /\bquiktrip\b|\bqt\s*#?\s*\d+/i, name: "QuikTrip", category: "Fuel & Auto" },
  { pattern: /\bracetrac\b/i, name: "RaceTrac", category: "Fuel & Auto" },
  { pattern: /\blove'?s\s*(?:travel|country)?\b/i, name: "Love's Travel Stops", category: "Fuel & Auto" },
  { pattern: /\bpilot\s*flying\s*j\b|\bflying\s*j\b|\bpilot\s*travel\b/i, name: "Pilot Flying J", category: "Fuel & Auto" },
  { pattern: /\bcircle\s*k\b/i, name: "Circle K", category: "Fuel & Auto" },
  { pattern: /\b7[\s-]*eleven\b/i, name: "7-Eleven", category: "Fuel & Auto" },
  { pattern: /\bspeedway\b/i, name: "Speedway", category: "Fuel & Auto" },
  { pattern: /\bcasey'?s\b/i, name: "Casey's", category: "Fuel & Auto" },
  { pattern: /\bwawa\b/i, name: "Wawa", category: "Fuel & Auto" },
  { pattern: /\bsheetz\b/i, name: "Sheetz", category: "Fuel & Auto" },
  { pattern: /\bta\s*travel\b|\bpetro\s*stopping\b/i, name: "TA Travel Center", category: "Fuel & Auto" },
  { pattern: /\bquick\s*stop\b|\bkwik\s*trip\b|\blonestar\s*fuel\b|\btexas\s*pride\b|\btimewise\b|\btetco\b|\bcorner\s*store\b/i, name: "Corner Store Fuel", category: "Fuel & Auto" },

  // Auto Parts, Tires, Repair & Car Wash
  { pattern: /\bauto\s*zone\b|\bautozone\b/i, name: "AutoZone", category: "Fuel & Auto" },
  { pattern: /\bo'?reilly\s*auto\b|\bo'?reilly\b/i, name: "O'Reilly Auto Parts", category: "Fuel & Auto" },
  { pattern: /\badvance\s*auto\b/i, name: "Advance Auto Parts", category: "Fuel & Auto" },
  { pattern: /\bnapa\s*auto\b|\bnapa\b/i, name: "NAPA Auto Parts", category: "Fuel & Auto" },
  { pattern: /\bdiscount\s*tire\b/i, name: "Discount Tire", category: "Fuel & Auto" },
  { pattern: /\bfirestone\b/i, name: "Firestone", category: "Fuel & Auto" },
  { pattern: /\bgoodyear\b/i, name: "Goodyear", category: "Fuel & Auto" },
  { pattern: /\bntb\b|\bnational\s*tire\b/i, name: "NTB Tire & Service", category: "Fuel & Auto" },
  { pattern: /\bpep\s*boys\b/i, name: "Pep Boys", category: "Fuel & Auto" },
  { pattern: /\bjiffy\s*lube\b/i, name: "Jiffy Lube", category: "Fuel & Auto" },
  { pattern: /\btake\s*5\s*oil\b|\btake\s*5\s*car\b/i, name: "Take 5", category: "Fuel & Auto" },
  { pattern: /\bvalvoline\b/i, name: "Valvoline", category: "Fuel & Auto" },
  { pattern: /\bbliss\s*car\s*wash\b|\bmister\s*car\s*wash\b|\bbluewave\b|\bclub\s*car\s*wash\b/i, name: "Car Wash", category: "Fuel & Auto" },

  // Hardware, Building Supply, Contractors & Equipment Rentals
  { pattern: /\bh[0o]me\s*dep[0o]t\b|homedepot\.com/i, name: "The Home Depot", category: "Supplies & Tools" },
  { pattern: /\bl[0o]we'?s\b|lowes\.com/i, name: "Lowe's", category: "Supplies & Tools" },
  { pattern: /\bfl[0o]{2}r\s*(?:&|and)\s*dec[0o]r\b/i, name: "Floor & Decor", category: "Supplies & Tools" },
  { pattern: /\bmccoy'?s\s*building\b|\bmccoy'?s\b/i, name: "McCoy's Building Supply", category: "Supplies & Tools" },
  { pattern: /\bmatt'?s\s*building\b|\bmatt'?s\s*cash\b/i, name: "Matt's Building Materials", category: "Supplies & Tools" },
  { pattern: /\b84\s*lumber\b/i, name: "84 Lumber", category: "Supplies & Tools" },
  { pattern: /\bmorrison\s*supply\b/i, name: "Morrison Supply", category: "Supplies & Tools" },
  { pattern: /\bferguson\b/i, name: "Ferguson", category: "Supplies & Tools" },
  { pattern: /\bgrainger\b/i, name: "Grainger", category: "Supplies & Tools" },
  { pattern: /\bfastenal\b/i, name: "Fastenal", category: "Supplies & Tools" },
  { pattern: /\bsunbelt\s*rental/i, name: "Sunbelt Rentals", category: "Supplies & Tools" },
  { pattern: /\bunited\s*rental/i, name: "United Rentals", category: "Supplies & Tools" },
  { pattern: /\bharbor\s*freight\b/i, name: "Harbor Freight Tools", category: "Supplies & Tools" },
  { pattern: /\bace\s*hardware\b/i, name: "Ace Hardware", category: "Supplies & Tools" },
  { pattern: /\btrue\s*value\b/i, name: "True Value", category: "Supplies & Tools" },
  { pattern: /\btractor\s*supply\b/i, name: "Tractor Supply Co.", category: "Supplies & Tools" },
  { pattern: /\bnorthern\s*tool\b/i, name: "Northern Tool", category: "Supplies & Tools" },
  { pattern: /\bmenards\b/i, name: "Menards", category: "Supplies & Tools" },
  { pattern: /\bsiteone\b/i, name: "SiteOne Landscape Supply", category: "Supplies & Tools" },
  { pattern: /\bsherwin[\s-]*williams\b/i, name: "Sherwin-Williams", category: "Supplies & Tools" },
  { pattern: /\bppg\s*paint/i, name: "PPG Paints", category: "Supplies & Tools" },
  { pattern: /\bbenjamin\s*moore\b/i, name: "Benjamin Moore", category: "Supplies & Tools" },
  { pattern: /\bacademy\s*sports\b/i, name: "Academy Sports + Outdoors", category: "Supplies & Tools" },

  // Wholesale, Office, Telecom, Utilities, Shipping & SaaS
  { pattern: /\bwal[\s-]*mart\b|walmart\.com/i, name: "Walmart", category: "Supplies & Tools" },
  { pattern: /\bsam'?s\s*club\b/i, name: "Sam's Club", category: "Supplies & Tools" },
  { pattern: /\bc[0o]stc[0o]\b/i, name: "Costco", category: "Supplies & Tools" },
  { pattern: /\btarget\b|target\.com/i, name: "Target", category: "Supplies & Tools" },
  { pattern: /\bdollar\s*(?:general|tree)\b|\bfamily\s*dollar\b/i, name: "Dollar General", category: "Supplies & Tools" },
  { pattern: /\b[0o]ffice\s*dep[0o]t\b|\b[0o]fficemax\b/i, name: "Office Depot", category: "Office & Utilities" },
  { pattern: /\bstaples\b/i, name: "Staples", category: "Office & Utilities" },
  { pattern: /\buline\b/i, name: "Uline", category: "Supplies & Tools" },
  { pattern: /\bamazon(?:\.com|\s*business|\s*mktp)?\b|\bamzn\b/i, name: "Amazon", category: "Office & Utilities" },
  { pattern: /\bbest\s*buy\b/i, name: "Best Buy", category: "Office & Utilities" },
  { pattern: /\bmicro\s*center\b/i, name: "Micro Center", category: "Office & Utilities" },
  { pattern: /\bapple\s*store\b|\bapple\.com\b|\bapple\s*inc\b/i, name: "Apple", category: "Office & Utilities" },
  { pattern: /\bdell\b/i, name: "Dell", category: "Office & Utilities" },
  { pattern: /\bvistaprint\b/i, name: "Vistaprint", category: "Office & Utilities" },
  { pattern: /\bfedex\s*office\b/i, name: "FedEx Office", category: "Office & Utilities" },
  { pattern: /\bfedex\b/i, name: "FedEx", category: "Office & Utilities" },
  { pattern: /\bthe\s*ups\s*store\b|\bups\s*store\b|\bunited\s*parcel\b/i, name: "UPS", category: "Office & Utilities" },
  { pattern: /\busps\b|\bpostal\s*service\b|\bunited\s*states\s*postal\b/i, name: "USPS", category: "Office & Utilities" },
  { pattern: /\bdhl\b/i, name: "DHL", category: "Office & Utilities" },
  { pattern: /\bverizon\b/i, name: "Verizon", category: "Office & Utilities" },
  { pattern: /\bat&t\b|\bat\s*&\s*t\b|\batt\.com\b/i, name: "AT&T", category: "Office & Utilities" },
  { pattern: /\bt[\s-]*mobile\b|\bmetro\s*(?:by\s*t-mobile|pcs)\b/i, name: "T-Mobile", category: "Office & Utilities" },
  { pattern: /\bcricket\s*wireless\b/i, name: "Cricket Wireless", category: "Office & Utilities" },
  { pattern: /\bspectrum\b|\bcharter\s*comm/i, name: "Spectrum", category: "Office & Utilities" },
  { pattern: /\bxfinity\b|\bcomcast\b/i, name: "Xfinity", category: "Office & Utilities" },
  { pattern: /\bfrontier\s*comm/i, name: "Frontier", category: "Office & Utilities" },
  { pattern: /\btxu\s*energy\b|\btxu\b/i, name: "TXU Energy", category: "Office & Utilities" },
  { pattern: /\breliant\s*energy\b|\breliant\b/i, name: "Reliant Energy", category: "Office & Utilities" },
  { pattern: /\bcenterpoint\b/i, name: "CenterPoint Energy", category: "Office & Utilities" },
  { pattern: /\boncor\b/i, name: "Oncor", category: "Office & Utilities" },
  { pattern: /\bcps\s*energy\b/i, name: "CPS Energy", category: "Office & Utilities" },
  { pattern: /\bmagic\s*valley\b|\baep\s*texas\b|\btexas\s*gas\b/i, name: "Texas Utility", category: "Office & Utilities" },
  { pattern: /\bquickbooks\b|\bintuit\b/i, name: "QuickBooks", category: "Office & Utilities" },
  { pattern: /\badobe\b/i, name: "Adobe", category: "Office & Utilities" },
  { pattern: /\bmicrosoft\b|\bmsft\b/i, name: "Microsoft", category: "Office & Utilities" },
  { pattern: /\bgoogle\s*(?:workspace|cloud|ads|one)\b/i, name: "Google", category: "Office & Utilities" },
  { pattern: /\bgodaddy\b/i, name: "GoDaddy", category: "Office & Utilities" },
  { pattern: /\bzoom\s*video\b|\bzoom\.us\b/i, name: "Zoom", category: "Office & Utilities" },
  { pattern: /\bdropbox\b/i, name: "Dropbox", category: "Office & Utilities" },
  { pattern: /\bdocusign\b/i, name: "DocuSign", category: "Office & Utilities" },
  { pattern: /\bcanva\b/i, name: "Canva", category: "Office & Utilities" },
  { pattern: /\bpublic\s*storage\b/i, name: "Public Storage", category: "Office & Utilities" },
  { pattern: /\bextra\s*space\s*storage\b/i, name: "Extra Space Storage", category: "Office & Utilities" },
  { pattern: /\bcubesmart\b/i, name: "CubeSmart", category: "Office & Utilities" },

  // Travel, Airlines, Rental Cars, Tolls & Moving Trucks
  { pattern: /\bu[\s-]*haul\b/i, name: "U-Haul", category: "Travel" },
  { pattern: /\bpenske\b/i, name: "Penske Truck Rental", category: "Travel" },
  { pattern: /\btxtag\b/i, name: "TxTag", category: "Travel" },
  { pattern: /\bntta\b/i, name: "NTTA TollTag", category: "Travel" },
  { pattern: /\bhctra\b|\bez\s*tag\b/i, name: "HCTRA EZ TAG", category: "Travel" },
  { pattern: /\buber\b/i, name: "Uber", category: "Travel" },
  { pattern: /\blyft\b/i, name: "Lyft", category: "Travel" },
  { pattern: /\bsouthwest\s*air/i, name: "Southwest Airlines", category: "Travel" },
  { pattern: /\bamerican\s*air/i, name: "American Airlines", category: "Travel" },
  { pattern: /\bunited\s*air/i, name: "United Airlines", category: "Travel" },
  { pattern: /\bdelta\s*air/i, name: "Delta Air Lines", category: "Travel" },
  { pattern: /\bspirit\s*air/i, name: "Spirit Airlines", category: "Travel" },
  { pattern: /\bfrontier\s*air/i, name: "Frontier Airlines", category: "Travel" },
  { pattern: /\ballegiant\b/i, name: "Allegiant Air", category: "Travel" },
  { pattern: /\benterprise\s*rent/i, name: "Enterprise Rent-A-Car", category: "Travel" },
  { pattern: /\bhertz\b/i, name: "Hertz", category: "Travel" },
  { pattern: /\bavis\s*rent|\bavis\b/i, name: "Avis", category: "Travel" },
  { pattern: /\bbudget\s*rent/i, name: "Budget Car Rental", category: "Travel" },
  { pattern: /\bnational\s*car\b|\balamo\s*rent\b/i, name: "National Car Rental", category: "Travel" },

  // Lodging / Hotels
  { pattern: /\bmarriott\b|\bcourtyard\b|\bfairfield\s*inn\b|\bresidence\s*inn\b|\bspringhill\b|\btowneplace\b/i, name: "Marriott", category: "Lodging" },
  { pattern: /\bhilton\b|\bhampton\s*inn\b|\bdoubletree\b|\bembassy\s*suites\b|\bhomewood\s*suites\b|\btru\s*by\s*hilton\b|\bhome2\s*suites\b/i, name: "Hilton", category: "Lodging" },
  { pattern: /\bholiday\s*inn\b|\bihg\b|\bcrowne\s*plaza\b|\bstaybridge\b|\bcandlewoo?d\b/i, name: "Holiday Inn", category: "Lodging" },
  { pattern: /\bhyatt\b/i, name: "Hyatt", category: "Lodging" },
  { pattern: /\bla\s*quinta\b/i, name: "La Quinta Inn", category: "Lodging" },
  { pattern: /\bbest\s*western\b/i, name: "Best Western", category: "Lodging" },
  { pattern: /\bwyndham\b|\bdays\s*inn\b|\bsuper\s*8\b|\bramada\b|\bmicrotel\b|\bwingate\b/i, name: "Wyndham", category: "Lodging" },
  { pattern: /\bdrury\s*inn\b|\bcomfort\s*inn\b|\bquality\s*inn\b|\becono\s*lodge\b|\bmotel\s*6\b|\bred\s*roof\b/i, name: "Hotel", category: "Lodging" },
  { pattern: /\bairbnb\b/i, name: "Airbnb", category: "Lodging" },
  { pattern: /\bvrbo\b/i, name: "VRBO", category: "Lodging" },

  // Meals, Restaurants, Coffee & Groceries (Texas, RGV & National)
  { pattern: /\buber\s*eats\b/i, name: "Uber Eats", category: "Meals" },
  { pattern: /\btsunami\s*sushi\b/i, name: "Tsunami Sushi", category: "Meals" },
  { pattern: /\btaco\s*palenque\b|\bpalenque\s*grill\b/i, name: "Taco Palenque", category: "Meals" },
  { pattern: /\blaredo\s*taco\b/i, name: "Laredo Taco Company", category: "Meals" },
  { pattern: /\bstarbucks\b/i, name: "Starbucks", category: "Meals" },
  { pattern: /\bdutch\s*bros\b/i, name: "Dutch Bros Coffee", category: "Meals" },
  { pattern: /\bdunkin'?/i, name: "Dunkin'", category: "Meals" },
  { pattern: /\bwhataburger\b/i, name: "Whataburger", category: "Meals" },
  { pattern: /\bchick[\s-]*fil[\s-]*a\b/i, name: "Chick-fil-A", category: "Meals" },
  { pattern: /\bmcdonald'?s\b/i, name: "McDonald's", category: "Meals" },
  { pattern: /\bwendy'?s\b|\bburger\s*king\b|\btaco\s*bell\b|\bjack\s*in\s*the\s*box\b|\bpopeyes\b|\braising\s*cane'?s\b|\bwingstop\b|\bsonic\s*drive\b|\bdairy\s*queen\b|\bchurch'?s\b/i, name: "Fast Food Restaurant", category: "Meals" },
  { pattern: /\bchipotle\b/i, name: "Chipotle", category: "Meals" },
  { pattern: /\bpanera\b/i, name: "Panera Bread", category: "Meals" },
  { pattern: /\bsubway\b/i, name: "Subway", category: "Meals" },
  { pattern: /\bchuy'?s\b/i, name: "Chuy's", category: "Meals" },
  { pattern: /\btorchy'?s\b/i, name: "Torchy's Tacos", category: "Meals" },
  { pattern: /\brudy'?s\s*(?:country|bbq|bar)/i, name: "Rudy's BBQ", category: "Meals" },
  { pattern: /\bpappasito'?s\b/i, name: "Pappasito's", category: "Meals" },
  { pattern: /\bpappadeaux\b/i, name: "Pappadeaux", category: "Meals" },
  { pattern: /\bchili'?s\b|\bapplebee'?s\b|\bolive\s*garden\b|\blonghorn\b|\btexas\s*roadhouse\b|\boutback\b|\bred\s*lobster\b|\bcracker\s*barrel\b|\bbuffalo\s*wild\s*wings\b|\bp\.?f\.?\s*chang'?s\b|\bcheesecake\s*factory\b/i, name: "Restaurant", category: "Meals" },
  { pattern: /\bdenny'?s\b|\bihop\b|\bwaffle\s*house\b/i, name: "Diner", category: "Meals" },
  { pattern: /\bpanda\s*express\b/i, name: "Panda Express", category: "Meals" },
  { pattern: /\bdomino'?s\b|\bpizza\s*hut\b|\blittle\s*caesars\b|\bpapa\s*john'?s\b/i, name: "Pizza", category: "Meals" },
  { pattern: /\bdoordash\b/i, name: "DoorDash", category: "Meals" },
  { pattern: /\bgrubhub\b/i, name: "Grubhub", category: "Meals" },
  { pattern: /\bh[\s-]*e[\s-]*b\b|\bmi\s*tienda\b/i, name: "H-E-B", category: "Meals" },
  { pattern: /\bkroger\b|\brandalls\b|\btom\s*thumb\b|\bfiesta\s*mart\b|\bjunior'?s\s*supermarket\b|\bel\s*rancho\b|\bsprouts\b|\bwhole\s*foods\b|\btrader\s*joe'?s\b|\baldi\b/i, name: "Grocery / Market", category: "Meals" },

  // Dental Lab & Medical/Dental Suppliers
  { pattern: /\bmars\s*dental|\bdental\s*lab\b|\bhenry\s*schein\b|\bpatterson\s*dental\b|\bbenco\s*dental\b|\bglidewell\b|\bstraumann\b|\bnobel\s*biocare\b|\bivoclar\b|\bdentsply\b/i, name: "Dental Lab Fees", category: "Supplies & Tools" },

  // Insurance & Accounting -> Other
  { pattern: /\bb\s*&\s*b\s*insurance\b|\bfred\s*loya\b|\bstate\s*farm\b/i, name: "Insurance Agency", category: "Other" },
  { pattern: /\bgeico\b/i, name: "GEICO", category: "Other" },
  { pattern: /\bprogressive\b/i, name: "Progressive Insurance", category: "Other" },
  { pattern: /\bhiscox\b/i, name: "Hiscox Insurance", category: "Other" },

  // Convenience / Fuel & Local RGV Merchants seen on bank statements
  { pattern: /\bxoom\b|\bbreaktime\b|\bse40\d{3}\b/i, name: "Gas / Fuel Stop", category: "Fuel & Auto" },
  { pattern: /\bsoapbox\s*express\b/i, name: "Soapbox Express Car Wash", category: "Fuel & Auto" },
  { pattern: /\btvcmcamotorc\b/i, name: "Auto / Motor Service", category: "Fuel & Auto" },
  { pattern: /\bparis\s*bakery\b|\blotus\s*cafe\b|\bgrand\s*china\b|\bla\s*costa\s*grill\b|\bcheddars\b|\brussos\b|\bbright\s*star\s*grocer\b|\btejano\b/i, name: "Restaurant / Cafe", category: "Meals" },
  { pattern: /\bsed\*?magic\s*valley\b|\bmagic\s*valley\s*ec\b/i, name: "Magic Valley Electric Co-op", category: "Office & Utilities" },
  { pattern: /\bverizonwrlss\b/i, name: "Verizon Wireless", category: "Office & Utilities" },
];

/**
 * Classifies a receipt into one of the 7 clean tax categories using merchant rules + text keywords.
 */
export function classifyReceiptCategory(
  merchant: string | null | undefined,
  extraText = "",
  customRules?: VendorCategoryRuleMap | Record<string, ReceiptCategory | VendorCategoryRuleEntry>
): ReceiptCategory {
  const learned = findLearnedVendorCategory(merchant, customRules);
  if (learned) {
    return learned;
  }

  const mText = (merchant || "").trim();
  const combined = `${mText} ${extraText}`.toLowerCase();

  // Check explicit merchant name rules first (priority on merchant string itself)
  for (const rule of KNOWN_MERCHANT_RULES) {
    if (mText && rule.pattern.test(mText)) {
      return rule.category;
    }
  }
  for (const rule of KNOWN_MERCHANT_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.category;
    }
  }

  // Lodging keywords
  if (
    /\b(hotel|motel|inn\b|resort|lodging|suites?|airbnb|vrbo|room\s*charge|check[\s-]*in|check[\s-]*out|occupancy\s*tax|hostel)\b/.test(
      combined
    )
  ) {
    return "Lodging";
  }

  // Fuel & Auto keywords (gas stations, pump receipts, automotive, tires, washes)
  if (
    /\b(fuel|petrol|gasoline|unleaded|regular\s*unleaded|super\s*unleaded|diesel|gallon|gal\b|pump\s*#?|gas\s*station|service\s*station|convenience|conv\s*store|mart\b|oil\s*change|lube|tire|tires|brake|muffler|auto\s*parts|automotive|car\s*wash|body\s*shop|alignment|smog|inspection|mechanic|towing|diesel\s*exhaust|def\b)\b/.test(
      combined
    )
  ) {
    return "Fuel & Auto";
  }

  // Travel keywords (flights, transit, rideshare, parking, tolls, rental cars)
  if (
    /\b(airline|airways|flight|boarding\s*pass|baggage|airport|parking|garage|valet|toll|txtag|ntta|ez\s*tag|tollway|uber|lyft|taxi|cab\b|shuttle|train|amtrak|rail|metro|transit|rental\s*car|car\s*rental|u-haul|mileage)\b/.test(
      combined
    )
  ) {
    return "Travel";
  }

  // Meals keywords (food, dining, coffee, taquerias, grocers)
  if (
    /\b(restaurant|cafe|coffee|espresso|latte|bakery|donut|bagel|grill|taqueria|taco|tacos|bbq|barbecue|smoke\s*house|pizza|pizzeria|burger|burgers|bistro|diner|kitchen|steakhouse|sushi|hibachi|ramen|noodle|pho|thai|mexican|cantina|mariscos|seafood|wings|deli|sandwich|sub\b|catering|lunch|dinner|breakfast|brunch|bar\s*&\s*grill|canton|buffet|food\s*truck|server\s*:|table\s*#|guest\s*check|gratuity|supermarket|grocery|groceries|meat\s*market|carniceria|panaderia)\b/.test(
      combined
    )
  ) {
    return "Meals";
  }

  // Supplies & Tools keywords (hardware, lumber, materials, tools, wholesale warehouse)
  if (
    /\b(hardware|lumber|building\s*supply|building\s*material|tools?|power\s*tool|equipment\s*rental|rentals?|paint|plumbing|electrical|hvac|drywall|concrete|roofing|flooring|tile|fencing|welding|steel|metal|nursery|landscape|lawn|farm|feed|ranch|contractor|supply\s*co|supplies|wholesale|industrial)\b/.test(
      combined
    )
  ) {
    return "Supplies & Tools";
  }

  // Office & Utilities keywords (phone, internet, utilities, SaaS, shipping, printing, office)
  if (
    /\b(office|paper|ink|toner|printer|computer|laptop|electronics|software|saas|subscription|internet|wifi|fiber|broadband|wireless|cellular|mobile|phone|telecom|electric|electricity|power\s*company|water\s*bill|sewer|natural\s*gas|utility|utilities|shipping|postage|freight|courier|mail|parcel|printing|print\s*shop|copy\s*center|signs?|storage\s*unit|self\s*storage|hosting|domain)\b/.test(
      combined
    )
  ) {
    return "Office & Utilities";
  }

  return "Other";
}

/**
 * Normalizes any category string (including legacy AI outputs like "Gas", "Fuel", "Hardware",
 * "Office", or misclassified "Other") into one of the canonical ReceiptCategory values.
 */
export function resolveReceiptCategory(
  rawCategory: string | null | undefined,
  merchant: string | null | undefined,
  extraText = "",
  customRules?: VendorCategoryRuleMap | Record<string, ReceiptCategory | VendorCategoryRuleEntry>
): ReceiptCategory {
  const learned = findLearnedVendorCategory(merchant, customRules);
  if (learned) {
    return learned;
  }

  const c = (rawCategory || "").trim();
  const cl = c.toLowerCase();

  // Direct exact match for non-Other categories (unless merchant strongly screams a specific mismatch? Check merchant first for known errors!)
  const inferred = classifyReceiptCategory(merchant, extraText, customRules);

  // If current category is missing, "Other", or legacy "Office" on a hardware/tool merchant, upgrade via inferred rule
  if (!c || cl === "other" || cl === "uncategorized" || cl === "misc" || cl === "miscellaneous") {
    return inferred !== "Other" ? inferred : "Other";
  }

  // Map synonym strings that Gemini or older data might output
  if (cl === "meals" || /\b(meal|food|dining|restaurant|coffee|grocery|groceries|drink)\b/.test(cl)) {
    return "Meals";
  }
  if (
    cl === "fuel & auto" ||
    /\b(fuel|gas|diesel|auto|car|vehicle|tire|maintenance|repair|car\s*wash)\b/.test(cl)
  ) {
    return "Fuel & Auto";
  }
  if (cl === "lodging" || /\b(hotel|motel|lodging|stay|accommodation)\b/.test(cl)) {
    return "Lodging";
  }
  if (cl === "travel" || /\b(travel|flight|airline|airfare|parking|toll|rideshare|uber|lyft|transit)\b/.test(cl)) {
    // Notice: if legacy AI labeled a gas station "Travel", upgrade to "Fuel & Auto" if inferred is Fuel & Auto
    return inferred === "Fuel & Auto" ? "Fuel & Auto" : "Travel";
  }
  if (
    cl === "supplies & tools" ||
    /\b(suppl|tool|hardware|material|lumber|equipment)\b/.test(cl)
  ) {
    return "Supplies & Tools";
  }
  if (
    cl === "office & utilities" ||
    cl === "office" ||
    /\b(office|utilit|phone|telecom|internet|software|saas|postage|shipping|print)\b/.test(cl)
  ) {
    // If legacy AI dumped Home Depot/Lowe's/Walmart into "Office", upgrade to "Supplies & Tools"
    if (inferred === "Supplies & Tools" || inferred === "Fuel & Auto") {
      return inferred;
    }
    return "Office & Utilities";
  }

  // Fallback to inferred
  return inferred;
}

/**
 * Infers the exact IRS Schedule C Part II line (6–33) from merchant name, category, and receipt text.
 */
export function inferScheduleCLine(
  merchant: string | null | undefined,
  category: string | null | undefined,
  extraText = ""
): number {
  const combined = `${merchant || ""} ${extraText}`.toLowerCase();
  const cat = (category || "").trim();

  if (
    /\b(dental\s*lab|mars\s*dental|henry\s*schein|patterson\s*dental|benco\s*dental|glidewell|straumann|nobel\s*biocare|ivoclar|dentsply)\b/.test(
      combined
    )
  ) {
    return 34; // Dental Lab Fees
  }
  if (/\b(google\s*ads|facebook\s*ads|meta\s*ads|advertising|marketing|yelp\s*ads|billboard|promo)\b/.test(combined)) {
    return 6; // Advertising
  }
  if (/\b(account|accounting|cpa|bookkeep|quickbooks|intuit|turbotax|mango\.tax|tax\s*prep)\b/.test(combined)) {
    return 7; // Accounting
  }
  if (/\b(bank|paper\s*statement\s*fee|service\s*charge|monthly\s*fee|nsf\s*fee|stripe|paypal|square\s*fee|merchant\s*fee|wire\s*fee|overdraft)\b/.test(combined)) {
    return 8; // Bank Charges
  }
  if (/\b(clean|janitor|maid|pressure\s*wash|laundry)\b/.test(combined)) {
    return 9; // Cleaning
  }
  if (/\b(contract|subcontract|labor|freelance|upwork|fiverr)\b/.test(combined)) {
    return 10; // Contract Labor
  }
  if (/\b(insurance|b\s*&\s*b\s*ins|fred\s*loya|liability|geico|state\s*farm|progressive|allstate|usaa|hiscox)\b/.test(combined)) {
    return 12; // Insurance
  }
  if (/\b(loan\s*interest|interest\s*charge)\b/.test(combined)) {
    return 13; // Business Loan Interest
  }
  if (/\b(legal|attorney|law\s*firm|law\s*office|notary|legalzoom)\b/.test(combined)) {
    return 14; // Legal & Professional Fees
  }
  if (/\b(parking|garage|valet|toll|txtag|ntta|ez\s*tag|hctra|uber|lyft|taxi)\b/.test(combined)) {
    return 15; // Parking Fees & Tolls
  }
  if (/\b(book|subscription|adobe|microsoft|google\s*workspace|zoom|dropbox|docusign|canva|mailchimp|godaddy|saas)\b/.test(combined)) {
    return 16; // Books & Subscriptions
  }
  if (/\b(sunbelt\s*rental|united\s*rental|equipment\s*rental|u[\s-]*haul|penske)\b/.test(combined)) {
    return 22; // Rental of Equipment/Machinery
  }
  if (
    /\b(tool|equipment|hardware|h[0o]me\s*dep[0o]t|l[0o]we'?s|harbor\s*freight|ace\s*hardware|true\s*value|tractor\s*supply|northern\s*tool|grainger|fastenal|ferguson|mccoy|matt'?s\s*building|84\s*lumber|fl[0o]{2}r\s*(?:&|and)\s*dec[0o]r|menards|sherwin|ppg\s*paint|benjamin\s*moore|siteone)\b/.test(
      combined
    )
  ) {
    return 17; // Tools / Equipment
  }
  if (/\b(internet|spectrum|xfinity|comcast|frontier|cox|fiber|starlink|wifi|broadband)\b/.test(combined)) {
    return 18; // Internet / Cable
  }
  if (/\b(computer|apple\s*store|apple\.com|dell|best\s*buy|micro\s*center|lenovo|newegg|laptop|printer|toner|ink)\b/.test(combined)) {
    return 19; // Computer Services & Supplies
  }
  if (/\b(office\s*rent|lease|housing|mortgage|apartment|property\s*mgmt|property\s*management|landlord|hoa\b|rent\b|storage|public\s*storage|extra\s*space|cubesmart|regus|wework)\b/.test(combined)) {
    return 21; // Office Rent/Lease
  }
  if (
    /\b(repair|maintenance|auto\s*zone|autozone|o'?reilly|advance\s*auto|napa\s*auto|discount\s*tire|firestone|goodyear|ntb|pep\s*boys|jiffy\s*lube|take\s*5|valvoline|brake|muffler|mechanic|alignment|towing)\b/.test(
      combined
    )
  ) {
    return 23; // Repairs & Maintenance
  }
  if (/\b(license|permit|registration|city\s*of|county\s*of|texas\s*comptroller|irs|dmv)\b/.test(combined)) {
    return 25; // Taxes & Licenses
  }
  if (/\b(txu|reliant|centerpoint|oncor|cps\s*energy|electric|electricity|water\s*util|atmos\s*energy|aep\s*texas|magic\s*valley|utility)\b/.test(combined)) {
    return 28; // Utilities (Electric, Gas, Water)
  }
  if (/\b(verizon|at&t|at\s*&\s*t|t[\s-]*mobile|cricket|metro\s*pcs|mint\s*mobile|telephone|wireless|cellular)\b/.test(combined)) {
    return 30; // Telephone / Fax / Lan Line
  }
  if (/\b(ups\b|the\s*ups\s*store|fedex(?!\s*office)|usps|dhl|postal|shipping|postage|stamps\.com|pirate\s*ship)\b/.test(combined)) {
    return 31; // Shipping & Postage
  }
  if (/\b(print|copy|fedex\s*office|kinko|signarama|fastsigns|vistaprint)\b/.test(combined)) {
    return 32; // Printing & Reproduction
  }
  if (/\b(train|course|education|udemy|coursera|seminar|workshop)\b/.test(combined)) {
    return 33; // Training and Education
  }
  if (
    cat === "Fuel & Auto" ||
    cat === "Travel" ||
    cat === "Lodging" ||
    /\b(citgo|el\s*rial|shell|chevron|exxon|mobil|valero|texaco|phillips\s*66|conoco|sunoco|buc-?ee|quiktrip|racetrac|love'?s|pilot|murphy|circle\s*k|stripes|7[\s-]*eleven|speedway|xoom|breaktime|se40\d{3}|fuel|diesel|gas\s*station|car\s*wash|soapbox\s*express|hotel|motel|marriott|hilton|hyatt|holiday\s*inn|la\s*quinta|airbnb|vrbo|airline|southwest|american\s*air|united\s*air|delta)\b/.test(
      combined
    )
  ) {
    return 26; // Travel
  }
  if (
    cat === "Meals" ||
    /\b(restaurant|cafe|coffee|starbucks|whataburger|chick[\s-]*fil[\s-]*a|mcdonald|chipotle|panera|subway|chuy|torchy|rudy|pappas|grill|taqueria|taco|bbq|pizza|pizzeri|burger|bistro|diner|bakery|cheddars|cracker\s*barrel|grand\s*china|buffet|doordash|uber\s*eats|grubhub|sushi|h[\s-]*e[\s-]*b|kroger|grocery|grocers)\b/.test(
      combined
    )
  ) {
    return 27; // Meals & Entertainment
  }
  if (/\b(office\s*depot|office\s*max|staples|office)\b/.test(combined) || cat === "Office & Utilities") {
    return 20; // Office Expenses
  }
  if (cat === "Supplies & Tools") {
    return 24; // Supplies
  }
  return 24; // Default Part II line: Supplies
}

/**
 * Resolves a receipt's Schedule C Part II line (6–33), prioritizing user-learned vendor rules first,
 * then any valid explicit line from AI/OCR, then deterministic keyword inference.
 */
export function resolveScheduleCLine(
  rawLine: unknown,
  merchant: string | null | undefined,
  category: string | null | undefined,
  extraText = "",
  customRules?: VendorCategoryRuleMap | Record<string, ReceiptCategory | VendorCategoryRuleEntry>
): number {
  const learned = findLearnedVendorRule(merchant, customRules);
  if (learned && isValidScheduleCLine(learned.scheduleCLine)) {
    return learned.scheduleCLine;
  }

  const parsedNum =
    typeof rawLine === "number"
      ? rawLine
      : typeof rawLine === "string" && rawLine.trim() !== ""
      ? Number(rawLine)
      : NaN;
  if (Number.isInteger(parsedNum) && isValidScheduleCLine(parsedNum)) {
    return parsedNum;
  }

  return inferScheduleCLine(merchant, category, extraText);
}

/**
 * Aligns broad ReceiptCategory when a user explicitly changes a receipt's Schedule C Section.
 */
export function syncCategoryFromScheduleCLine(
  currentCategory: ReceiptCategory,
  newLine: number
): ReceiptCategory {
  if (newLine === 26) {
    if (
      currentCategory === "Fuel & Auto" ||
      currentCategory === "Lodging" ||
      currentCategory === "Travel"
    ) {
      return currentCategory;
    }
    return "Travel";
  }
  if (newLine === 23) {
    if (
      currentCategory === "Fuel & Auto" ||
      currentCategory === "Supplies & Tools"
    ) {
      return currentCategory;
    }
    return "Fuel & Auto";
  }
  return getScheduleCSectionInfo(newLine).defaultCategory;
}

/**
 * Strips noisy BBVA/Chase/Wells Fargo debit card prefixes, masked card numbers,
 * POS codes, and phone numbers so vendor names read cleanly in audit logs.
 */
/**
 * Deterministically determines whether a bank transaction is a debit (money OUT / deduction)
 * or credit (money IN / deposit or refund), overriding wrong signs from single-column
 * statements or AI extraction when the description clearly indicates a purchase/withdrawal.
 */
export function inferBankTxDirection(
  rawDescription: string,
  statedDirection: "debit" | "credit",
  checkNumber?: string | null
): "debit" | "credit" {
  const desc = (rawDescription || "").replace(/\s+/g, " ").trim();
  const dl = desc.toLowerCase();

  // Checks are always debits
  if (checkNumber || /\bcheck\s+cleared\b|\bcheck\s*#\s*\d+/i.test(dl)) {
    return "debit";
  }

  // Explicit credits/refunds/deposits win first
  if (
    /\b(?:credit\s+for\s+checkcard|refund|reversal|rebate|return\s+credit|chargeback|merchandise\s+return|branch\s+deposit|mobile\s+deposit|check\s+deposit|remote\s+deposit|ach\s+(?:credit|deposit)|direct\s+deposit|wire\s+(?:credit|in|deposit)|interest\s+(?:paid|earned|credit)|dividend\s+credit|cash\s+deposit|deposit\s+ticket)\b/i.test(
      dl
    )
  ) {
    return "credit";
  }

  // Strong debit cues (PNC, BBVA, Chase, Wells Fargo, BoA, etc.)
  if (
    /\b(?:debit\s+card\s+purchase|recurring\s+debit(?:\s+card)?|debit\s+for\s+checkcard|checkcard\s+purchase|pos\s+purchase|pos\s+debit|atm\s+withdrawal|cash\s+withdrawal|withdrawal\b|ach\s+debit|ach\s+withdrawal|debit\s+for\b|bill\s+pay|paper\s+statement\s+fee|monthly\s+(?:maintenance|service)\s+fee|service\s+charge|overdraft\s+fee|nsf\s+fee|bank\s+fee|wire\s+(?:transfer\s+)?fee|stop\s+payment\s+fee|card\s+purchase|electronic\s+withdrawal)\b/i.test(
      dl
    )
  ) {
    return "debit";
  }

  return statedDirection;
}

/**
 * Extracts bank reference numbers and transaction/trace/POS IDs from raw statement
 * descriptions (BBVA, PNC, Chase, Wells Fargo, BoA, etc.) for IRS audit packages.
 */
export function extractBankReferenceDetails(
  rawDescription: string
): { referenceNumber: string | null; transactionNumber: string | null } {
  const s = (rawDescription || "").replace(/\s+/g, " ").trim();
  if (!s) return { referenceNumber: null, transactionNumber: null };

  let referenceNumber: string | null = null;
  let transactionNumber: string | null = null;

  // 1. Explicit REF- / REF # / Reference: tokens (e.g. "CO REF- XXXXX3459", "CO REF- 12846322", "REF# 123456")
  const explicitRef = s.match(
    /\b(?:CO\s+)?REF(?:ERENCE)?(?:\s*#|\s*NO\.?|\s*:|\s*-)\s*([A-Z0-9][A-Z0-9-]{2,28})\b/i
  );
  if (explicitRef && explicitRef[1] && !/^(?:FOR|TO|AT|TX|THE|OF)$/i.test(explicitRef[1])) {
    referenceNumber = explicitRef[1].trim();
  }

  // 2. Trace / Auth / Confirmation / Sequence numbers
  const traceMatch = s.match(
    /\b(?:TRACE|TRN|TXN|TRANS(?:ACTION)?|AUTH|APPR|CONF(?:IRMATION)?|SEQ)(?:\s*#|\s*NO\.?|\s*ID|\s*:|\s*-)\s*([A-Z0-9][A-Z0-9-]{3,28})\b/i
  );
  if (traceMatch && traceMatch[1] && !/^REFERENCE$/i.test(traceMatch[1])) {
    transactionNumber = traceMatch[1].trim();
  }

  // 3. POS code patterns (e.g. "POS03950033 1753429", "POS64316102 1753428", "POS24388601 2173985")
  const posPair = s.match(/\b(POS\d{5,14})(?:\s+(\d{5,14}))?\b/i);
  if (posPair) {
    if (!referenceNumber) referenceNumber = posPair[1].toUpperCase();
    if (!transactionNumber && posPair[2]) transactionNumber = posPair[2];
  }

  // 4. Withdrawal ID (e.g. "Withdrawal 036086913 Volume Amount ...")
  if (!transactionNumber) {
    const wdMatch = s.match(/\bwithdrawal\s+(\d{6,18})\b/i);
    if (wdMatch) transactionNumber = wdMatch[1];
  }

  // 5. VISA / Card purchase auth/date code (e.g. "VISA 1331910101/05/21", "VISA 5165005601/10/21")
  if (!transactionNumber) {
    const visaMatch = s.match(/\bVISA\s+([A-Z0-9]{6,18})(?:\/\d{2}\/\d{2})?\b/i);
    if (visaMatch) transactionNumber = visaMatch[1];
  }

  // 6. PNC / Bank long debit card trace numbers (12-24 digits, e.g. "93855609220883200363")
  if (!transactionNumber) {
    const longDigits = s.match(/\b(\d{12,24})\b/);
    if (longDigits) transactionNumber = longDigits[1];
  }

  // 7. Trailing numeric transaction reference if we have "Transaction Reference" phrasing
  if (!referenceNumber && /\btransaction\s+reference\b/i.test(s)) {
    const numBefore = s.match(/\b(\d{6,14})\s+transaction\s+reference\b/i);
    if (numBefore) referenceNumber = numBefore[1];
  }

  // 8. Secondary fallback: check standalone 7-11 digit ID (not a phone number)
  if (!referenceNumber && !transactionNumber) {
    const standalone = s.match(/(?:^|\s)(\d{7,11})(?:\s|$)/);
    if (standalone) {
      referenceNumber = standalone[1];
    }
  }

  // 9. Avoid duplicate identical values across both columns if a single token was caught
  if (referenceNumber && transactionNumber && referenceNumber === transactionNumber) {
    transactionNumber = null;
  }

  return {
    referenceNumber: referenceNumber ? referenceNumber.slice(0, 120) : null,
    transactionNumber: transactionNumber ? transactionNumber.slice(0, 120) : null,
  };
}

export function cleanBankMerchantName(rawDescription: string): string {
  let s = (rawDescription || "").replace(/\s+/g, " ").trim();
  if (!s) return "Unknown Transaction";

  // Preserve clear check/deposit/fee titles
  if (/^branch\s+deposit/i.test(s)) return "Branch Deposit";
  if (/^mobile\s+deposit/i.test(s)) return "Mobile Deposit";
  if (/^check\s+cleared/i.test(s)) return "Check Cleared";
  if (/paper\s+statement\s+fee/i.test(s)) return "Paper Statement Fee";

  // Strip common card/ACH/PNC prefixes
  s = s
    .replace(/^\d{4}\s+(?:recurring\s+)?debit\s+card(?:\s+purchase)?\s*/i, "")
    .replace(/^(?:recurring\s+)?debit\s+card(?:\s+purchase)?\s*/i, "")
    .replace(/^credit\s+for\s+checkcard\s+[x*\d]+\s+\d{2}\/\d{2}\/\d{2}\s*/i, "")
    .replace(/^debit\s+for\s+checkcard\s+[x*\d]+\s+\d{2}\/\d{2}\/\d{2}\s*/i, "")
    .replace(/^checkcard\s+purchase\s*-\s*/i, "")
    .replace(/^debit\s+for\s+/i, "")
    .replace(/^ach\s+(?:debit|credit|withdrawal|deposit)\s*/i, "")
    .replace(/^pos\s+(?:debit|purchase)\s*/i, "")
    .replace(/\bvisa\s+\d+\s*/gi, " ")
    .replace(/\bcard\s+[x*\d]+\s*/gi, " ")
    .replace(/\bpos\s*-?\s*at\b.*$/i, "")
    .replace(/\bpos\d{6,}\b.*$/i, "")
    .replace(/\btransaction\s+reference\b.*$/i, "")
    .replace(/\bco\s+ref-\s*[x*\d]+/gi, "")
    .replace(/\b\d{3}-\d{3}-\d{4}\b/g, "")
    .replace(/\b\d{3}-\d{1,2}$/g, "")
    .replace(/\b\d{10,}\b/g, "")
    .replace(/\s+\d{2}\/\d{2}\/\d{2}\b/g, "")
    .replace(/\s+(?:TX|DE|FL|OK|CA|NY|IL|GA|AZ|NV|CO|WA|AL)\s*$/i, "")
    .replace(/\s+(?:MCALLEN|MCALLE|CAPE|MISSION|PHARR|SAN\s+JUAN|ALAMO|EDINBURG|HARLINGEN|BROWNSVILLE|AUSTIN|ROUND\s+ROCK|OLMITO|LA\s+FERIA|PROGRESO|WILMINGTON)\s*$/i, "")
    .replace(/\s+\d{3,6}$/g, "")
    .replace(/\s*#\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  // Fix common squished bank merchant strings
  if (/^verizonwrlss/i.test(s)) return "Verizon Wireless";
  if (/^sed\*?magic\s*valley/i.test(s)) return "Magic Valley Electric Co-op";
  if (/^wal-?mart\s*super/i.test(s) || /^wm\s*supercenter/i.test(s)) return "Walmart Supercenter";
  if (/^wal-?mart\b/i.test(s)) return "Walmart";
  if (/^sam'?s\s*club/i.test(s)) return "Sam's Club";
  if (/^usps\s*po/i.test(s)) return "USPS Post Office";
  if (/^cracker\s*barrel/i.test(s)) return "Cracker Barrel";
  if (/^murphy\d+/i.test(s)) return "Murphy USA";
  if (/^sunoco\s*\d+/i.test(s)) return "Sunoco";
  if (/^circle\s*k\s*#?\d+/i.test(s)) return "Circle K";
  if (/^h-?e-?b\s*#?\d+/i.test(s)) return "H-E-B";
  if (/^russos\s+new\s+york\s+pizzeri/i.test(s)) return "Russo's New York Pizzeria";
  if (/^cheddars\s+\d+/i.test(s)) return "Cheddar's Scratch Kitchen";
  if (/^barclaycard\s*us/i.test(s)) return "Barclaycard US (Card Payment)";
  if (/^discover\s*payments/i.test(s)) return "Discover (Card Payment)";
  if (/^wf\s*payment/i.test(s)) return "Wells Fargo Payment";
  if (/^tpg\*?traffpymt/i.test(s)) return "Hidalgo Traffic Payment (TPG)";
  if (/^tvcmcamotorc/i.test(s)) return "TVCMCA Motor Service";
  if (/^withdrawal\s+\d+\s+volume\s+amount/i.test(s)) return "Cash / Bank Withdrawal";

  return s.slice(0, 72) || rawDescription.slice(0, 72);
}

export interface BankTxClassification {
  merchant: string;
  direction: "debit" | "credit";
  kind: "expense" | "check" | "fee" | "deposit" | "refund" | "transfer" | "personal";
  category: ReceiptCategory;
  scheduleCLine: number;
  includedInScheduleC: boolean;
  needsReview: boolean;
  reviewReason: string | null;
}

/**
 * Classifies a raw bank statement line item into direction, transaction type, tax category,
 * IRS Schedule C line (including Line 34 Dental Lab Fees), and review flags.
 */
export function classifyBankTransaction(params: {
  rawDescription: string;
  direction: "debit" | "credit";
  checkNumber?: string | null;
  customRules?: VendorCategoryRuleMap;
}): BankTxClassification {
  const desc = (params.rawDescription || "").replace(/\s+/g, " ").trim();
  const dl = desc.toLowerCase();
  const effectiveDirection = inferBankTxDirection(desc, params.direction, params.checkNumber);
  const merchant = cleanBankMerchantName(desc);

  // Credits: Deposits vs Refunds/Returns
  if (effectiveDirection === "credit") {
    const isRefund =
      /credit\s+for\s+checkcard|refund|reversal|rebate|return\s+credit|chargeback|merchandise\s+return/i.test(
        dl
      );
    if (isRefund) {
      return {
        merchant,
        direction: "credit",
        kind: "refund",
        category: "Other",
        scheduleCLine: 20,
        includedInScheduleC: true,
        needsReview: true,
        reviewReason: "Refund/credit posted — applied to Schedule C Line 2 (Returns & allowances)",
      };
    }
    return {
      merchant,
      direction: "credit",
      kind: "deposit",
      category: "Other",
      scheduleCLine: 20,
      includedInScheduleC: true,
      needsReview: false,
      reviewReason: null,
    };
  }

  // Checks cleared (never inherit generic merchant vendor rules; use Check Amount Rules instead)
  if (params.checkNumber || /^check\s+cleared/i.test(dl)) {
    return {
      merchant: params.checkNumber ? `Check #${params.checkNumber}` : "Check Cleared (Unnumbered)",
      direction: "debit",
      kind: "check",
      category: "Other",
      scheduleCLine: 24,
      includedInScheduleC: true,
      needsReview: true,
      reviewReason: params.checkNumber
        ? `Check #${params.checkNumber} cleared — verify payee or set a Check Amount Rule`
        : "Unnumbered check cleared — verify payee or set a Check Amount Rule",
    };
  }

  // Bank fees & statement charges
  if (
    /paper\s+statement\s+fee|monthly\s+(?:maintenance|service)\s+fee|service\s+charge|overdraft|nsf\s+fee|wire\s+(?:transfer\s+)?fee|atm\s+fee|stop\s+payment\s+fee|bank\s+fee/i.test(
      dl
    )
  ) {
    return {
      merchant,
      direction: "debit",
      kind: "fee",
      category: "Other",
      scheduleCLine: 8, // Bank Charges
      includedInScheduleC: true,
      needsReview: false,
      reviewReason: null,
    };
  }

  // Credit card bill payments / loan payments / owner transfers (avoid double-counting!)
  if (
    /barclaycard|discover\s+payments?|chase\s+credit|amex\s+epayment|capital\s+one\s+(?:online|crcardpmt|payment)|citi\s+(?:autopay|card)|wf\s+payment|wells\s+fargo\s+(?:card|auto|payment)|transfer\s+to\s+(?:savings|checking)|owner\s+draw|zelle|venmo/i.test(
      dl
    )
  ) {
    return {
      merchant,
      direction: "debit",
      kind: "transfer",
      category: "Other",
      scheduleCLine: 20,
      includedInScheduleC: false,
      needsReview: true,
      reviewReason:
        "Credit card, loan, or transfer payment — excluded by default to prevent double-counting. Review & include only deductible business expenses.",
    };
  }

  // Likely personal / non-deductible items (gym, fitness, traffic tickets, taxidermy)
  if (
    /tru\s*fit|planet\s*fitness|gold'?s\s*gym|la\s*fitness|athletic\s*club|anytime\s*fitness|gym\b|taxidermy/i.test(
      dl
    )
  ) {
    return {
      merchant,
      direction: "debit",
      kind: "personal",
      category: "Other",
      scheduleCLine: 20,
      includedInScheduleC: false,
      needsReview: true,
      reviewReason: "Possible personal expense — excluded by default (click Included to deduct)",
    };
  }

  if (/traffpymt|traffic\s*(?:ticket|fine|court)|court\s*fine|municipal\s*court/i.test(dl)) {
    return {
      merchant,
      direction: "debit",
      kind: "personal",
      category: "Other",
      scheduleCLine: 25,
      includedInScheduleC: false,
      needsReview: true,
      reviewReason: "Traffic or court fine — usually non-deductible (verify before including)",
    };
  }

  // Respect user-learned rules first!
  const learnedRule = findLearnedVendorRule(merchant, params.customRules);
  if (learnedRule) {
    const line = isValidScheduleCLine(learnedRule.scheduleCLine)
      ? learnedRule.scheduleCLine
      : inferScheduleCLine(merchant, learnedRule.category, desc);
    return {
      merchant,
      direction: "debit",
      kind: "expense",
      category: learnedRule.category,
      scheduleCLine: line,
      includedInScheduleC: true,
      needsReview: false,
      reviewReason: null,
    };
  }

  // Auto-classify regular business expenses using merchant rules & keywords
  const category = classifyReceiptCategory(merchant, desc, params.customRules);
  const scheduleCLine = inferScheduleCLine(merchant, category, desc);

  const isVague =
    (category === "Other" && scheduleCLine === 24) ||
    /\bwithdrawal\b/i.test(dl);

  return {
    merchant,
    direction: "debit",
    kind: "expense",
    category,
    scheduleCLine,
    includedInScheduleC: true,
    needsReview: isVague,
    reviewReason: isVague
      ? "Vendor or withdrawal unclear — confirm category & Schedule C deduction line"
      : null,
  };
}
