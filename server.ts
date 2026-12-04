import "dotenv/config";
import crypto from "crypto";
import express, { type NextFunction, type Request, type Response } from "express";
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
import { tryParsePhotoLocally } from "./src/server/localReceiptParser.ts";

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

// Persistent Disk Storage (Render mounts persistent disk at /opt/render/project/src/data)
const DATA_DIR = path.resolve(
  process.env.DATA_DIR?.trim() ||
    (fs.existsSync("/opt/render/project/src/data")
      ? "/opt/render/project/src/data"
      : path.join(__dirname, "data"))
);
const FILES_DIR = path.join(DATA_DIR, "files");
const STATE_FILE = path.join(DATA_DIR, "receipts.json");
const AUTH_FILE = path.join(DATA_DIR, "auth.json");

function ensureStorageDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(FILES_DIR, { recursive: true });
}

interface PersistedPhotoMeta {
  id: string;
  globalIndex: number;
  name: string;
  displayName: string;
  mimeType: string;
  width?: number;
  height?: number;
  byteSize?: number;
  status: "idle" | "reading" | "done" | "error";
  receiptsCount: number;
  errorText?: string;
  sourceMeta?: Record<string, unknown>;
  storedFileName?: string;
}

interface PersistedAppState {
  version: number;
  updatedAt: string;
  photos: PersistedPhotoMeta[];
  rows: unknown[];
  receiptsByPhotoId: Record<string, unknown[]>;
  settings: {
    allowAiFallback: boolean;
    preferredModel: "gemini-3.1-flash-lite" | "gemini-4-hydrogen";
  };
  tokenMeter?: Record<string, unknown> | null;
}

interface StoredAuthRecord {
  username: string;
  salt: string;
  hash: string;
  createdAt: string;
}

function createDefaultPersistedState(): PersistedAppState {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    photos: [],
    rows: [],
    receiptsByPhotoId: {},
    settings: {
      allowAiFallback: true,
      preferredModel: "gemini-3.1-flash-lite",
    },
    tokenMeter: null,
  };
}

let storageQueue: Promise<unknown> = Promise.resolve();
function withStorageLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const next = storageQueue.then(() => fn());
  storageQueue = next.catch(() => undefined);
  return next;
}

function writeFileAtomicSync(targetPath: string, content: string | Buffer) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, targetPath);
}

function readPersistedStateSync(): PersistedAppState {
  ensureStorageDirs();
  if (!fs.existsSync(STATE_FILE)) {
    return createDefaultPersistedState();
  }
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedAppState>;
    return {
      version: 1,
      updatedAt:
        typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : new Date().toISOString(),
      photos: Array.isArray(parsed.photos) ? parsed.photos : [],
      rows: Array.isArray(parsed.rows) ? parsed.rows : [],
      receiptsByPhotoId:
        parsed.receiptsByPhotoId && typeof parsed.receiptsByPhotoId === "object"
          ? parsed.receiptsByPhotoId
          : {},
      settings: {
        allowAiFallback:
          typeof parsed.settings?.allowAiFallback === "boolean"
            ? parsed.settings.allowAiFallback
            : true,
        preferredModel:
          parsed.settings?.preferredModel === "gemini-4-hydrogen"
            ? "gemini-4-hydrogen"
            : "gemini-3.1-flash-lite",
      },
      tokenMeter:
        parsed.tokenMeter && typeof parsed.tokenMeter === "object"
          ? parsed.tokenMeter
          : null,
    };
  } catch {
    return createDefaultPersistedState();
  }
}

function isSafeStorageId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^[a-zA-Z0-9._-]{1,160}$/.test(id) &&
    id !== "." &&
    id !== ".." &&
    !id.includes("..")
  );
}

function extensionForMime(mimeType?: string): string {
  const normalized = (mimeType || "").toLowerCase().trim();
  if (normalized === "application/pdf") return ".pdf";
  if (normalized === "image/png") return ".png";
  if (normalized === "image/webp") return ".webp";
  if (normalized === "image/heic") return ".heic";
  if (normalized === "image/heif") return ".heif";
  return ".jpg";
}

