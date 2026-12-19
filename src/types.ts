export type ReceiptCategory =
  | "Meals"
  | "Fuel & Auto"
  | "Travel"
  | "Lodging"
  | "Supplies & Tools"
  | "Office & Utilities"
  | "Other";

export type ParseMethod = "local_pdf" | "local_ocr" | "ai_fallback";

export type IngestionSourceType =
  | "manual_upload"
  | "drive_file"
  | "gmail_attachment"
  | "gmail_html";

export interface WorkspaceSourceMeta {
  sourceType: IngestionSourceType;
  costCenter?: string;
  department?: string;
  submittedBy?: string;
  // Google Drive provenance
  driveFileId?: string;
  driveFolderId?: string;
  driveFolderName?: string;
  driveFileName?: string;
  driveWebViewLink?: string;
  driveCreatedTime?: string;
  driveOwner?: string;
  // Gmail provenance
  gmailMessageId?: string;
  gmailThreadId?: string;
  emailFrom?: string;
  emailSubject?: string;
  emailDate?: string;
  attachmentFilename?: string;
}

export type ReceiptFlagType =
  | "tip_changes_total"
  | "unreadable_field"
  | "foreign_currency"
  | "possible_duplicate"
  | "cross_source_duplicate"
  | "missing_tax_invoice"
  | "low_confidence"
  | "not_a_receipt";

export interface ReceiptFlag {
  type: ReceiptFlagType;
  note: string;
  source?: "model" | "code";
}

export interface ReceiptConfidence {
  merchant: number;
  date: number;
  printed_total: number;
  handwritten_tip: number;
  currency: number;
  tax: number;
}

export interface RawReceiptFromModel {
  photo_index: number;
  box_2d: number[];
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
  tax_id_or_vat?: string | null;
  is_tax_invoice?: boolean | null;
  category: string;
  schedule_c_line?: number | null;
  card_last4: string | null;
  confidence: ReceiptConfidence;
  flags: ReceiptFlag[];
  parse_method?: ParseMethod;
  detected_rotation_deg?: 0 | 90 | 180 | 270;
}

export type VerificationStatus = "verified" | "unverified" | "manual_review";

export type DuplicateClassification =
  | "exact_duplicate"
  | "repeated_ocr_extraction"
  | "subtotal_vs_total"
  | "tip_adjustment"
  | "different_amount_review"
  | "multi_receipt_photo"
  | "separate_purchase";

export type DuplicateResolutionStatus =
  | "confirmed_duplicate"
  | "not_duplicate"
  | "keep_both"
  | "manual_review";

export interface AuditHistoryEntry {
  id: string;
  timestamp: number;
  action: string;
  details: string;
  previous?: Record<string, unknown>;
  next?: Record<string, unknown>;
}

export interface ReceiptRow {
  id: string;
  row: number;
  photo_index: number;
  box_2d: [number, number, number, number]; // [ymin, xmin, ymax, xmax] 0-1000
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
  tax_id_or_vat?: string | null;
  receipt_number?: string | null;
  is_tax_invoice?: boolean | null;
  category: ReceiptCategory;
  schedule_c_line?: number | null;
  card_last4: string | null;
  confidence: ReceiptConfidence;
  flags: ReceiptFlag[];
  duplicate_of?: number | null;
  duplicate_of_id?: string | null;
  duplicate_reason?: string | null;
  duplicate_confidence?: number | null;
  duplicate_classification?: DuplicateClassification | null;
  duplicate_explanation?: string[] | null;
  duplicate_resolution?: DuplicateResolutionStatus | null;
  not_duplicate_of_ids?: string[];
  excluded?: boolean;
  checked?: boolean;
  verified?: boolean | null;
  manual_review_override?: boolean;
  manual_review_reason?: string | null;
  audit_history?: AuditHistoryEntry[];
  user_conversion_rate?: number | null;
  user_conversion_date?: string | null;
  source_meta?: WorkspaceSourceMeta;
  cost_center?: string;
  source_photo_id?: string;
  receipt_index_in_photo?: number;
  parse_method?: ParseMethod;
  updatedAt?: number;
}

export interface ComputedRow extends ReceiptRow {
  code_calculated_total: number;
  tip_mismatch: boolean;
  effective_currency: string;
  is_foreign: boolean;
  converted_main_total: number | null;
  all_flags: ReceiptFlag[];
  needs_check: boolean;
  is_verified: boolean;
  verification_status: VerificationStatus;
  primary_flag_label: string | null;
}

export interface MerchantTileData {
  id: string;
  name: string;
  isForeign: boolean;
  isOtherGroup: boolean;
  currency: string;
  totalCents: number;
  totalAmount: number;
  sharePercent: number;
  receipts: ComputedRow[];
  flaggedCount: number;
}

export type TileColorToken = "blue-900" | "blue-700" | "blue-500" | "white";

export interface PositionedTile extends MerchantTileData {
  x: number; // 0..1 normalised within treemap container
  y: number; // 0..1 normalised within treemap container
  w: number; // 0..1 normalised width
  h: number; // 0..1 normalised height
  colorToken: TileColorToken;
  rank: number;
}

