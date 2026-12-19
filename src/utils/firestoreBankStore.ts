import {
  collection,
  deleteDoc,
  doc,
  getDocFromServer,
  getDocs,
  getFirestore,
  query,
  serverTimestamp,
  where,
  writeBatch,
  type Firestore,
} from "firebase/firestore";
import firebaseConfig from "../../firebase-applet-config.json";
import type {
  BankStatementDoc,
  BankTransaction,
  CheckAmountRule,
  Contractor1099Expense,
} from "../types";
import { getFirebaseApp, getFirebaseAuth } from "./workspaceLiveSync";

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: Array<{
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }>;
  };
}

let cachedDb: Firestore | null = null;

export function getSnapTaxDb(): Firestore {
  if (!cachedDb) {
    cachedDb = getFirestore(
      getFirebaseApp(),
      firebaseConfig.firestoreDatabaseId
    );
  }
  return cachedDb;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const auth = getFirebaseAuth();
  const user = auth.currentUser;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: user?.uid,
      email: user?.email,
      emailVerified: user?.emailVerified,
      isAnonymous: user?.isAnonymous,
      tenantId: user?.tenantId,
      providerInfo:
        user?.providerData.map((p) => ({
          providerId: p.providerId,
          displayName: p.displayName,
          email: p.email,
          photoUrl: p.photoURL,
        })) || [],
    },
  };
  console.error("Firestore Error:", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<void> {
  const db = getSnapTaxDb();
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.toLowerCase().includes("client is offline")
    ) {
      console.error("Please check your Firebase configuration (client offline).");
    }
  }
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export interface LoadedBankFirestoreData {
  statements: BankStatementDoc[];
  bankTransactions: BankTransaction[];
  checkAmountRules: CheckAmountRule[];
  contractor1099Expenses: Contractor1099Expense[];
}

export async function loadBankDataFromFirestore(
  userId: string
): Promise<LoadedBankFirestoreData> {
  const db = getSnapTaxDb();
  const basePath = `users/${userId}`;

  const [stmtSnap, txSnap, ruleSnap, contractorSnap] = await Promise.all([
    getDocs(
      query(
        collection(db, `${basePath}/bankStatements`),
        where("ownerId", "==", userId)
      )
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, `${basePath}/bankStatements`)),
    getDocs(
      query(
        collection(db, `${basePath}/bankTransactions`),
        where("ownerId", "==", userId)
      )
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, `${basePath}/bankTransactions`)),
    getDocs(
      query(
        collection(db, `${basePath}/checkAmountRules`),
        where("ownerId", "==", userId)
      )
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, `${basePath}/checkAmountRules`)),
    getDocs(
      query(
        collection(db, `${basePath}/contractor1099Expenses`),
        where("ownerId", "==", userId)
      )
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, `${basePath}/contractor1099Expenses`)),
  ]);

  const toClean = <T>(data: Record<string, unknown>): T => {
    const copy = { ...data };
    delete copy.ownerId;
    delete copy.firestoreCreatedAt;
    delete copy.firestoreUpdatedAt;
    return copy as T;
  };

  return {
    statements: stmtSnap.docs.map((d) => toClean<BankStatementDoc>(d.data())),
    bankTransactions: txSnap.docs.map((d) => toClean<BankTransaction>(d.data())),
    checkAmountRules: ruleSnap.docs.map((d) => toClean<CheckAmountRule>(d.data())),
    contractor1099Expenses: contractorSnap.docs.map((d) =>
      toClean<Contractor1099Expense>(d.data())
    ),
  };
}

const BATCH_LIMIT = 400;

async function commitChunkedWrites<T extends { id: string }>(
  userId: string,
  subcollection: string,
  items: T[],
  existingIds: Set<string>,
  mapFn: (item: T) => Record<string, unknown>
): Promise<void> {
  if (items.length === 0) return;
  const db = getSnapTaxDb();
  const path = `users/${userId}/${subcollection}`;

  for (let i = 0; i < items.length; i += BATCH_LIMIT) {
    const chunk = items.slice(i, i + BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const item of chunk) {
      const safeId = sanitizeId(item.id);
      const ref = doc(db, path, safeId);
      const basePayload = stripUndefined({
        ...mapFn(item),
        id: safeId,
        ownerId: userId,
        firestoreUpdatedAt: serverTimestamp(),
      });
      if (!existingIds.has(safeId)) {
        basePayload.firestoreCreatedAt = serverTimestamp();
        batch.set(ref, basePayload);
      } else {
        batch.update(ref, basePayload);
      }
    }
    await batch
      .commit()
      .catch((err) => handleFirestoreError(err, OperationType.WRITE, path));
  }
}

