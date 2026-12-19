import "dotenv/config";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  type GenerateContentParameters,
} from "@google/genai";
import { createServer as createViteServer } from "vite";
import {
  tryParsePhotoLocally,
  type LocalParsedReceipt,
} from "./src/server/localReceiptParser.ts";
import {
  resolveReceiptCategory,
  resolveScheduleCLine,
  SCHEDULE_C_SECTIONS,
  type VendorCategoryRuleMap,
} from "./src/utils/categorizer.ts";
import {
  clearAllStoredState,
  isValidEntityId,
  mergeAndSaveState,
  readStoredPhotoFile,
  readStoredState,
  saveStoredPhotoFile,
  type MergeStateInput,
} from "./src/server/persistentStore.ts";
import { parseBankStatementPdfLocally } from "./src/server/bankStatementParser.ts";
import {
  classifyBankTransaction,
  extractBankReferenceDetails,
  inferBankTxDirection,
} from "./src/utils/categorizer.ts";
import crypto from "crypto";

function stripHttpOptions(val: any): any {
  if (!val || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(stripHttpOptions);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(val)) {
    if (
      k === "httpOptions" ||
      k === "http_options" ||
      k === "__proto__" ||
      k === "constructor" ||
      k === "prototype" ||
      k === "cachedContent" ||
      k === "cached_content" ||
      k === "fileSearch" ||
      k === "file_search" ||
      k === "corpora" ||
      k === "semanticRetriever" ||
      k === "semantic_retriever"
    ) continue;
    if ((k === "fileData" || k === "file_data") && v && typeof v === "object") {
      const rawU = (v as any).fileUri ?? (v as any).file_uri;
      const u = typeof rawU === "string" ? rawU.trim() : "";
      if (!/^https:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(u)) continue;
    }
    out[k] = stripHttpOptions(v);
  }
  return out;
}


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Free-tier Gemini models (used for AI parsing or fallback when local non-AI parsing cannot read a receipt)
export const MODEL_ID = "gemini-3.5-flash-lite";
const FALLBACK_MODELS = ["gemini-4-hydrogen"];
let activeModelId: string = MODEL_ID;
// model -> expiry timestamp (ms). Entries expire so one bad response cannot
// disable a model for every user until restart.
const UNAVAILABLE_MODEL_TTL_MS = 60_000;
const unavailableModels = new Map<string, number>();
function isModelUnavailable(model: string): boolean {
  const expiry = unavailableModels.get(model);
  if (expiry === undefined) return false;
  if (Date.now() >= expiry) {
    unavailableModels.delete(model);
    return false;
  }
  return true;
}
const LOG_FILE = "/tmp/shoebox.log";

function logEvent(message: string, meta?: Record<string, unknown>) {
  const line = `[${new Date().toISOString()}] ${message}${
    meta ? " " + JSON.stringify(meta) : ""
  }\n`;
  process.stdout.write(line);
  // Do not persist cross-user receipt metadata to a shared disk log file.
}

function parseJsonSafely<T>(rawText: string | undefined, fallback: T): T {
  if (!rawText) return fallback;
  let cleaned = rawText.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        return fallback;
      }
    }
    return fallback;
  }
}

const PLACEHOLDER_API_KEYS = new Set([
  "",
  "MY_GEMINI_API_KEY",
  "PLACEHOLDER_API_KEY",
  "YOUR_GEMINI_API_KEY",
  "YOUR_API_KEY",
  "TODO",
  "undefined",
  "null",
]);

function isValidApiKey(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return trimmed.length > 0 && !PLACEHOLDER_API_KEYS.has(trimmed);
}

function readDevEnvJson(): Record<string, unknown> {
  const candidates = [
    path.join(process.cwd(), ".dev.env.json"),
    "/tmp/.dev.env.json",
  ];
  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return parsed as Record<string, unknown>;
        }
      }
    } catch {
      // ignore unreadable or malformed .dev.env.json
    }
  }
  return {};
}

function resolveApiKey(): string | undefined {
  for (const candidate of [process.env.GEMINI_API_KEY, process.env.API_KEY]) {
    if (isValidApiKey(candidate)) {
      return candidate.trim();
    }
  }

  const devEnv = readDevEnvJson();
  for (const candidate of [devEnv.GEMINI_API_KEY, devEnv.API_KEY]) {
    if (isValidApiKey(candidate)) {
      return candidate.trim();
    }
  }

  return undefined;
}

let cachedClient: GoogleGenAI | null = null;
let cachedClientKey: string | undefined = undefined;

function getGenAIClient(): GoogleGenAI {
  const apiKey = resolveApiKey();
  if (!apiKey) {
    throw new Error(
      "GEMINI_API_KEY environment variable is missing or set to a placeholder value."
    );
  }
  if (cachedClient && cachedClientKey === apiKey) {
    return cachedClient;
  }
  cachedClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
  cachedClientKey = apiKey;
  return cachedClient;
}

const ALLOWED_FREE_MODELS = new Set([
  "gemini-3.5-flash-lite",
  "gemini-4-hydrogen",
]);

function extractUsageMetadata(
  response: Awaited<ReturnType<GoogleGenAI["models"]["generateContent"]>>
) {
  const meta = response.usageMetadata;
  const promptTokens = meta?.promptTokenCount ?? 0;
  const outputTokens = meta?.candidatesTokenCount ?? 0;
  const totalTokens = meta?.totalTokenCount ?? promptTokens + outputTokens;
  return {
    promptTokens,
    outputTokens,
    totalTokens,
    requestsMade: 1,
  };
}

function classifyGeminiError(err: unknown): {
  httpStatus: number;
  isBillingDepleted: boolean;
  message: string;
} {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const status =
    typeof err === "object" && err !== null && "status" in err
      ? Number((err as { status?: unknown }).status)
      : NaN;

  const isBillingDepleted =
    status === 402 ||
    rawMessage.includes('"code":402') ||
    rawMessage.toLowerCase().includes("prepayment credits") ||
    rawMessage.toLowerCase().includes("billing#prepay");

  if (isBillingDepleted) {
    return {
      httpStatus: 402,
      isBillingDepleted: true,
      message:
        "Your Google AI Studio prepayment credits are depleted (HTTP 402). Manage your project/key in Settings > Secrets, or switch to 100% Local-Only Mode (0 AI calls).",
    };
  }

  if (status === 429 || rawMessage.includes("RESOURCE_EXHAUSTED")) {
    return {
      httpStatus: 429,
      isBillingDepleted: false,
      message:
        "Gemini Free Tier rate limit reached. Wait a minute and retry, or switch to 100% Local-Only Mode (0 AI calls).",
    };
  }

  if (
    status === 401 ||
    status === 403 ||
    rawMessage.includes("PERMISSION_DENIED") ||
    rawMessage.includes("API_KEY_INVALID") ||
    rawMessage.includes("GEMINI_API_KEY")
  ) {
    return {
      httpStatus: 401,
      isBillingDepleted: false,
      message:
        "GEMINI_API_KEY is missing or invalid in Settings > Secrets (or .env when self-hosting). Update it or use 100% Local-Only Mode (0 AI calls).",
    };
  }

  return {
    httpStatus: 500,
    isBillingDepleted: false,
    message: rawMessage || "Gemini request failed",
  };
}