export interface ReconciliationResult {
  reconciles: boolean;
  failureReason: string | null;
  mainCurrency: string;
  mainTotalCents: number;
  mainTotalAmount: number;
  verifiedTotalCents: number;
  verifiedTotalAmount: number;
  verifiedReceiptsCount: number;
  unverifiedTotalCents: number;
  unverifiedTotalAmount: number;
  unverifiedReceiptsCount: number;
  excludedReceiptsCount: number;
  categoryTotalsCents: Record<ReceiptCategory, number>;
  verifiedCategoryTotalsCents: Record<ReceiptCategory, number>;
  sourceCounts: Record<IngestionSourceType, number>;
  crossSourceDuplicatesCount: number;
  missingTaxInvoiceCount: number;
  foreignTotals: Array<{
    currency: string;
    totalCents: number;
    totalAmount: number;
    count: number;
  }>;
  totalPhotos: number;
  totalReceipts: number;
  activeReceiptsCount: number;
  toCheckCount: number;
}

export interface UploadedPhoto {
  id: string;
  globalIndex: number; // 1-based
  file: File;
  name: string;
  displayName: string;
  objectUrl: string;
  base64Data?: string;
  ocrBase64Data?: string;
  ocrRotated90Base64Data?: string;
  likelySideways?: boolean;
  rotation?: number;
  mimeType?: string;
  width?: number;
  height?: number;
  byteSize?: number;
  status: "idle" | "reading" | "done" | "error";
  receiptsCount: number;
  batchId?: number;
  errorText?: string;
  sourceMeta?: WorkspaceSourceMeta;
  updatedAt?: number;
}

export interface PersistedPhotoMeta {
  id: string;
  globalIndex: number;
  name: string;
  displayName: string;
  rotation?: number;
  mimeType?: string;
  width?: number;
  height?: number;
  byteSize?: number;
  status: "idle" | "reading" | "done" | "error";
  receiptsCount: number;
  errorText?: string;
  sourceMeta?: WorkspaceSourceMeta;
  likelySideways?: boolean;
  updatedAt?: number;
}

export type BankTxKind =
  | "expense"
  | "check"
  | "fee"
  | "deposit"
  | "refund"
  | "transfer"
  | "personal";

export interface BankStatementDoc {
  id: string;
  fileName: string;
  bankName: string;
  accountName: string;
  accountNumberLast4: string;
  businessName: string;
  statementStart: string | null; // YYYY-MM-DD
  statementEnd: string | null; // YYYY-MM-DD
  statementYear: string; // YYYY or "Unknown"
  statementMonth: string; // YYYY-MM or "Unknown"
  beginningBalance: number | null;
  endingBalance: number | null;
  summaryDepositsTotal: number | null;
  summaryDepositsCount: number | null;
  summaryWithdrawalsTotal: number | null;
  summaryWithdrawalsCount: number | null;
  extractedDepositsTotal: number;
  extractedDepositsCount: number;
  extractedWithdrawalsTotal: number;
  extractedWithdrawalsCount: number;
  reconciles: boolean;
  reconcileDelta: number;
  pageCount: number;
  txCount: number;
  parseMethod: "local_pdf" | "ai_fallback";
  uploadedAt: number;
  updatedAt: number;
}

export interface BankTransaction {
  id: string;
  statementId: string;
  statementFileName: string;
  pageNumber: number;
  date: string | null; // YYYY-MM-DD
  monthKey: string; // YYYY-MM or "Unknown"
  year: string; // YYYY or "Unknown"
  checkNumber: string | null;
  referenceNumber?: string | null;
  transactionNumber?: string | null;
  rawDescription: string;
  merchant: string;
  amount: number; // Always positive USD amount
  direction: "debit" | "credit";
  kind: BankTxKind;
  category: ReceiptCategory;
  scheduleCLine: number;
  runningBalance: number | null;
  includedInScheduleC: boolean;
  verified: boolean;
  needsReview: boolean;
  reviewReason: string | null;
  matchedReceiptRowId: string | null;
  note: string;
  updatedAt: number;
}

export interface CheckAmountRule {
  id: string;
  amountCents: number; // Exact USD amount in cents (e.g. 85000 for $850.00)
  label: string; // e.g. "Office Rent"
  category: ReceiptCategory;
  scheduleCLine: number; // e.g. 21 for Office Rent/Lease
  includedInScheduleC: boolean;
  matchType: "check_only" | "any_debit";
  updatedAt: number;
}

export interface Contractor1099Expense {
  id: string;
  year: string; // YYYY (e.g. "2021")
  contractorName: string;
  roleOrService: string;
  tinLast4: string; // Last 4 digits only (never store full SSN/EIN)
  amount: number; // Positive USD total paid for that tax year
  scheduleCLine: number; // Default 10 (Contract Labor) or 29 (Wages)
  includedInScheduleC: boolean;
  verified: boolean;
  notes: string;
  updatedAt: number;
}

export interface PersistedSessionState {
  version: number;
  updatedAt: number;
  photos: PersistedPhotoMeta[];
  rows: ReceiptRow[];
  vendorRules: Record<
    string,
    {
      category: ReceiptCategory;
      scheduleCLine?: number;
      vendorName: string;
      updatedAt: number;
    }
  >;
  statements?: BankStatementDoc[];
  bankTransactions?: BankTransaction[];
  checkAmountRules?: CheckAmountRule[];
  contractor1099Expenses?: Contractor1099Expense[];
  deletedPhotoIds?: string[];
  deletedRowIds?: string[];
  deletedStatementIds?: string[];
  deletedBankTxIds?: string[];
  deletedCheckAmountRuleIds?: string[];
  deletedContractor1099Ids?: string[];
}

export interface FailedBatchInfo {
  batchId: number;
  startPhotoIndex: number;
  endPhotoIndex: number;
  photoIds: string[];
  errorMessage: string;
}