export async function syncBankDataToFirestore(
  userId: string,
  payload: {
    statements?: BankStatementDoc[];
    bankTransactions?: BankTransaction[];
    checkAmountRules?: CheckAmountRule[];
    contractor1099Expenses?: Contractor1099Expense[];
  }
): Promise<number> {
  const db = getSnapTaxDb();
  const basePath = `users/${userId}`;

  // Fetch existing doc IDs once so creates set immutable firestoreCreatedAt and updates leave it untouched
  const fetchIds = async (sub: string): Promise<Set<string>> => {
    const snap = await getDocs(
      query(collection(db, `${basePath}/${sub}`), where("ownerId", "==", userId))
    ).catch((err) => handleFirestoreError(err, OperationType.LIST, `${basePath}/${sub}`));
    return new Set(snap.docs.map((d) => d.id));
  };

  const [stmtIds, txIds, ruleIds, c1099Ids] = await Promise.all([
    payload.statements?.length ? fetchIds("bankStatements") : Promise.resolve(new Set<string>()),
    payload.bankTransactions?.length ? fetchIds("bankTransactions") : Promise.resolve(new Set<string>()),
    payload.checkAmountRules?.length ? fetchIds("checkAmountRules") : Promise.resolve(new Set<string>()),
    payload.contractor1099Expenses?.length ? fetchIds("contractor1099Expenses") : Promise.resolve(new Set<string>()),
  ]);

  let written = 0;

  if (payload.statements?.length) {
    await commitChunkedWrites(userId, "bankStatements", payload.statements, stmtIds, (s) => ({
      fileName: s.fileName.slice(0, 260),
      bankName: (s.bankName || "Bank Statement").slice(0, 120),
      accountName: (s.accountName || "Business Checking").slice(0, 120),
      accountNumberLast4: (s.accountNumberLast4 || "").slice(0, 16),
      businessName: (s.businessName || "").slice(0, 160),
      statementStart: s.statementStart ?? null,
      statementEnd: s.statementEnd ?? null,
      statementYear: s.statementYear || "Unknown",
      statementMonth: s.statementMonth || "Unknown",
      beginningBalance: s.beginningBalance ?? null,
      endingBalance: s.endingBalance ?? null,
      summaryDepositsTotal: s.summaryDepositsTotal ?? null,
      summaryDepositsCount: s.summaryDepositsCount ?? null,
      summaryWithdrawalsTotal: s.summaryWithdrawalsTotal ?? null,
      summaryWithdrawalsCount: s.summaryWithdrawalsCount ?? null,
      extractedDepositsTotal: s.extractedDepositsTotal ?? 0,
      extractedDepositsCount: s.extractedDepositsCount ?? 0,
      extractedWithdrawalsTotal: s.extractedWithdrawalsTotal ?? 0,
      extractedWithdrawalsCount: s.extractedWithdrawalsCount ?? 0,
      reconciles: Boolean(s.reconciles),
      reconcileDelta: Math.max(0, s.reconcileDelta ?? 0),
      pageCount: Math.max(0, s.pageCount ?? 0),
      txCount: Math.max(0, s.txCount ?? 0),
      parseMethod: s.parseMethod === "ai_fallback" ? "ai_fallback" : "local_pdf",
      uploadedAt: s.uploadedAt ?? Date.now(),
      updatedAt: s.updatedAt ?? Date.now(),
    }));
    written += payload.statements.length;
  }

  if (payload.bankTransactions?.length) {
    await commitChunkedWrites(userId, "bankTransactions", payload.bankTransactions, txIds, (t) => ({
      statementId: sanitizeId(t.statementId),
      statementFileName: t.statementFileName.slice(0, 260),
      pageNumber: Math.max(0, Math.round(t.pageNumber ?? 1)),
      date: t.date ?? null,
      monthKey: (t.monthKey || "Unknown").slice(0, 16),
      year: (t.year || "Unknown").slice(0, 16),
      checkNumber: t.checkNumber ? t.checkNumber.slice(0, 32) : null,
      referenceNumber: t.referenceNumber ? t.referenceNumber.slice(0, 120) : null,
      transactionNumber: t.transactionNumber ? t.transactionNumber.slice(0, 120) : null,
      rawDescription: (t.rawDescription || "").slice(0, 1200),
      merchant: (t.merchant || "").slice(0, 200),
      amount: Math.max(0, t.amount ?? 0),
      direction: t.direction === "credit" ? "credit" : "debit",
      kind: t.kind,
      category: t.category,
      scheduleCLine: Math.min(34, Math.max(6, Math.round(t.scheduleCLine || 24))),
      runningBalance: t.runningBalance ?? null,
      includedInScheduleC: Boolean(t.includedInScheduleC),
      verified: Boolean(t.verified),
      needsReview: Boolean(t.needsReview),
      reviewReason: t.reviewReason ? t.reviewReason.slice(0, 400) : null,
      matchedReceiptRowId: t.matchedReceiptRowId ? t.matchedReceiptRowId.slice(0, 200) : null,
      note: (t.note || "").slice(0, 1000),
      updatedAt: t.updatedAt ?? Date.now(),
    }));
    written += payload.bankTransactions.length;
  }

  if (payload.checkAmountRules?.length) {
    await commitChunkedWrites(userId, "checkAmountRules", payload.checkAmountRules, ruleIds, (r) => ({
      amountCents: Math.round(Math.max(1, r.amountCents)),
      label: (r.label || "Check Rule").slice(0, 160),
      category: r.category,
      scheduleCLine: Math.min(34, Math.max(6, Math.round(r.scheduleCLine || 21))),
      includedInScheduleC: Boolean(r.includedInScheduleC),
      matchType: r.matchType === "any_debit" ? "any_debit" : "check_only",
      updatedAt: r.updatedAt ?? Date.now(),
    }));
    written += payload.checkAmountRules.length;
  }

  if (payload.contractor1099Expenses?.length) {
    await commitChunkedWrites(userId, "contractor1099Expenses", payload.contractor1099Expenses, c1099Ids, (c) => ({
      year: /^\d{4}$/.test(c.year) ? c.year : String(new Date().getFullYear()),
      contractorName: (c.contractorName || "Contractor").slice(0, 160),
      roleOrService: (c.roleOrService || "").slice(0, 200),
      tinLast4: (c.tinLast4 || "").replace(/\D/g, "").slice(-4),
      amount: Math.max(0, c.amount ?? 0),
      scheduleCLine: Math.min(34, Math.max(6, Math.round(c.scheduleCLine || 10))),
      includedInScheduleC: Boolean(c.includedInScheduleC),
      verified: Boolean(c.verified),
      notes: (c.notes || "").slice(0, 1000),
      updatedAt: c.updatedAt ?? Date.now(),
    }));
    written += payload.contractor1099Expenses.length;
  }

  return written;
}