function resolveContainedFilePath(fileName: string): string | null {
  const safeBase = path.basename(fileName);
  if (!safeBase || safeBase === "." || safeBase === "..") return null;
  const resolved = path.resolve(FILES_DIR, safeBase);
  if (!resolved.startsWith(FILES_DIR + path.sep)) return null;
  return resolved;
}

function cleanupOrphanedFilesSync(activePhotos: PersistedPhotoMeta[]) {
  ensureStorageDirs();
  const activeNames = new Set(
    activePhotos
      .map((p) => (p.storedFileName ? path.basename(p.storedFileName) : ""))
      .filter(Boolean)
  );
  try {
    const entries = fs.readdirSync(FILES_DIR);
    for (const entry of entries) {
      if (!activeNames.has(entry)) {
        const target = resolveContainedFilePath(entry);
        if (target && fs.existsSync(target)) {
          fs.unlinkSync(target);
        }
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

// Server-side Session & Password Authentication
const SESSION_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString("hex");
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes inactivity timeout
const SESSION_SLIDE_INTERVAL_MS = 60 * 1000;
const SESSION_COOKIE_NAME = "snaptax_session";
const revokedSessions = new Map<string, number>();

function pruneRevokedSessions(now: number) {
  for (const [sid, expiry] of revokedSessions.entries()) {
    if (expiry <= now) {
      revokedSessions.delete(sid);
    }
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hashPasswordScrypt(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString("hex");
}

function readStoredAuthRecordSync(): StoredAuthRecord | null {
  ensureStorageDirs();
  if (!fs.existsSync(AUTH_FILE)) return null;
  try {
    const raw = fs.readFileSync(AUTH_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<StoredAuthRecord>;
    if (
      typeof parsed.username === "string" &&
      typeof parsed.salt === "string" &&
      typeof parsed.hash === "string"
    ) {
      return parsed as StoredAuthRecord;
    }
  } catch {
    // ignore malformed auth file
  }
  return null;
}

function getAuthStatus(): {
  configured: boolean;
  envManaged: boolean;
  defaultUsername: string;
} {
  const envPassword = process.env.ADMIN_PASSWORD?.trim();
  const envUsername = process.env.ADMIN_USERNAME?.trim() || "admin";
  if (envPassword) {
    return {
      configured: true,
      envManaged: true,
      defaultUsername: envUsername,
    };
  }
  const stored = readStoredAuthRecordSync();
  if (stored) {
    return {
      configured: true,
      envManaged: false,
      defaultUsername: stored.username,
    };
  }
  return {
    configured: false,
    envManaged: false,
    defaultUsername: envUsername,
  };
}

interface VerifiedSession {
  username: string;
  sid: string;
  iat: number;
  exp: number;
}

function issueSessionToken(username: string, existingSid?: string): string {
  const now = Date.now();
  const payload = Buffer.from(
    JSON.stringify({
      sub: username,
      sid: existingSid || crypto.randomBytes(16).toString("hex"),
      iat: now,
      exp: now + SESSION_TTL_MS,
    }),
    "utf8"
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string): VerifiedSession | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = crypto
    .createHmac("sha256", SESSION_SECRET)
    .update(payloadB64)
    .digest("base64url");
  if (!timingSafeStringEqual(sigB64, expectedSig)) return null;

  const now = Date.now();
  pruneRevokedSessions(now);

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8")
    ) as { sub?: unknown; sid?: unknown; iat?: unknown; exp?: unknown };
    if (
      typeof parsed.sub !== "string" ||
      typeof parsed.sid !== "string" ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= now
    ) {
      return null;
    }
    const revokedExpiry = revokedSessions.get(parsed.sid);
    if (revokedExpiry !== undefined && revokedExpiry > now) {
      return null;
    }
    return {
      username: parsed.sub,
      sid: parsed.sid,
      iat: parsed.iat,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function setSessionCookie(res: Response, token: string) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  res.append(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      token
    )}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=${maxAgeSec}`
  );
}

function clearSessionCookie(res: Response) {
  res.append(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=0`
  );
}

function getExpectedRequestHost(req: Request): string {
  const forwardedHost = req.get("x-forwarded-host");
  const rawHost = (forwardedHost || req.get("host") || "").split(",")[0].trim();
  return rawHost.toLowerCase();
}

function verifyCsrfForCookieMutation(req: Request): boolean {
  const originHeader = req.get("origin");
  const expectedHost = getExpectedRequestHost(req);
  let originMatchesHost = false;

  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      if (expectedHost && originUrl.host.toLowerCase() === expectedHost) {
        originMatchesHost = true;
      } else {
        return false;
      }
    } catch {
      return false;
    }
  }

  const customHeader = (req.get("x-requested-with") || "").trim().toLowerCase();
  return customHeader === "snaptax" || originMatchesHost;
}

function extractRequestSession(req: Request): {
  verified: VerifiedSession | null;
  hasCookie: boolean;
  usedCookie: boolean;
} {
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME] || "";
  const cookieVerified = cookieToken ? verifySessionToken(cookieToken) : null;

  const authHeader = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  const bearerToken = match?.[1]?.trim() || "";
  const bearerVerified = bearerToken ? verifySessionToken(bearerToken) : null;

  if (cookieVerified && bearerVerified) {
    return cookieVerified.exp >= bearerVerified.exp
      ? { verified: cookieVerified, hasCookie: Boolean(cookieToken), usedCookie: true }
      : { verified: bearerVerified, hasCookie: Boolean(cookieToken), usedCookie: false };
  }
  if (cookieVerified) {
    return { verified: cookieVerified, hasCookie: Boolean(cookieToken), usedCookie: true };
  }
  if (bearerVerified) {
    return { verified: bearerVerified, hasCookie: Boolean(cookieToken), usedCookie: false };
  }
  return { verified: null, hasCookie: Boolean(cookieToken), usedCookie: false };
}

const loginAttemptsByIp = new Map<
  string,
  { count: number; resetAt: number }
>();

function checkLoginRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip);
  if (!entry || entry.resetAt <= now) {
    return true;
  }
  return entry.count < 15;
}