async function generateWithModelFallback(
  params: Omit<GenerateContentParameters, "model">,
  preferredModel?: string
): Promise<{
  response: Awaited<ReturnType<GoogleGenAI["models"]["generateContent"]>>;
  modelUsed: string;
}> {
  const ai = getGenAIClient();
  const primaryModel =
    preferredModel && ALLOWED_FREE_MODELS.has(preferredModel)
      ? preferredModel
      : MODEL_ID;
  const allOrdered = [
    primaryModel,
    ...([MODEL_ID, ...FALLBACK_MODELS].filter((m) => m !== primaryModel)),
  ];
  const candidates = allOrdered.filter((m) => !isModelUnavailable(m));
  const pool = candidates.length > 0 ? candidates : allOrdered;

  let lastErr: unknown = null;
  for (const candidateModel of pool) {
    try {
      const modelThinkingLevel =
        candidateModel === "gemini-3.5-flash-lite"
          ? ThinkingLevel.MINIMAL
          : ThinkingLevel.LOW;
      const mergedConfig = {
        ...(params.config || {}),
        thinkingConfig: { thinkingLevel: modelThinkingLevel },
      };
      const response = await ai.models.generateContent({
        ...params,
        config: mergedConfig,
        model: candidateModel,
      });
      activeModelId = candidateModel;
      return { response, modelUsed: candidateModel };
    } catch (err: unknown) {
      lastErr = err;
      const info = classifyGeminiError(err);
      const msg = err instanceof Error ? err.message : String(err);
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? Number((err as { status?: unknown }).status)
          : NaN;

      // Fail fast on 402 billing/credit depletion — switching models won't bypass project billing limits
      if (info.isBillingDepleted) {
        logEvent("Gemini prepayment credits depleted (402)", {
          model: candidateModel,
        });
        throw err;
      }

      // Only retry next free-tier model on 404/NOT_FOUND or transient 429 rate-limit
      if (status === 404 || msg.includes("NOT_FOUND") || status === 429) {
        if (status === 404 || msg.includes("NOT_FOUND")) {
          unavailableModels.set(
            candidateModel,
            Date.now() + UNAVAILABLE_MODEL_TTL_MS
          );
        }
        const nextFallback = FALLBACK_MODELS.find(
          (m) => m !== candidateModel && !isModelUnavailable(m)
        );
        if (nextFallback) {
          activeModelId = nextFallback;
        }
        logEvent(
          `Model ${candidateModel} unavailable/rate-limited, trying next free-tier model`,
          { status }
        );
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

const READ_SYSTEM_INSTRUCTION = `You are a careful, meticulous bookkeeper examining photos of physical receipts and business invoices. Your job is to find every receipt in every photo, box each one accurately, and extract its printed and handwritten values.

What to look for and catch that a basic scanner misses:
- Several receipts per photo: Box each physical receipt separately using box_2d = [ymin, xmin, ymax, xmax] normalised 0–1000 relative to the photo, even when receipts overlap or are tilted.
- Which number is the total: Find the true total charged, NOT the subtotal, NOT "cash tendered", and NOT "change". When there is no handwritten tip, set both printed_total and final_total to the same true total charged.
- Handwritten tips on card slips that change the printed total: Return printed_total, handwritten_tip, and final_total separately. If there is a handwritten tip that changes the total, add a flag with type "tip_changes_total". If there is no handwritten tip on the receipt, simply return null for handwritten_tip with NO flag.
- Currency: Every receipt is in US Dollars (USD). ALWAYS set currency to "USD" with confidence 1.0, and NEVER emit a "foreign_currency" flag.
- Tax lines (VAT, GST, consumption tax): Read the tax amount and tax_label (e.g. "VAT 20%", "GST 15%"). If a tax line is visibly printed on the receipt but blurred/unreadable, return null for tax, lower tax confidence, and add a flag with type "unreadable_field" and note "tax unreadable". If the receipt simply has no tax line, return null for tax and tax_label with NO flag.
- B2B Tax & Invoice compliance fields:
  - tax_id_or_vat: Extract the merchant's VAT, GST, EIN, or ABN tax registration ID if printed on the receipt (e.g. "GB 123 4567 89", "GST 12-345-678"), or null if not printed.
  - is_tax_invoice: Set to true if the receipt shows an itemized tax/VAT line, a merchant tax registration number, or a formal "TAX INVOICE" header; set to false if it is only a summary card terminal slip or receipt without tax details.
- Faded, creased, stained, or cut-off text: Only add an "unreadable_field" or "low_confidence" flag when a core printed field (merchant, date, total, or a visibly present tax/tip line) is damaged, blurry, or cut off. Do NOT add flags for optional fields (like handwritten_tip, time, item_count, card_last4, or tax_id_or_vat) that are simply not printed on the receipt.
- Sideways or upside-down photos: Determine if the photo itself is rotated sideways or upside-down. Set "rotation_needed_deg" to 0 (already upright), 90 (rotate 90 degrees clockwise to read upright), 180 (upside down), or 270 (rotate 270 degrees clockwise / 90 counter-clockwise to read upright). Always keep box_2d normalized relative to the input image as sent.
- Time and item count: Read "time" (as HH:MM:SS or HH:MM as printed, or null if not printed) and "item_count" (explicit printed item count or count of printed line items on the receipt, or null if not printed or unreadable). Never guess either field.

Strict rules:
1. Return one entry per physical receipt, even if the same receipt appears in two photos (a separate duplicate pass handles that).
2. Every total, tax, and tip must be read directly from the receipt. Never compute or estimate a missing monetary value; return null and a flag.
3. Categories must come strictly from this fixed list: "Meals", "Fuel & Auto", "Travel", "Lodging", "Supplies & Tools", "Office & Utilities", "Other".
   Use these exact categorization rules (do NOT default recognizable merchants to "Other"):
   - "Meals": Restaurants, cafes, coffee shops, fast food, sushi/tacos/BBQ, catering, DoorDash/Uber Eats, grocery stores (H-E-B, Kroger, etc.).
   - "Fuel & Auto": ALL gas stations & convenience store fuel stops (Citgo, Shell, Valero, Exxon, Chevron, Stripes, El Rial, Buc-ee's, Circle K, Murphy USA, 7-Eleven, Love's, Pilot), auto parts (AutoZone, O'Reilly, NAPA), tires (Discount Tire, Firestone), oil change, mechanic, car wash.
   - "Travel": Flights/airlines, hotels/Airbnb ONLY if bundled otherwise use Lodging, Uber/Lyft/taxi, car rentals (Enterprise, Hertz), airport parking, highway tolls (TxTag, NTTA, EZ TAG), U-Haul/Penske.
   - "Lodging": Hotels, motels, resorts, suites, inns, Airbnb, VRBO.
   - "Supplies & Tools": Hardware & building supply stores (Home Depot, Lowe's, McCoy's, Matt's Building Materials, 84 Lumber, Harbor Freight, Ace Hardware, Ferguson, Sherwin-Williams, Floor & Decor), wholesale clubs (Sam's Club, Costco, Walmart, Uline), contractor tools, materials, equipment rentals.
   - "Office & Utilities": Office supply stores (Office Depot, Staples), electronics/computers (Apple, Dell, Best Buy), wireless/phone/internet/utilities (AT&T, Verizon, T-Mobile, Spectrum, TXU, Reliant, CPS Energy), software/SaaS, shipping/postage (UPS, FedEx, USPS), printing, self-storage.
   - "Other": Only insurance, legal/accounting fees, government licenses/permits, bank fees, or truly unidentifiable receipts.
4. Also assign "schedule_c_line" as an integer (6 through 33) matching the exact IRS Schedule C Part II expense section:
   6=Advertising, 7=Accounting, 8=Bank Charges, 9=Cleaning, 10=Contract Labor, 11=Depreciation, 12=Insurance, 13=Business Loan Interest, 14=Legal & Professional Fees, 15=Parking Fees & Tolls, 16=Books & Subscriptions, 17=Tools / Equipment (Home Depot, Lowe's, Harbor Freight, hardware/tools), 18=Internet / Cable, 19=Computer Services & Supplies (Apple, Dell, Best Buy), 20=Office Expenses (Office Depot, Staples), 21=Office Rent/Lease (storage units, office rent), 22=Rental of Equipment/Machinery (Sunbelt, United Rentals, U-Haul), 23=Repairs & Maintenance (AutoZone, O'Reilly, Discount Tire, oil change, repairs), 24=Supplies (Sam's Club, Costco, Walmart, general supplies), 25=Taxes & Licenses, 26=Travel (gas stations/fuel, flights, hotels, Lodging, Uber/Lyft), 27=Meals & Entertainment (restaurants, coffee, groceries), 28=Utilities (Electric, Gas, Water), 29=Wages (Employees), 30=Telephone / Fax / Lan Line (Verizon, AT&T, T-Mobile), 31=Shipping & Postage (UPS, FedEx, USPS), 32=Printing & Reproduction, 33=Training and Education.
5. Never give advice on what is tax-deductible, allowable, or claimable.
6. Date should be formatted as YYYY-MM-DD when possible, or as printed if partial, or null if unreadable.`;

const READ_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    receipts: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          photo_index: {
            type: Type.NUMBER,
            description: "The 1-based global photo index passed in the prompt.",
          },
          box_2d: {
            type: Type.ARRAY,
            items: { type: Type.NUMBER },
            description: "Bounding box [ymin, xmin, ymax, xmax] normalised 0 to 1000.",
          },
          merchant: {
            type: Type.STRING,
            nullable: true,
            description: "Merchant or shop name as printed on the receipt, or null if unreadable.",
          },
          date: {
            type: Type.STRING,
            nullable: true,
            description: "Receipt date in YYYY-MM-DD format if possible, or null if unreadable.",
          },
          time: {
            type: Type.STRING,
            nullable: true,
            description: "Time printed on receipt (e.g. '09:34:12' or '09:34'), or null if not present.",
          },
          item_count: {
            type: Type.NUMBER,
            nullable: true,
            description: "Number of items read from the receipt, or null if not present.",
          },
          printed_total: {
            type: Type.NUMBER,
            nullable: true,
            description: "Printed total before handwritten tip, or null if unreadable.",
          },
          handwritten_tip: {
            type: Type.NUMBER,
            nullable: true,
            description: "Handwritten tip or gratuity amount if present, otherwise null.",
          },
          final_total: {
            type: Type.NUMBER,
            nullable: true,
            description: "Final total written or printed on the receipt, or null if unreadable.",
          },
          currency: {
            type: Type.STRING,
            nullable: true,
            description: "Always return 'USD' (all receipts are in US Dollars).",
          },
          tax: {
            type: Type.NUMBER,
            nullable: true,
            description: "Tax amount printed on the receipt, or null if not shown or unreadable.",
          },
          tax_label: {
            type: Type.STRING,
            nullable: true,
            description: "Tax label printed on the receipt (e.g. 'VAT 20%', 'GST'), or null.",
          },
          tax_id_or_vat: {
            type: Type.STRING,
            nullable: true,
            description: "Merchant VAT, GST, EIN, or ABN tax registration ID if printed on the receipt, or null.",
          },
          is_tax_invoice: {
            type: Type.BOOLEAN,
            nullable: true,
            description: "True if the receipt shows an itemized tax/VAT line, tax registration number, or formal TAX INVOICE header; false if only a card slip or receipt without tax details.",
          },
          category: {
            type: Type.STRING,
            enum: [
              "Meals",
              "Fuel & Auto",
              "Travel",
              "Lodging",
              "Supplies & Tools",
              "Office & Utilities",
              "Other",
            ],
            description:
              "Strict business expense category: Meals, Fuel & Auto, Travel, Lodging, Supplies & Tools, Office & Utilities, or Other.",
          },
          schedule_c_line: {
            type: Type.NUMBER,
            description:
              "IRS Schedule C Part II expense section line number from 6 to 33 (e.g. 17=Tools/Equipment, 24=Supplies, 26=Travel/Fuel, 27=Meals & Entertainment, 28=Utilities, 30=Telephone).",
          },
          card_last4: {
            type: Type.STRING,
            nullable: true,
            description: "Last 4 digits of payment card if shown (e.g. '0000'), or null.",
          },
          confidence: {
            type: Type.OBJECT,
            properties: {
              merchant: { type: Type.NUMBER },
              date: { type: Type.NUMBER },
              printed_total: { type: Type.NUMBER },
              handwritten_tip: { type: Type.NUMBER },
              currency: { type: Type.NUMBER },
              tax: { type: Type.NUMBER },
            },
            required: ["merchant", "date", "printed_total", "handwritten_tip", "currency", "tax"],
          },
          flags: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                type: {
                  type: Type.STRING,
                  description: "One of: tip_changes_total, unreadable_field, foreign_currency, possible_duplicate, low_confidence, not_a_receipt",
                },
                note: {
                  type: Type.STRING,
                  description: "Short human-readable explanation of the flag.",
                },
              },
              required: ["type", "note"],
            },
          },
          rotation_needed_deg: {
            type: Type.NUMBER,
            description:
              "Clockwise rotation in degrees (0, 90, 180, or 270) needed to orient the input photo upright so receipt text reads horizontally right-side up.",
          },
        },
        required: [
          "photo_index",
          "box_2d",
          "merchant",
          "date",
          "time",
          "item_count",
          "printed_total",
          "handwritten_tip",
          "final_total",
          "currency",
          "tax",
          "tax_label",
          "tax_id_or_vat",
          "is_tax_invoice",
          "category",
          "schedule_c_line",
          "card_last4",
          "confidence",
          "flags",
          "rotation_needed_deg",
        ],
      },
    },
  },
  required: ["receipts"],
};