export async function deleteFirestoreDoc(
  userId: string,
  subcollection: "bankStatements" | "bankTransactions" | "checkAmountRules" | "contractor1099Expenses",
  id: string
): Promise<void> {
  const db = getSnapTaxDb();
  const safeId = sanitizeId(id);
  const path = `users/${userId}/${subcollection}/${safeId}`;
  await deleteDoc(doc(db, path)).catch((err) =>
    handleFirestoreError(err, OperationType.DELETE, path)
  );
}

export async function deleteStatementCascadeInFirestore(
  userId: string,
  statementId: string,
  txIds: string[]
): Promise<void> {
  await deleteStatementsCascadeInFirestore(userId, [statementId], txIds);
}

export async function deleteStatementsCascadeInFirestore(
  userId: string,
  statementIds: string[],
  txIds: string[]
): Promise<void> {
  const db = getSnapTaxDb();
  const stmtBasePath = `users/${userId}/bankStatements`;
  for (let i = 0; i < statementIds.length; i += BATCH_LIMIT) {
    const chunk = statementIds.slice(i, i + BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const id of chunk) {
      batch.delete(doc(db, stmtBasePath, sanitizeId(id)));
    }
    await batch
      .commit()
      .catch((err) => handleFirestoreError(err, OperationType.DELETE, stmtBasePath));
  }
  const txBasePath = `users/${userId}/bankTransactions`;
  for (let i = 0; i < txIds.length; i += BATCH_LIMIT) {
    const chunk = txIds.slice(i, i + BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const id of chunk) {
      batch.delete(doc(db, txBasePath, sanitizeId(id)));
    }
    await batch
      .commit()
      .catch((err) => handleFirestoreError(err, OperationType.DELETE, txBasePath));
  }
}