function recordFailedLoginAttempt(ip: string) {
  const now = Date.now();
  const existing = loginAttemptsByIp.get(ip);
  if (!existing || existing.resetAt <= now) {
    loginAttemptsByIp.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    existing.count += 1;
  }
}

function clearLoginAttempts(ip: string) {
  loginAttemptsByIp.delete(ip);
}

interface AuthenticatedRequest extends Request {
  authUser?: string;
  authSid?: string;
  authSession?: VerifiedSession;
}

function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) {
  const { verified, hasCookie, usedCookie } = extractRequestSession(req);
  if (!verified) {
    if (hasCookie) {
      clearSessionCookie(res);
    }
    res.status(401).json({ error: "Authentication required. Please sign in." });
    return;
  }

  const isMutation =
    req.method === "POST" ||
    req.method === "PUT" ||
    req.method === "PATCH" ||
    req.method === "DELETE";

  if (usedCookie && isMutation && !verifyCsrfForCookieMutation(req)) {
    res.status(403).json({ error: "Cross-site request blocked." });
    return;
  }

  // Sliding 30-minute inactivity window: refresh cookie when > 60s has elapsed
  if (Date.now() - verified.iat >= SESSION_SLIDE_INTERVAL_MS) {
    const refreshed = issueSessionToken(verified.username, verified.sid);
    setSessionCookie(res, refreshed);
  }

  req.authUser = verified.username;
  req.authSid = verified.sid;
  req.authSession = verified;
  next();
}