const DUPLICATES_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    duplicates: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          row: {
            type: Type.NUMBER,
            description: "The later 1-based row number that is a likely duplicate.",
          },
          duplicate_of: {
            type: Type.NUMBER,
            description: "The earlier 1-based row number that this row duplicates.",
          },
          reason: {
            type: Type.STRING,
            description: "Clear explanation, e.g. 'Same merchant, date, total and card; photographed twice' or 'Cross-source duplicate between Google Drive and Gmail'.",
          },
        },
        required: ["row", "duplicate_of", "reason"],
      },
    },
  },
  required: ["duplicates"],
};

async function startServer() {
  const app = express();
  app.set("trust proxy", 2);
  const PORT = Number(process.env.PORT) || 3000;

  // Support batches up to 20MB inline payload
  app.use(express.json({ limit: "25mb" }));
  app.use((req, _res, next) => {
    if (req.body && typeof req.body === "object") {
      req.body = stripHttpOptions(req.body);
    }
    next();
  });

  app.get("/api/workspace-config", (_req, res) => {
    const devEnv = readDevEnvJson();
    let firebaseConfig: Record<string, unknown> | null = null;
    const configCandidates = [
      path.join(process.cwd(), "firebase-applet-config.json"),
      path.join(__dirname, "firebase-applet-config.json"),
    ];
    for (const candidatePath of configCandidates) {
      try {
        if (fs.existsSync(candidatePath)) {
          const parsed = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
          if (parsed && typeof parsed === "object") {
            const apiKey =
              typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
            const authDomain =
              typeof parsed.authDomain === "string"
                ? parsed.authDomain.trim()
                : "";
            const projectId =
              typeof parsed.projectId === "string"
                ? parsed.projectId.trim()
                : "";
            const isValidFb =
              apiKey.length > 0 &&
              !PLACEHOLDER_API_KEYS.has(apiKey) &&
              !apiKey.includes("remixed-") &&
              authDomain.length > 0 &&
              !authDomain.includes("remixed-") &&
              !projectId.includes("remixed-");
            if (isValidFb) {
              firebaseConfig = parsed as Record<string, unknown>;
              break;
            }
          }
        }
      } catch {
        // ignore unreadable firebase-applet-config.json
      }
    }

    const rawFbClientId =
      (typeof firebaseConfig?.oAuthClientId === "string"
        ? firebaseConfig.oAuthClientId.trim()
        : null) ||
      (typeof firebaseConfig?.oauthClientId === "string"
        ? firebaseConfig.oauthClientId.trim()
        : null);
    const fbClientId =
      rawFbClientId &&
      !PLACEHOLDER_API_KEYS.has(rawFbClientId) &&
      !rawFbClientId.includes("remixed-")
        ? rawFbClientId
        : null;

    const rawId =
      process.env.GOOGLE_CLIENT_ID ||
      process.env.VITE_GOOGLE_CLIENT_ID ||
      (typeof devEnv.GOOGLE_CLIENT_ID === "string"
        ? devEnv.GOOGLE_CLIENT_ID
        : null) ||
      (typeof devEnv.VITE_GOOGLE_CLIENT_ID === "string"
        ? devEnv.VITE_GOOGLE_CLIENT_ID
        : null) ||
      fbClientId;

    const cleanId =
      rawId &&
      !PLACEHOLDER_API_KEYS.has(rawId.trim()) &&
      !rawId.trim().includes("remixed-")
        ? rawId.trim()
        : null;

    res.json({
      firebaseConfig,
      googleClientId: cleanId,
    });
  });

  app.get("/api/store/state", (req, res) => {
    try {
      const state = readStoredState();
      const sinceVersionRaw = req.query.sinceVersion;
      const sinceVersion =
        typeof sinceVersionRaw === "string" && sinceVersionRaw !== ""
          ? Number(sinceVersionRaw)
          : NaN;
      if (Number.isFinite(sinceVersion) && sinceVersion === state.version) {
        res.json({
          unchanged: true,
          version: state.version,
          updatedAt: state.updatedAt,
        });
        return;
      }
      res.json(state);
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Failed to read store state";
      res.status(500).json({ error: message });
    }
  });

  app.put("/api/store/state", async (req, res) => {
    try {
      const body = (req.body || {}) as MergeStateInput;
      const updated = await mergeAndSaveState(body);
      res.json(updated);
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Failed to save store state";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/store/photos", async (req, res) => {
    try {
      const { id, mimeType, base64Data, width, height, byteSize } = (req.body ||
        {}) as {
        id?: string;
        mimeType?: string;
        base64Data?: string;
        width?: number;
        height?: number;
        byteSize?: number;
      };
      if (!isValidEntityId(id) || typeof base64Data !== "string" || !base64Data.trim()) {
        res.status(400).json({ error: "Valid photo id and base64Data required" });
        return;
      }
      const saved = await saveStoredPhotoFile({
        id,
        mimeType: typeof mimeType === "string" ? mimeType : "image/jpeg",
        base64Data,
        width: typeof width === "number" ? width : undefined,
        height: typeof height === "number" ? height : undefined,
        byteSize: typeof byteSize === "number" ? byteSize : undefined,
      });
      if (!saved) {
        res.status(400).json({ error: "Failed to persist photo payload" });
        return;
      }
      res.json({ ok: true, id });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Failed to save photo";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/store/photo-file/:id", (req, res) => {
    const rawId = req.params.id;
    let decodedId = rawId;
    try {
      decodedId = decodeURIComponent(rawId);
    } catch {
      decodedId = rawId;
    }
    if (!isValidEntityId(decodedId)) {
      res.status(400).json({ error: "Invalid photo id" });
      return;
    }
    const stored = readStoredPhotoFile(decodedId);
    if (!stored) {
      res.status(404).json({ error: "Photo not found" });
      return;
    }
    res.setHeader("Content-Type", stored.mimeType);
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.send(stored.buffer);
  });

  app.post("/api/store/clear", async (_req, res) => {
    try {
      const cleared = await clearAllStoredState();
      res.json(cleared);
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Failed to clear stored state";
      res.status(500).json({ error: message });
    }
  });

  app.get("/api/logs", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.post("/api/test-gemini", async (req, res) => {
    const startTime = Date.now();
    try {
      const { preferredModel } = (req.body || {}) as {
        preferredModel?: string;
      };
      const { response, modelUsed } = await generateWithModelFallback(
        {
          contents: "Reply with the single word: OK",
        },
        preferredModel
      );
      const latencyMs = Date.now() - startTime;
      const usage = extractUsageMetadata(response);
      logEvent("DONE /api/test-gemini", { model: modelUsed, latencyMs, usage });
      res.json({
        ok: true,
        modelUsed,
        latencyMs,
        reply: (response.text || "").trim(),
        usage,
      });
    } catch (error: unknown) {
      const info = classifyGeminiError(error);
      logEvent("RESULT /api/test-gemini", {
        httpStatus: info.httpStatus,
        billingDepleted: info.isBillingDepleted,
      });
      res.status(info.httpStatus).json({
        ok: false,
        status: info.httpStatus,
        error: info.message,
      });
    }
  });

  app.post("/api/read-receipts", async (req, res) => {
    const startTime = Date.now();
    try {
      const {
        photos,
        allowAiFallback = false,
        forceAi = false,
        preferredModel,
        vendorRules = {},
      } = req.body as {
        photos: Array<{
          globalIndex: number;
          totalPhotos: number;
          mimeType: string;
          base64Data: string;
          ocrBase64Data?: string;
          ocrRotated90Base64Data?: string;
          likelySideways?: boolean;
          fileName?: string;
        }>;
        allowAiFallback?: boolean;
        forceAi?: boolean;
        preferredModel?: string;
        vendorRules?: VendorCategoryRuleMap;
      };

      if (!photos || !Array.isArray(photos) || photos.length === 0) {
        res.status(400).json({ error: "No photos provided in batch." });
        return;
      }

      const indices = photos.map((p) => p.globalIndex);
      const totalKB = Math.round(
        photos.reduce((acc, p) => acc + (p.base64Data?.length || 0) * 0.75, 0) /
          1024
      );
      logEvent(
        forceAi
          ? "START /api/read-receipts (direct AI)"
          : "START /api/read-receipts (local-first)",
        {
          allowAiFallback,
          forceAi,
          photoIndices: indices,
          totalKB,
        }
      );

      const buildFallbackDrafts = (
        items: Array<{
          photo: (typeof photos)[number];
          attempt: Awaited<ReturnType<typeof tryParsePhotoLocally>>;
        }>
      ): LocalParsedReceipt[] =>
        items.flatMap(({ photo, attempt }): LocalParsedReceipt[] => {
          if (attempt.receipts.length > 0) {
            return attempt.receipts;
          }
          return [
            {
              photo_index: photo.globalIndex,
              box_2d: [25, 25, 975, 975],
              merchant: null,
              date: null,
              time: null,
              item_count: null,
              printed_total: null,
              handwritten_tip: null,
              final_total: null,
              currency: "USD",
              tax: null,
              tax_label: null,
              tax_id_or_vat: null,
              is_tax_invoice: null,
              category: "Other",
              card_last4: null,
              confidence: {
                merchant: 0.2,
                date: 0.2,
                printed_total: 0.2,
                handwritten_tip: 0.9,
                currency: 0.9,
                tax: 0.9,
              },
              flags: [
                {
                  type: "unreadable_field",
                  note:
                    attempt.reason ||
                    "Could not read locally — click to verify or edit fields manually",
                },
              ],
              parse_method:
                photo.mimeType === "application/pdf"
                  ? "local_pdf"
                  : "local_ocr",
            },
          ];
        });

      const solvedLocally: unknown[] = [];
      let needsAi: Array<{
        photo: (typeof photos)[number];
        attempt: Awaited<ReturnType<typeof tryParsePhotoLocally>> | null;
      }> = [];

      if (forceAi) {
        // Direct AI re-parse skips slow local OCR first and sends straight to Gemini
        needsAi = photos.map((photo) => ({ photo, attempt: null }));
      } else {
        // Stage 1: Parse every receipt locally first (multi-page PDF, scanned PDF JPEGs, 2-pass adaptive OCR) — 0 AI tokens!
        const localResults = await Promise.all(
          photos.map(async (photo) => ({
            photo,
            attempt: await tryParsePhotoLocally(photo, vendorRules),
          }))
        );

        for (const item of localResults) {
          if (item.attempt.confident && item.attempt.receipts.length > 0) {
            solvedLocally.push(...item.attempt.receipts);
          } else {
            needsAi.push(item);
          }
        }

        logEvent("LOCAL PARSE SUMMARY", {
          totalFiles: photos.length,
          solvedLocallyReceipts: solvedLocally.length,
          needsAiFallbackFiles: needsAi.length,
          reasons: needsAi.map((x) => ({
            idx: x.photo.globalIndex,
            reason: x.attempt?.reason,
          })),
        });

        // If all receipts were parsed locally, return immediately with ZERO Gemini calls!
        if (needsAi.length === 0) {
          res.json({
            receipts: solvedLocally,
            stats: {
              localCount: solvedLocally.length,
              aiCount: 0,
              modelUsed: null,
            },
            usage: {
              promptTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              requestsMade: 0,
            },
          });
          return;
        }

        // If user chose Local-Only mode (no AI), return best-effort local drafts immediately
        if (!allowAiFallback) {
          const localDrafts = buildFallbackDrafts(
            needsAi as Array<{
              photo: (typeof photos)[number];
              attempt: Awaited<ReturnType<typeof tryParsePhotoLocally>>;
            }>
          );
          res.json({
            receipts: [...solvedLocally, ...localDrafts],
            stats: {
              localCount: solvedLocally.length + localDrafts.length,
              aiCount: 0,
              modelUsed: null,
            },
            usage: {
              promptTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              requestsMade: 0,
            },
          });
          return;
        }
      }

      // Stage 2: Send target photos to Gemini
      const aiPhotos = needsAi.map((x) => x.photo);
      const parts: Array<
        { text: string } | { inlineData: { mimeType: string; data: string } }
      > = [];

      const indexDescriptions = aiPhotos
        .map(
          (p, i) =>
            `Image ${i + 1} in this request is Photo ${p.globalIndex} of ${p.totalPhotos} (set photo_index = ${p.globalIndex}).`
        )
        .join("\n");

      const vendorHintLines = Object.values(vendorRules || {})
        .slice(0, 80)
        .map((entry) => {
          const sec = SCHEDULE_C_SECTIONS.find((s) => s.line === entry.scheduleCLine);
          return `- "${entry.vendorName}" => category "${entry.category}"${
            sec ? `, schedule_c_line ${sec.line} (${sec.name})` : ""
          }`;
        });
      const vendorRulePromptBlock =
        vendorHintLines.length > 0
          ? `\n\nUser-trained vendor rules (MUST apply these exact category & schedule_c_line whenever a receipt matches these vendors):\n${vendorHintLines.join(
              "\n"
            )}`
          : "";

      parts.push({
        text: `Examine the following ${aiPhotos.length} photo(s) of receipts.\n${indexDescriptions}\n\nFind every physical receipt in each photo, box it with box_2d = [ymin, xmin, ymax, xmax] (0-1000), and extract all fields (including category and schedule_c_line 6–33) strictly following the schema.${vendorRulePromptBlock}`,
      });

      for (const photo of aiPhotos) {
        parts.push({
          text: `Photo ${photo.globalIndex} of ${photo.totalPhotos} is the image below (use photo_index: ${photo.globalIndex}):`,
        });
        parts.push({
          inlineData: {
            mimeType: photo.mimeType || "image/jpeg",
            data: photo.base64Data,
          },
        });
      }

      try {
        const { response, modelUsed } = await generateWithModelFallback(
          {
            contents: { parts },
            config: {
              systemInstruction: READ_SYSTEM_INSTRUCTION,
              responseMimeType: "application/json",
              responseSchema: READ_RESPONSE_SCHEMA,
            },
          },
          preferredModel
        );

        const parsed = parseJsonSafely<{ receipts: Record<string, unknown>[] }>(
          response.text,
          { receipts: [] }
        );
        const aiReceipts = (
          Array.isArray(parsed.receipts) ? parsed.receipts : []
        ).map((r) => {
          const merchantStr = typeof r.merchant === "string" ? r.merchant : null;
          const rawCategory = typeof r.category === "string" ? r.category : null;
          const resolvedCategory = resolveReceiptCategory(
            rawCategory,
            merchantStr,
            "",
            vendorRules
          );
          const resolvedSection = resolveScheduleCLine(
            r.schedule_c_line,
            merchantStr,
            resolvedCategory,
            "",
            vendorRules
          );
          const rawRot = Number(r.rotation_needed_deg);
          const detectedRotation =
            rawRot === 90 || rawRot === 180 || rawRot === 270 ? rawRot : 0;
          const rawFlags = Array.isArray(r.flags)
            ? (r.flags as Array<{ type?: string; note?: string }>).filter(
                (f) => f && f.type !== "foreign_currency"
              )
            : [];
          const rawConfidence =
            r.confidence && typeof r.confidence === "object"
              ? (r.confidence as Record<string, number>)
              : {};
          return {
            ...r,
            currency: "USD",
            confidence: {
              ...rawConfidence,
              currency: 1,
            },
            flags: rawFlags,
            category: resolvedCategory,
            schedule_c_line: resolvedSection,
            parse_method: "ai_fallback",
            detected_rotation_deg: detectedRotation,
          };
        });

        const elapsedMs = Date.now() - startTime;
        const usage = extractUsageMetadata(response);
        logEvent("DONE /api/read-receipts", {
          model: modelUsed,
          localCount: solvedLocally.length,
          aiCount: aiReceipts.length,
          usage,
          elapsedMs,
        });

        res.json({
          receipts: [...solvedLocally, ...aiReceipts],
          stats: {
            localCount: solvedLocally.length,
            aiCount: aiReceipts.length,
            modelUsed,
          },
          usage,
        });
      } catch (aiErr: unknown) {
        const info = classifyGeminiError(aiErr);
        // Never fail the user's receipt upload if Gemini credits are depleted (402), rate-limited (429), or missing key (401):
        // automatically run local OCR/PDF extraction on any unparsed items so real values are extracted seamlessly!
        if (info.isBillingDepleted || info.httpStatus === 429 || info.httpStatus === 401) {
          const resolvedLocalItems = await Promise.all(
            needsAi.map(async (item) => ({
              photo: item.photo,
              attempt:
                item.attempt ?? (await tryParsePhotoLocally(item.photo, vendorRules)),
            }))
          );
          const localDrafts = buildFallbackDrafts(resolvedLocalItems);
          logEvent("FALLBACK TO LOCAL OCR /api/read-receipts", {
            httpStatus: info.httpStatus,
            returnedLocalReceipts: solvedLocally.length + localDrafts.length,
          });
          res.json({
            receipts: [...solvedLocally, ...localDrafts],
            stats: {
              localCount: solvedLocally.length + localDrafts.length,
              aiCount: 0,
              modelUsed: null,
              fallbackNotice: info.message,
            },
            usage: {
              promptTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              requestsMade: 0,
            },
          });
          return;
        }
        throw aiErr;
      }
    } catch (error: unknown) {
      const elapsedMs = Date.now() - startTime;
      const info = classifyGeminiError(error);
      logEvent("ERROR /api/read-receipts", {
        httpStatus: info.httpStatus,
        message: info.message,
        elapsedMs,
      });
      res.status(info.httpStatus).json({ error: info.message });
    }
  });

  app.post("/api/check-duplicates", async (req, res) => {
    const startTime = Date.now();
    try {
      const { rows } = req.body as {
        rows: Array<{
          row: number;
          photo_index: number;
          merchant: string | null;
          date: string | null;
          time: string | null;
          final_total: number | null;
          printed_total: number | null;
          currency: string | null;
          card_last4: string | null;
          source_type?: string;
          source_label?: string;
        }>;
      };

      if (!rows || !Array.isArray(rows) || rows.length < 2) {
        res.json({ duplicates: [] });
        return;
      }

      logEvent("START /api/check-duplicates", {
        model: activeModelId,
        rowCount: rows.length,
      });

      const { response, modelUsed } = await generateWithModelFallback({
        contents: `Here are the merged receipt rows extracted from a pile of receipt photos and synced Workspace sources:\n\n${JSON.stringify(
          rows,
          null,
          2
        )}\n\nIdentify any likely duplicate pairs where the same transaction appears more than once (e.g., same merchant, same total, same or adjacent date, same card last 4 digits). Pay special attention to duplicate transactions across different ingestion sources (e.g., a receipt synced from Google Drive or Gmail that matches a manual upload or another email/Drive file) and include that cross-source context in "reason". Always set "row" to the higher row number and "duplicate_of" to the lower row number.`,
        config: {
          systemInstruction:
            "You are a careful bookkeeper checking extracted receipt rows for duplicate transactions across manual uploads, Google Drive folders, and Gmail receipts. Only report pairs that are genuinely likely to be the same transaction captured twice.",
          responseMimeType: "application/json",
          responseSchema: DUPLICATES_RESPONSE_SCHEMA,
        },
      });

      const parsed = parseJsonSafely<{ duplicates: unknown[] }>(response.text, {
        duplicates: [],
      });
      logEvent("DONE /api/check-duplicates", {
        model: modelUsed,
        duplicatesFound: Array.isArray(parsed.duplicates)
          ? parsed.duplicates.length
          : 0,
        elapsedMs: Date.now() - startTime,
      });

      res.json(parsed);
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Failed to check duplicates";
      logEvent("ERROR /api/check-duplicates", {
        message,
        elapsedMs: Date.now() - startTime,
      });
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/parse-bank-statement", async (req, res) => {
    const startTime = Date.now();
    try {
      const { fileName, base64Data, vendorRules, forceAiFallback } = (req.body || {}) as {
        fileName?: string;
        base64Data?: string;
        vendorRules?: VendorCategoryRuleMap;
        forceAiFallback?: boolean;
      };

      if (typeof base64Data !== "string" || !base64Data.trim()) {
        res.status(400).json({ error: "Valid PDF base64Data is required." });
        return;
      }

      const safeFileName =
        typeof fileName === "string" && fileName.trim()
          ? fileName.trim().slice(0, 180)
          : "statement.pdf";

      const cleanBase64 = base64Data.includes(",")
        ? base64Data.split(",")[1] || base64Data
        : base64Data;
      const pdfBuffer = Buffer.from(cleanBase64, "base64");
      if (pdfBuffer.length < 32) {
        res.status(400).json({ error: "Uploaded PDF file appears empty." });
        return;
      }

      const warnings: string[] = [];
      const localResult = await parseBankStatementPdfLocally(
        pdfBuffer,
        safeFileName,
        vendorRules
      );

      let finalStatement = localResult.statement;
      let finalTransactions = localResult.transactions;
      let parseMethod: "local_pdf" | "ai_fallback" = "local_pdf";

      const shouldTryAi =
        (Boolean(forceAiFallback) || localResult.needsAiFallback) &&
        Boolean(resolveApiKey());

      if (shouldTryAi) {
        try {
          const ai = getGenAIClient();
          const schema = {
            type: "object",
            properties: {
              bankName: { type: "string" },
              accountName: { type: "string" },
              accountNumberLast4: { type: "string" },
              businessName: { type: "string" },
              statementStart: { type: "string" },
              statementEnd: { type: "string" },
              beginningBalance: { type: "number" },
              endingBalance: { type: "number" },
              summaryDepositsTotal: { type: "number" },
              summaryWithdrawalsTotal: { type: "number" },
              transactions: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    date: { type: "string" },
                    checkNumber: { type: "string" },
                    referenceNumber: { type: "string" },
                    transactionNumber: { type: "string" },
                    rawDescription: { type: "string" },
                    direction: { type: "string", enum: ["debit", "credit"] },
                    amount: { type: "number" },
                    runningBalance: { type: "number" },
                    pageNumber: { type: "number" },
                  },
                  required: ["date", "rawDescription", "direction", "amount"],
                },
              },
            },
            required: ["transactions"],
          };

          const hasText = localResult.rawText.trim().length > 120;
          const promptText =
            "Extract every single transaction line item from this business bank statement PDF (do NOT include duplicate rows from 'Summary of Checks', 'Daily Balance Summary', or 'How to Balance Your Account'). Return dates as YYYY-MM-DD and positive USD amounts. For IRS audit traceability, also extract referenceNumber (e.g. REF-, POS code, invoice/confirmation #) and transactionNumber (trace/auth/card sequence/withdrawal ID) whenever printed in the description. IMPORTANT for direction: set 'debit' for ALL money going OUT — including Debit Card Purchase, Recurring Debit Card, POS Purchase, Checkcard Purchase, Check Cleared, Withdrawal, ATM Withdrawal, ACH Debit, Bill Pay, and bank fees — even when printed without a minus sign! Set 'credit' ONLY for money coming IN (Branch Deposit, Mobile Deposit, ACH Credit/Deposit, Direct Deposit, Interest Paid, Refunds, Credit for Checkcard). Also include activity summary totals.";

          const interaction = await ai.interactions.create({
            model: "gemini-helium",
            store: false,
            input: hasText
              ? `${promptText}\n\nSTATEMENT TEXT:\n${localResult.rawText.slice(0, 120000)}`
              : [
                  { type: "text", text: promptText },
                  {
                    type: "document",
                    data: cleanBase64,
                    mime_type: "application/pdf",
                  },
                ],
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema,
            },
          });

          const parsed = parseJsonSafely<{
            bankName?: string;
            accountName?: string;
            accountNumberLast4?: string;
            businessName?: string;
            statementStart?: string;
            statementEnd?: string;
            beginningBalance?: number;
            endingBalance?: number;
            summaryDepositsTotal?: number;
            summaryWithdrawalsTotal?: number;
            transactions?: Array<{
              date?: string;
              checkNumber?: string;
              referenceNumber?: string;
              transactionNumber?: string;
              rawDescription?: string;
              direction?: "debit" | "credit";
              amount?: number;
              runningBalance?: number;
              pageNumber?: number;
            }>;
          }>(interaction.output_text, {});

          if (Array.isArray(parsed.transactions) && parsed.transactions.length > 0) {
            const stmtEnd = parsed.statementEnd || finalStatement.statementEnd;
            const stmtStart = parsed.statementStart || finalStatement.statementStart;
            const refDate = stmtEnd || stmtStart || parsed.transactions[0]?.date || "";
            const stmtYear = /^\d{4}/.test(refDate) ? refDate.slice(0, 4) : finalStatement.statementYear;
            const stmtMonth = /^\d{4}-\d{2}/.test(refDate) ? refDate.slice(0, 7) : finalStatement.statementMonth;
            const idSeed = `${parsed.bankName || finalStatement.bankName}|${parsed.accountNumberLast4 || finalStatement.accountNumberLast4}|${stmtStart || ""}|${stmtEnd || ""}|${safeFileName}`;
            const stmtId = `stmt_${crypto.createHash("sha256").update(idSeed).digest("hex").slice(0, 16)}`;

            let depTotal = 0;
            let depCount = 0;
            let wdTotal = 0;
            let wdCount = 0;
            const seenOcc = new Map<string, number>();
            const now = Date.now();

            const aiTxs = parsed.transactions
              .filter((t) => typeof t.amount === "number" && t.amount > 0 && t.rawDescription)
              .map((t) => {
                const rawDir: "debit" | "credit" = t.direction === "credit" ? "credit" : "debit";
                const checkNum = t.checkNumber && t.checkNumber.trim() ? t.checkNumber.trim() : null;
                const dir = inferBankTxDirection(t.rawDescription!, rawDir, checkNum);
                const amt = Math.round(Math.abs(t.amount!) * 100) / 100;
                const d = typeof t.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(t.date) ? t.date.slice(0, 10) : null;
                const classified = classifyBankTransaction({
                  rawDescription: t.rawDescription!,
                  direction: dir,
                  checkNumber: checkNum,
                  customRules: vendorRules,
                });
                const finalDir = classified.direction;
                if (finalDir === "credit") {
                  depTotal += amt;
                  depCount += 1;
                } else {
                  wdTotal += amt;
                  wdCount += 1;
                }
                const baseKey = `${stmtId}|${d || ""}|${checkNum || ""}|${finalDir}|${amt.toFixed(2)}|${t.rawDescription!.slice(0, 48)}`;
                const occ = (seenOcc.get(baseKey) ?? 0) + 1;
                seenOcc.set(baseKey, occ);
                const txId = `btx_${crypto.createHash("sha256").update(`${baseKey}|#${occ}`).digest("hex").slice(0, 18)}`;

                const extractedRefs = extractBankReferenceDetails(t.rawDescription!);
                const referenceNumber =
                  typeof t.referenceNumber === "string" && t.referenceNumber.trim()
                    ? t.referenceNumber.trim().slice(0, 120)
                    : extractedRefs.referenceNumber;
                const transactionNumber =
                  typeof t.transactionNumber === "string" && t.transactionNumber.trim()
                    ? t.transactionNumber.trim().slice(0, 120)
                    : extractedRefs.transactionNumber;

                return {
                  id: txId,
                  statementId: stmtId,
                  statementFileName: safeFileName,
                  pageNumber: typeof t.pageNumber === "number" && t.pageNumber >= 1 ? Math.round(t.pageNumber) : 1,
                  date: d,
                  monthKey: d ? d.slice(0, 7) : stmtMonth,
                  year: d ? d.slice(0, 4) : stmtYear,
                  checkNumber: checkNum,
                  referenceNumber,
                  transactionNumber,
                  rawDescription: t.rawDescription!.trim(),
                  merchant: classified.merchant,
                  amount: amt,
                  direction: finalDir,
                  kind: classified.kind,
                  category: classified.category,
                  scheduleCLine: classified.scheduleCLine,
                  runningBalance: typeof t.runningBalance === "number" ? Math.round(t.runningBalance * 100) / 100 : null,
                  includedInScheduleC: classified.includedInScheduleC,
                  verified: false,
                  needsReview: classified.needsReview,
                  reviewReason: classified.reviewReason,
                  matchedReceiptRowId: null,
                  note: "",
                  updatedAt: now,
                };
              });

            depTotal = Math.round(depTotal * 100) / 100;
            wdTotal = Math.round(wdTotal * 100) / 100;
            const sumDep = parsed.summaryDepositsTotal ?? finalStatement.summaryDepositsTotal;
            const sumWd = parsed.summaryWithdrawalsTotal ?? finalStatement.summaryWithdrawalsTotal;
            const depDiff = sumDep !== null && sumDep !== undefined ? Math.round((depTotal - sumDep) * 100) / 100 : 0;
            const wdDiff = sumWd !== null && sumWd !== undefined ? Math.round((wdTotal - sumWd) * 100) / 100 : 0;
            const delta = Math.round((Math.abs(depDiff) + Math.abs(wdDiff)) * 100) / 100;
            const aiReconciles =
              sumDep !== null && sumWd !== null
                ? Math.abs(depDiff) <= 0.05 && Math.abs(wdDiff) <= 0.05
                : aiTxs.length > 0;

            if (
              localResult.transactions.length === 0 ||
              (aiReconciles && !localResult.statement.reconciles) ||
              delta < localResult.statement.reconcileDelta
            ) {
              parseMethod = "ai_fallback";
              finalTransactions = aiTxs;
              finalStatement = {
                ...finalStatement,
                id: stmtId,
                bankName: parsed.bankName || finalStatement.bankName,
                accountName: parsed.accountName || finalStatement.accountName,
                accountNumberLast4: parsed.accountNumberLast4 || finalStatement.accountNumberLast4,
                businessName: parsed.businessName || finalStatement.businessName,
                statementStart: stmtStart,
                statementEnd: stmtEnd,
                statementYear: stmtYear,
                statementMonth: stmtMonth,
                beginningBalance: parsed.beginningBalance ?? finalStatement.beginningBalance,
                endingBalance: parsed.endingBalance ?? finalStatement.endingBalance,
                summaryDepositsTotal: sumDep ?? null,
                summaryWithdrawalsTotal: sumWd ?? null,
                extractedDepositsTotal: depTotal,
                extractedDepositsCount: depCount,
                extractedWithdrawalsTotal: wdTotal,
                extractedWithdrawalsCount: wdCount,
                reconciles: aiReconciles,
                reconcileDelta: delta,
                txCount: aiTxs.length,
                parseMethod: "ai_fallback",
                updatedAt: now,
              };
            }
          }
        } catch (aiErr: unknown) {
          const info = classifyGeminiError(aiErr);
          warnings.push(`AI statement fallback could not complete: ${info.message}`);
        }
      } else if (localResult.needsAiFallback && !resolveApiKey()) {
        warnings.push(
          "Statement totals did not fully reconcile locally. Verify extracted lines or configure a Gemini API key for scanned PDFs."
        );
      }

      if (finalTransactions.length === 0) {
        warnings.push(
          "No transactions could be extracted from this PDF. It may be a scanned image PDF without embedded text."
        );
      } else if (!finalStatement.reconciles) {
        warnings.push(
          `Extracted totals differ from statement summary by $${finalStatement.reconcileDelta.toFixed(2)}. Review line items carefully.`
        );
      }

      logEvent("DONE /api/parse-bank-statement", {
        fileName: safeFileName,
        parseMethod,
        txCount: finalTransactions.length,
        reconciles: finalStatement.reconciles,
        elapsedMs: Date.now() - startTime,
      });

      res.json({
        statement: finalStatement,
        transactions: finalTransactions,
        warnings,
        parseMethod,
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "Failed to parse bank statement PDF";
      logEvent("ERROR /api/parse-bank-statement", {
        message,
        elapsedMs: Date.now() - startTime,
      });
      res.status(500).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    logEvent(`Shoebox server running on http://localhost:${PORT}`);
  });
}

startServer();