// Free-tier Gemini models (used ONLY as fallback when local non-AI parsing cannot read a receipt)
export const MODEL_ID = "gemini-3.1-flash-lite";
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
  "gemini-3.1-flash-lite",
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
        candidateModel === "gemini-3.1-flash-lite"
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
- Foreign currency: Read the ISO 3-letter currency code (e.g., USD, GBP, EUR, NZD, AUD, JPY, CAD) from currency symbols, words, tax labels, or shop address. Never convert currencies.
- Tax lines (VAT, GST, consumption tax): Read the tax amount and tax_label (e.g. "VAT 20%", "GST 15%"). If a tax line is visibly printed on the receipt but blurred/unreadable, return null for tax, lower tax confidence, and add a flag with type "unreadable_field" and note "tax unreadable". If the receipt simply has no tax line, return null for tax and tax_label with NO flag.
- B2B Tax & Invoice compliance fields:
  - tax_id_or_vat: Extract the merchant's VAT, GST, EIN, or ABN tax registration ID if printed on the receipt (e.g. "GB 123 4567 89", "GST 12-345-678"), or null if not printed.
  - is_tax_invoice: Set to true if the receipt shows an itemized tax/VAT line, a merchant tax registration number, or a formal "TAX INVOICE" header; set to false if it is only a summary card terminal slip or receipt without tax details.
- Faded, creased, stained, or cut-off text: Only add an "unreadable_field" or "low_confidence" flag when a core printed field (merchant, date, total, or a visibly present tax/tip line) is damaged, blurry, or cut off. Do NOT add flags for optional fields (like handwritten_tip, time, item_count, card_last4, or tax_id_or_vat) that are simply not printed on the receipt.
- Time and item count: Read "time" (as HH:MM:SS or HH:MM as printed, or null if not printed) and "item_count" (explicit printed item count or count of printed line items on the receipt, or null if not printed or unreadable). Never guess either field.

Strict rules:
1. Return one entry per physical receipt, even if the same receipt appears in two photos (a separate duplicate pass handles that).
2. Every total, tax, and tip must be read directly from the receipt. Never compute or estimate a missing monetary value; return null and a flag.
3. Categories must come strictly from this fixed list: "Meals", "Travel", "Lodging", "Office", "Other".
4. Never give advice on what is tax-deductible, allowable, or claimable.
5. Date should be formatted as YYYY-MM-DD when possible, or as printed if partial, or null if unreadable.`;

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
            description: "3-letter currency code read from symbols, words, or address (e.g. USD, GBP, JPY, NZD, EUR).",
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
            description: "Fixed category: Meals, Travel, Lodging, Office, or Other.",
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
          "card_last4",
          "confidence",
          "flags",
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
  ensureStorageDirs();
  const app = express();
  app.set("trust proxy", 2);
  const PORT = Number(process.env.PORT) || 3000;

  // Support batches up to 25MB inline payload
  app.use(express.json({ limit: "25mb" }));
  app.use((req, _res, next) => {
    if (req.body && typeof req.body === "object") {
      req.body = stripHttpOptions(req.body);
    }
    next();
  });

  // --- Server-Side Authentication Routes ---
  app.get("/api/auth/status", (req, res) => {
    const status = getAuthStatus();
    const { verified, hasCookie } = extractRequestSession(req);
    if (verified) {
      if (Date.now() - verified.iat >= SESSION_SLIDE_INTERVAL_MS) {
        const refreshed = issueSessionToken(verified.username, verified.sid);
        setSessionCookie(res, refreshed);
      }
      res.json({
        ...status,
        authenticated: true,
        username: verified.username,
        expiresAt: verified.exp,
      });
      return;
    }
    if (hasCookie) {
      clearSessionCookie(res);
    }
    res.json({
      ...status,
      authenticated: false,
      username: null,
      expiresAt: null,
    });
  });

  app.post("/api/auth/setup", async (req, res) => {
    if (!verifyCsrfForCookieMutation(req)) {
      res.status(403).json({ error: "Cross-site request blocked." });
      return;
    }

    const ip = req.ip || "unknown";
    if (!checkLoginRateLimit(ip)) {
      res
        .status(429)
        .json({ error: "Too many attempts. Please wait 15 minutes and try again." });
      return;
    }

    const { username, password } = (req.body || {}) as {
      username?: unknown;
      password?: unknown;
    };
    const cleanUser =
      typeof username === "string" ? username.trim() : "";
    const cleanPass = typeof password === "string" ? password : "";

    if (!cleanUser || cleanUser.length > 64) {
      res.status(400).json({ error: "Please enter a valid username." });
      return;
    }
    if (cleanPass.length < 8 || cleanPass.length > 128) {
      res
        .status(400)
        .json({ error: "Password must be between 8 and 128 characters." });
      return;
    }

    const result = await withStorageLock(() => {
      if (process.env.ADMIN_PASSWORD?.trim() || readStoredAuthRecordSync()) {
        return { conflict: true as const };
      }
      const salt = crypto.randomBytes(16).toString("hex");
      const hash = hashPasswordScrypt(cleanPass, salt);
      const record: StoredAuthRecord = {
        username: cleanUser,
        salt,
        hash,
        createdAt: new Date().toISOString(),
      };
      writeFileAtomicSync(AUTH_FILE, JSON.stringify(record, null, 2));
      return { conflict: false as const, username: cleanUser };
    });

    if (result.conflict) {
      res.status(409).json({
        error: "Admin account is already configured. Please sign in instead.",
      });
      return;
    }

    clearLoginAttempts(ip);
    const token = issueSessionToken(result.username);
    setSessionCookie(res, token);
    logEvent("Admin account claimed on server storage", {
      username: result.username,
    });
    res.json({
      token,
      username: result.username,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
  });

  app.post("/api/auth/login", (req, res) => {
    if (!verifyCsrfForCookieMutation(req)) {
      res.status(403).json({ error: "Cross-site request blocked." });
      return;
    }

    const ip = req.ip || "unknown";
    if (!checkLoginRateLimit(ip)) {
      res
        .status(429)
        .json({ error: "Too many failed login attempts. Please wait 15 minutes." });
      return;
    }

    const { username, password } = (req.body || {}) as {
      username?: unknown;
      password?: unknown;
    };
    const cleanUser =
      typeof username === "string" ? username.trim() : "";
    const cleanPass = typeof password === "string" ? password : "";

    const envPassword = process.env.ADMIN_PASSWORD?.trim();
    const envUsername = process.env.ADMIN_USERNAME?.trim() || "admin";

    if (envPassword) {
      const valid =
        timingSafeStringEqual(cleanUser, envUsername) &&
        timingSafeStringEqual(cleanPass, envPassword);
      if (!valid) {
        recordFailedLoginAttempt(ip);
        res.status(401).json({ error: "Invalid username or password." });
        return;
      }
      clearLoginAttempts(ip);
      const token = issueSessionToken(envUsername);
      setSessionCookie(res, token);
      res.json({
        token,
        username: envUsername,
        expiresAt: Date.now() + SESSION_TTL_MS,
      });
      return;
    }

    const stored = readStoredAuthRecordSync();
    if (!stored) {
      res.status(400).json({
        error: "Admin account has not been set up yet. Complete first-time setup.",
      });
      return;
    }

    const candidateHash = hashPasswordScrypt(cleanPass, stored.salt);
    const valid =
      timingSafeStringEqual(cleanUser, stored.username) &&
      timingSafeStringEqual(candidateHash, stored.hash);

    if (!valid) {
      recordFailedLoginAttempt(ip);
      res.status(401).json({ error: "Invalid username or password." });
      return;
    }

    clearLoginAttempts(ip);
    const token = issueSessionToken(stored.username);
    setSessionCookie(res, token);
    res.json({
      token,
      username: stored.username,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
  });

  app.post("/api/auth/ping", requireAuth, (req: AuthenticatedRequest, res) => {
    const refreshed = issueSessionToken(req.authUser!, req.authSid);
    setSessionCookie(res, refreshed);
    res.json({
      ok: true,
      token: refreshed,
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
  });

  app.post("/api/auth/logout", (req: AuthenticatedRequest, res) => {
    const { verified, usedCookie } = extractRequestSession(req);
    if (usedCookie && !verifyCsrfForCookieMutation(req)) {
      res.status(403).json({ error: "Cross-site request blocked." });
      return;
    }
    if (verified) {
      revokedSessions.set(verified.sid, Date.now() + SESSION_TTL_MS);
    }
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // --- Server-Side Persistent Receipt & File Storage Routes ---
  app.get("/api/storage/state", requireAuth, async (_req, res) => {
    const state = await withStorageLock(() => readPersistedStateSync());
    res.json(state);
  });

  app.post("/api/storage/photos", requireAuth, async (req, res) => {
    try {
      const body = (req.body || {}) as {
        id?: unknown;
        globalIndex?: unknown;
        name?: unknown;
        displayName?: unknown;
        mimeType?: unknown;
        width?: unknown;
        height?: unknown;
        byteSize?: unknown;
        status?: unknown;
        receiptsCount?: unknown;
        errorText?: unknown;
        sourceMeta?: unknown;
        base64Data?: unknown;
      };

      if (!isSafeStorageId(body.id)) {
        res.status(400).json({ error: "Invalid photo ID." });
        return;
      }
      if (typeof body.base64Data !== "string" || !body.base64Data) {
        res.status(400).json({ error: "Missing base64Data for uploaded file." });
        return;
      }

      const mimeType =
        typeof body.mimeType === "string" && body.mimeType.trim()
          ? body.mimeType.trim().toLowerCase()
          : "image/jpeg";
      const ext = extensionForMime(mimeType);
      const storedFileName = `${body.id}${ext}`;
      const targetPath = resolveContainedFilePath(storedFileName);
      if (!targetPath) {
        res.status(400).json({ error: "Invalid storage file path." });
        return;
      }

      const fileBuffer = Buffer.from(body.base64Data, "base64");
      if (fileBuffer.length === 0 || fileBuffer.length > 25 * 1024 * 1024) {
        res.status(400).json({ error: "Uploaded file size is invalid or exceeds 25MB." });
        return;
      }

      const savedMeta = await withStorageLock(() => {
        ensureStorageDirs();
        writeFileAtomicSync(targetPath, fileBuffer);

        const state = readPersistedStateSync();
        const photoMeta: PersistedPhotoMeta = {
          id: body.id as string,
          globalIndex:
            typeof body.globalIndex === "number" ? body.globalIndex : state.photos.length + 1,
          name:
            typeof body.name === "string" && body.name.trim()
              ? body.name.trim().slice(0, 260)
              : storedFileName,
          displayName:
            typeof body.displayName === "string" && body.displayName.trim()
              ? body.displayName.trim().slice(0, 260)
              : storedFileName,
          mimeType,
          width: typeof body.width === "number" ? body.width : undefined,
          height: typeof body.height === "number" ? body.height : undefined,
          byteSize: fileBuffer.length,
          status:
            body.status === "idle" ||
            body.status === "reading" ||
            body.status === "done" ||
            body.status === "error"
              ? body.status
              : "done",
          receiptsCount:
            typeof body.receiptsCount === "number" ? body.receiptsCount : 0,
          errorText:
            typeof body.errorText === "string" ? body.errorText : undefined,
          sourceMeta:
            body.sourceMeta && typeof body.sourceMeta === "object"
              ? (body.sourceMeta as Record<string, unknown>)
              : undefined,
          storedFileName,
        };

        const idx = state.photos.findIndex((p) => p.id === photoMeta.id);
        if (idx >= 0) {
          state.photos[idx] = photoMeta;
        } else {
          state.photos.push(photoMeta);
        }
        state.photos.sort((a, b) => a.globalIndex - b.globalIndex);
        state.updatedAt = new Date().toISOString();
        writeFileAtomicSync(STATE_FILE, JSON.stringify(state, null, 2));
        return photoMeta;
      });

      res.json({ ok: true, photo: savedMeta });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to store photo";
      res.status(500).json({ error: msg });
    }
  });

  app.put("/api/storage/state", requireAuth, async (req, res) => {
    try {
      const body = (req.body || {}) as {
        photos?: unknown;
        rows?: unknown;
        receiptsByPhotoId?: unknown;
        settings?: {
          allowAiFallback?: unknown;
          preferredModel?: unknown;
        };
        tokenMeter?: unknown;
      };

      const saved = await withStorageLock(() => {
        const current = readPersistedStateSync();
        const existingStoredNames = new Map<string, string>();
        for (const p of current.photos) {
          if (p.id && p.storedFileName) {
            existingStoredNames.set(p.id, p.storedFileName);
          }
        }

        const nextPhotos: PersistedPhotoMeta[] = Array.isArray(body.photos)
          ? (body.photos as Array<Record<string, unknown>>)
              .filter((p) => isSafeStorageId(p?.id))
              .map((p, idx) => {
                const id = p.id as string;
                const mimeType =
                  typeof p.mimeType === "string" && p.mimeType.trim()
                    ? p.mimeType.trim().toLowerCase()
                    : "image/jpeg";
                let candidateStored = existingStoredNames.get(id);
                if (!candidateStored) {
                  const defaultName = `${id}${extensionForMime(mimeType)}`;
                  const diskCandidate = resolveContainedFilePath(defaultName);
                  if (diskCandidate && fs.existsSync(diskCandidate)) {
                    candidateStored = defaultName;
                  }
                }
                return {
                  id,
                  globalIndex:
                    typeof p.globalIndex === "number" ? p.globalIndex : idx + 1,
                  name:
                    typeof p.name === "string"
                      ? p.name.slice(0, 260)
                      : `${id}${extensionForMime(mimeType)}`,
                  displayName:
                    typeof p.displayName === "string"
                      ? p.displayName.slice(0, 260)
                      : id,
                  mimeType,
                  width: typeof p.width === "number" ? p.width : undefined,
                  height: typeof p.height === "number" ? p.height : undefined,
                  byteSize:
                    typeof p.byteSize === "number" ? p.byteSize : undefined,
                  status:
                    p.status === "idle" ||
                    p.status === "reading" ||
                    p.status === "done" ||
                    p.status === "error"
                      ? p.status
                      : "done",
                  receiptsCount:
                    typeof p.receiptsCount === "number" ? p.receiptsCount : 0,
                  errorText:
                    typeof p.errorText === "string" ? p.errorText : undefined,
                  sourceMeta:
                    p.sourceMeta && typeof p.sourceMeta === "object"
                      ? (p.sourceMeta as Record<string, unknown>)
                      : undefined,
                  storedFileName: candidateStored,
                };
              })
          : current.photos;

        const nextState: PersistedAppState = {
          version: 1,
          updatedAt: new Date().toISOString(),
          photos: nextPhotos,
          rows: Array.isArray(body.rows) ? body.rows : current.rows,
          receiptsByPhotoId:
            body.receiptsByPhotoId && typeof body.receiptsByPhotoId === "object"
              ? (body.receiptsByPhotoId as Record<string, unknown[]>)
              : current.receiptsByPhotoId,
          settings: {
            allowAiFallback:
              typeof body.settings?.allowAiFallback === "boolean"
                ? body.settings.allowAiFallback
                : current.settings.allowAiFallback,
            preferredModel:
              body.settings?.preferredModel === "gemini-4-hydrogen"
                ? "gemini-4-hydrogen"
                : body.settings?.preferredModel === "gemini-3.1-flash-lite"
                ? "gemini-3.1-flash-lite"
                : current.settings.preferredModel,
          },
          tokenMeter:
            body.tokenMeter !== undefined
              ? (body.tokenMeter as Record<string, unknown> | null)
              : current.tokenMeter ?? null,
        };

        writeFileAtomicSync(STATE_FILE, JSON.stringify(nextState, null, 2));
        cleanupOrphanedFilesSync(nextState.photos);
        return nextState;
      });

      res.json({ ok: true, updatedAt: saved.updatedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to save state";
      res.status(500).json({ error: msg });
    }
  });

  app.delete("/api/storage/state", requireAuth, async (_req, res) => {
    await withStorageLock(() => {
      const current = readPersistedStateSync();
      const cleared: PersistedAppState = {
        ...createDefaultPersistedState(),
        settings: current.settings,
        tokenMeter: current.tokenMeter ?? null,
      };
      writeFileAtomicSync(STATE_FILE, JSON.stringify(cleared, null, 2));
      cleanupOrphanedFilesSync([]);
    });
    res.json({ ok: true });
  });

  app.get("/api/storage/files/:photoId", requireAuth, async (req, res) => {
    const { photoId } = req.params;
    if (!isSafeStorageId(photoId)) {
      res.status(400).json({ error: "Invalid photo ID." });
      return;
    }

    const state = await withStorageLock(() => readPersistedStateSync());
    const photo = state.photos.find((p) => p.id === photoId);
    if (!photo) {
      res.status(404).json({ error: "Stored receipt file not found." });
      return;
    }

    const storedName =
      photo.storedFileName || `${photo.id}${extensionForMime(photo.mimeType)}`;
    const filePath = resolveContainedFilePath(storedName);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: "Stored receipt file missing on disk." });
      return;
    }

    res.sendFile(filePath, {
      headers: {
        "Content-Type": photo.mimeType || "application/octet-stream",
        "Content-Disposition": "inline",
        "Cache-Control": "private, max-age=3600",
      },
    });
  });

  app.get("/api/workspace-config", requireAuth, (_req, res) => {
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

  app.get("/api/logs", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.post("/api/test-gemini", requireAuth, async (req, res) => {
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

  app.post("/api/read-receipts", requireAuth, async (req, res) => {
    const startTime = Date.now();
    try {
      const { photos, allowAiFallback = true, preferredModel } = req.body as {
        photos: Array<{
          globalIndex: number;
          totalPhotos: number;
          mimeType: string;
          base64Data: string;
        }>;
        allowAiFallback?: boolean;
        preferredModel?: string;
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
      logEvent("START /api/read-receipts (local-first)", {
        allowAiFallback,
        photoIndices: indices,
        totalKB,
      });

      // Stage 1: Parse every receipt locally first (PDF text + Tesseract OCR) — 0 AI tokens!
      const localResults = await Promise.all(
        photos.map(async (photo) => ({
          photo,
          attempt: await tryParsePhotoLocally(photo),
        }))
      );

      const solvedLocally: unknown[] = [];
      const needsAi: typeof localResults = [];

      for (const item of localResults) {
        if (item.attempt.confident && item.attempt.receipt) {
          solvedLocally.push(item.attempt.receipt);
        } else {
          needsAi.push(item);
        }
      }

      logEvent("LOCAL PARSE SUMMARY", {
        total: photos.length,
        solvedLocally: solvedLocally.length,
        needsAiFallback: needsAi.length,
        reasons: needsAi.map((x) => ({
          idx: x.photo.globalIndex,
          reason: x.attempt.reason,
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

      // If user chose Local-Only mode (no AI), return best-effort local drafts for manual review
      if (!allowAiFallback) {
        const localDrafts = needsAi.map(({ photo, attempt }) => {
          if (attempt.receipt) {
            return attempt.receipt;
          }
          return {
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
                note: attempt.reason || "Could not read locally — enter manually or enable Gemini free-tier fallback",
              },
            ],
            parse_method:
              photo.mimeType === "application/pdf" ? "local_pdf" : "local_ocr",
          };
        });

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

      // Stage 2: Only send photos that local parsing couldn't read cleanly to Gemini Free Tier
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

      parts.push({
        text: `Examine the following ${aiPhotos.length} photo(s) of receipts.\n${indexDescriptions}\n\nFind every physical receipt in each photo, box it with box_2d = [ymin, xmin, ymax, xmax] (0-1000), and extract all fields strictly following the schema.`,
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
      const aiReceipts = (Array.isArray(parsed.receipts) ? parsed.receipts : []).map(
        (r) => ({
          ...r,
          parse_method: "ai_fallback",
        })
      );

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

  app.post("/api/check-duplicates", requireAuth, async (req, res) => {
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
