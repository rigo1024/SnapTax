import type { UploadedPhoto } from "../types";

const MAX_DIMENSION = 1400;
const JPEG_QUALITY = 0.80;
const MAX_BATCH_BYTES = 18 * 1024 * 1024; // 18 MB threshold (under 20 MB inline cap)

// Deduplicate in-flight browser image processing so eager background shrinking
// and immediate "visualise" clicks never decode the same file twice.
const inFlightProcessing = new Map<string, Promise<UploadedPhoto>>();

export function stripFileExtension(filename: string): string {
  return filename.replace(/\.[^/.]+$/, "");
}

const SUPPORTED_RECEIPT_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "jfif",
  "png",
  "webp",
  "heic",
  "heif",
  "gif",
  "bmp",
  "tif",
  "tiff",
  "avif",
  "pdf",
]);

export function inferMimeTypeFromFile(file: File): string {
  const rawType = (file.type || "").toLowerCase().trim();
  if (
    rawType &&
    rawType !== "application/octet-stream" &&
    (rawType.startsWith("image/") || rawType === "application/pdf")
  ) {
    return rawType === "image/jpg" ? "image/jpeg" : rawType;
  }

  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  switch (ext) {
    case "jpg":
    case "jpeg":
    case "jfif":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    case "tif":
    case "tiff":
      return "image/tiff";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    case "pdf":
      return "application/pdf";
    default:
      return "image/jpeg";
  }
}

export function isPdfFile(file: File): boolean {
  const type = (file.type || "").toLowerCase();
  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  return type === "application/pdf" || ext === "pdf";
}

export function isSupportedImageFile(file: File): boolean {
  const type = (file.type || "").toLowerCase().trim();
  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  return (
    (type.startsWith("image/") && type !== "image/svg+xml") ||
    type === "application/pdf" ||
    SUPPORTED_RECEIPT_EXTENSIONS.has(ext)
  );
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === "string") {
        const commaIdx = reader.result.indexOf(",");
        resolve(commaIdx !== -1 ? reader.result.slice(commaIdx + 1) : reader.result);
      } else {
        reject(new Error("Failed to read file as base64 data URL"));
      }
    };
    reader.onerror = () => reject(new Error("FileReader error while reading receipt file"));
    reader.readAsDataURL(blob);
  });
}

async function ensureBrowserDecodableBlob(file: File): Promise<Blob> {
  const type = (file.type || "").toLowerCase();
  const ext = file.name.split(".").pop()?.toLowerCase() || "";
  if (
    type === "image/heic" ||
    type === "image/heif" ||
    ext === "heic" ||
    ext === "heif"
  ) {
    // @ts-ignore - heic2any ships without TypeScript .d.ts declarations
    const heicMod = (await import("heic2any")) as {
      default?: (opts: {
        blob: Blob;
        toType: string;
        quality: number;
      }) => Promise<Blob | Blob[]>;
    };
    const heic2any =
      heicMod.default ||
      (heicMod as unknown as (opts: {
        blob: Blob;
        toType: string;
        quality: number;
      }) => Promise<Blob | Blob[]>);
    const converted = await heic2any({
      blob: file,
      toType: "image/jpeg",
      quality: JPEG_QUALITY,
    });
    return Array.isArray(converted) ? converted[0] : converted;
  }
  return file;
}

function canvasToBase64Jpeg(
  canvas: HTMLCanvasElement,
  quality: number
): Promise<{ dataUrl: string; base64Data: string }> {
  return new Promise((resolve) => {
    const finish = (dataUrl: string) => {
      resolve({ dataUrl, base64Data: dataUrl.split(",")[1] || "" });
    };
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            finish(canvas.toDataURL("image/jpeg", quality));
            return;
          }
          const reader = new FileReader();
          reader.onloadend = () => {
            if (typeof reader.result === "string") {
              finish(reader.result);
            } else {
              finish(canvas.toDataURL("image/jpeg", quality));
            }
          };
          reader.onerror = () =>
            finish(canvas.toDataURL("image/jpeg", quality));
          reader.readAsDataURL(blob);
        },
        "image/jpeg",
        quality
      );
    } else {
      finish(canvas.toDataURL("image/jpeg", quality));
    }
  });
}

/**
 * Detects whether text lines run vertically (sideways 90°/270° photo) by comparing
 * horizontal band ink transitions vs vertical band ink transitions in the receipt interior.
 */
function detectLikelySideways(stretched: Uint8Array, w: number, h: number): boolean {
  if (w < 64 || h < 64) return false;
  const xStart = Math.floor(w * 0.08);
  const xEnd = Math.ceil(w * 0.92);
  const yStart = Math.floor(h * 0.08);
  const yEnd = Math.ceil(h * 0.92);
  const innerW = Math.max(1, xEnd - xStart);
  const innerH = Math.max(1, yEnd - yStart);

  const bands = 72;
  const rowDensity = new Float32Array(bands);
  const colDensity = new Float32Array(bands);
  const rowCounts = new Uint32Array(bands);
  const colCounts = new Uint32Array(bands);

  const stepX = Math.max(1, Math.floor(innerW / 240));
  const stepY = Math.max(1, Math.floor(innerH / 240));

  for (let y = yStart; y < yEnd; y += stepY) {
    const rb = Math.min(bands - 1, Math.floor(((y - yStart) * bands) / innerH));
    const rowOff = y * w;
    for (let x = xStart; x < xEnd; x += stepX) {
      const cb = Math.min(bands - 1, Math.floor(((x - xStart) * bands) / innerW));
      const isInk = stretched[rowOff + x] < 180 ? 1 : 0;
      rowDensity[rb] += isInk;
      rowCounts[rb]++;
      colDensity[cb] += isInk;
      colCounts[cb]++;
    }
  }

  for (let i = 0; i < bands; i++) {
    if (rowCounts[i] > 0) rowDensity[i] /= rowCounts[i];
    if (colCounts[i] > 0) colDensity[i] /= colCounts[i];
  }

  let rowDiff = 0;
  let colDiff = 0;
  for (let i = 1; i < bands; i++) {
    rowDiff += Math.abs(rowDensity[i] - rowDensity[i - 1]);
    colDiff += Math.abs(colDensity[i] - colDensity[i - 1]);
  }

  if (colDiff > rowDiff * 1.12) return true;
  if (w > h * 1.2 && colDiff > rowDiff * 0.92) return true;
  return false;
}

/**
 * Generates a high-contrast, shadow-removed, sharpened grayscale copy specifically
 * engineered for Tesseract OCR on faded thermal receipts and uneven phone lighting,
 * along with a non-cropped 90° clockwise rotated copy so sideways receipts OCR cleanly.
 */
async function generateOcrEnhancedBase64(
  img: HTMLImageElement,
  origW: number,
  origH: number
): Promise<{
  ocrBase64Data?: string;
  ocrRotated90Base64Data?: string;
  likelySideways: boolean;
}> {
  try {
    const OCR_MAX_SIDE = 2000;
    const OCR_MIN_WIDTH = 1500;

    let scale = 1;
    const maxSide = Math.max(origW, origH);
    if (maxSide > OCR_MAX_SIDE) {
      scale = OCR_MAX_SIDE / maxSide;
    } else if (origW < OCR_MIN_WIDTH) {
      // Gently upscale small receipt photos so small thermal font glyphs have enough pixels
      scale = Math.min(2, OCR_MIN_WIDTH / origW, OCR_MAX_SIDE / maxSide);
    }

    const w = Math.max(1, Math.round(origW * scale));
    const h = Math.max(1, Math.round(origH * scale));

    const ocrCanvas = document.createElement("canvas");
    ocrCanvas.width = w;
    ocrCanvas.height = h;
    const ctx = ocrCanvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return { likelySideways: origW > origH * 1.25 };

    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, w, h);

    const imageData = ctx.getImageData(0, 0, w, h);
    const data = imageData.data;
    const pixelCount = w * h;

    // 1. Convert to perceptual luminance grayscale
    const lum = new Uint8Array(pixelCount);
    for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
      lum[i] = Math.round(
        0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]
      );
    }

    // 2. Local background illumination estimation (removes phone shadows & warm lighting)
    const blockSize = Math.max(32, Math.round(Math.min(w, h) / 18));
    const cols = Math.max(1, Math.ceil(w / blockSize));
    const rows = Math.max(1, Math.ceil(h / blockSize));
    const bgGrid = new Float32Array(cols * rows);
    const blockHist = new Uint32Array(256);

    for (let by = 0; by < rows; by++) {
      const y0 = by * blockSize;
      const y1 = Math.min(h, y0 + blockSize);
      for (let bx = 0; bx < cols; bx++) {
        const x0 = bx * blockSize;
        const x1 = Math.min(w, x0 + blockSize);
        blockHist.fill(0);
        let samples = 0;
        for (let y = y0; y < y1; y += 2) {
          const rowOff = y * w;
          for (let x = x0; x < x1; x += 2) {
            blockHist[lum[rowOff + x]]++;
            samples++;
          }
        }
        // 90th percentile brightness in this block approximates local paper white
        const target = Math.max(1, Math.floor(samples * 0.9));
        let acc = 0;
        let p90 = 230;
        for (let v = 0; v < 256; v++) {
          acc += blockHist[v];
          if (acc >= target) {
            p90 = v;
            break;
          }
        }
        bgGrid[by * cols + bx] = Math.max(40, p90);
      }
    }

    // 3. Bilinear illumination division + global histogram for adaptive contrast stretch
    const norm = new Uint8Array(pixelCount);
    const globalHist = new Uint32Array(256);

    for (let y = 0; y < h; y++) {
      const fy = (y + 0.5) / blockSize - 0.5;
      const by0 = Math.max(0, Math.min(rows - 1, Math.floor(fy)));
      const by1 = Math.max(0, Math.min(rows - 1, by0 + 1));
      const wy = Math.max(0, Math.min(1, fy - by0));
      const rowOff = y * w;
      const bgRow0 = by0 * cols;
      const bgRow1 = by1 * cols;

      for (let x = 0; x < w; x++) {
        const fx = (x + 0.5) / blockSize - 0.5;
        const bx0 = Math.max(0, Math.min(cols - 1, Math.floor(fx)));
        const bx1 = Math.max(0, Math.min(cols - 1, bx0 + 1));
        const wx = Math.max(0, Math.min(1, fx - bx0));

        const topBg =
          bgGrid[bgRow0 + bx0] * (1 - wx) + bgGrid[bgRow0 + bx1] * wx;
        const botBg =
          bgGrid[bgRow1 + bx0] * (1 - wx) + bgGrid[bgRow1 + bx1] * wx;
        const localBg = topBg * (1 - wy) + botBg * wy;

        const idx = rowOff + x;
        const divided = Math.min(
          255,
          Math.round((lum[idx] / Math.max(localBg, 40)) * 250)
        );
        norm[idx] = divided;
        globalHist[divided]++;
      }
    }

    // Find 1.5th percentile (ink black) and 86th percentile (paper white)
    let lowTarget = Math.floor(pixelCount * 0.015);
    let highTarget = Math.floor(pixelCount * 0.86);
    let acc = 0;
    let pLow = 35;
    let pHigh = 240;
    let foundLow = false;
    for (let v = 0; v < 256; v++) {
      acc += globalHist[v];
      if (!foundLow && acc >= lowTarget) {
        pLow = v;
        foundLow = true;
      }
      if (acc >= highTarget) {
        pHigh = v;
        break;
      }
    }
    if (pHigh - pLow < 32) {
      pLow = Math.max(0, pHigh - 60);
    }
    const invRange = 1 / Math.max(1, pHigh - pLow);

    // Precompute stretch + mild ink-darkening LUT
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
      const t = Math.max(0, Math.min(1, (v - pLow) * invRange));
      // Slight gamma > 1 darkens faint gray thermal ink without crushing thin strokes
      lut[v] = Math.round(Math.pow(t, 1.15) * 255);
    }

    const stretched = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
      stretched[i] = lut[norm[i]];
    }

    // 4. Subtle 4-neighbor sharpening pass to crisp slightly soft phone focus
    for (let y = 0; y < h; y++) {
      const rowOff = y * w;
      const isEdgeY = y === 0 || y === h - 1;
      for (let x = 0; x < w; x++) {
        const idx = rowOff + x;
        let outVal = stretched[idx];
        if (!isEdgeY && x > 0 && x < w - 1) {
          const sharp =
            1.48 * stretched[idx] -
            0.12 *
              (stretched[idx - 1] +
                stretched[idx + 1] +
                stretched[idx - w] +
                stretched[idx + w]);
          outVal = sharp < 0 ? 0 : sharp > 255 ? 255 : Math.round(sharp);
        }
        const p = idx * 4;
        data[p] = outVal;
        data[p + 1] = outVal;
        data[p + 2] = outVal;
        data[p + 3] = 255;
      }
    }

    const likelySideways = detectLikelySideways(stretched, w, h);

    ctx.putImageData(imageData, 0, 0);

    // Prepare 90° CW rotated canvas copy so server OCR can read sideways receipts with ZERO cropping
    let rot90Promise: Promise<{ dataUrl: string; base64Data: string }> | null =
      null;
    try {
      const rotCanvas = document.createElement("canvas");
      rotCanvas.width = h;
      rotCanvas.height = w;
      const rotCtx = rotCanvas.getContext("2d");
      if (rotCtx) {
        rotCtx.fillStyle = "#FFFFFF";
        rotCtx.fillRect(0, 0, h, w);
        rotCtx.translate(h, 0);
        rotCtx.rotate(Math.PI / 2);
        rotCtx.drawImage(ocrCanvas, 0, 0);
        rot90Promise = canvasToBase64Jpeg(rotCanvas, 0.88);
      }
    } catch {
      rot90Promise = null;
    }

    const [{ base64Data }, rotResult] = await Promise.all([
      canvasToBase64Jpeg(ocrCanvas, 0.92),
      rot90Promise ?? Promise.resolve({ dataUrl: "", base64Data: "" }),
    ]);

    return {
      ocrBase64Data: base64Data || undefined,
      ocrRotated90Base64Data: rotResult.base64Data || undefined,
      likelySideways,
    };
  } catch {
    return { likelySideways: origW > origH * 1.25 };
  }
}

/**
 * Shrinks image in the browser so longest side <= 1400px, JPEG quality 0.80,
 * and generates a shadow-removed high-contrast copy for super-smart local OCR.
 * Drawing to <canvas> also strips all EXIF location / camera metadata.
 * For PDF receipts (application/pdf), preserves native PDF bytes.
 */
export async function processPhotoInBrowser(
  photo: UploadedPhoto,
  options?: { skipOcrEnhancement?: boolean }
): Promise<UploadedPhoto> {
  if (photo.base64Data && photo.width && photo.height) {
    return photo;
  }

  const existingPromise = inFlightProcessing.get(photo.id);
  if (existingPromise) {
    const processed = await existingPromise;
    return {
      ...processed,
      globalIndex: photo.globalIndex,
      status: photo.status,
      receiptsCount: photo.receiptsCount,
      errorText: photo.errorText,
    };
  }

  const task = (async (): Promise<UploadedPhoto> => {
    if (photo.base64Data && photo.file.size === 0) {
      return photo;
    }

    let sourceFile = photo.file;
    if (sourceFile.size === 0 && photo.objectUrl) {
      const resp = await fetch(photo.objectUrl);
      if (resp.ok) {
        const fetchedBlob = await resp.blob();
        sourceFile = new File([fetchedBlob], photo.name, {
          type: fetchedBlob.type || photo.mimeType || "image/jpeg",
        });
      } else {
        throw new Error(
          `Receipt image for ${photo.displayName} is unavailable on server — re-upload to re-parse`
        );
      }
    }
    if (sourceFile.size === 0) {
      throw new Error(`No image data found for ${photo.displayName}`);
    }

    // Handle PDF receipts directly for local PDF text / embedded scan extraction
    if (isPdfFile(sourceFile)) {
      const base64Data = await readBlobAsBase64(sourceFile);
      const byteSize =
        sourceFile.size || Math.ceil((base64Data.length * 3) / 4);
      return {
        ...photo,
        base64Data,
        mimeType: "application/pdf",
        width: 1000,
        height: 1300,
        byteSize,
      };
    }

    const decodableBlob = await ensureBrowserDecodableBlob(sourceFile);
    const bitmapUrl = URL.createObjectURL(decodableBlob);

    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () =>
          reject(new Error(`Failed to decode image ${photo.name}`));
        el.src = bitmapUrl;
      });

      const origW = img.naturalWidth || img.width || 1000;
      const origH = img.naturalHeight || img.height || 1000;

      let targetW = origW;
      let targetH = origH;

      if (origW > MAX_DIMENSION || origH > MAX_DIMENSION) {
        if (origW >= origH) {
          targetW = MAX_DIMENSION;
          targetH = Math.max(1, Math.round((origH * MAX_DIMENSION) / origW));
        } else {
          targetH = MAX_DIMENSION;
          targetW = Math.max(1, Math.round((origW * MAX_DIMENSION) / origH));
        }
      }

      const canvas = document.createElement("canvas");
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Canvas 2D context unavailable");
      }

      // Fill white background in case of transparent PNG/WebP
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);

      // Export clean display/AI copy and shadow-removed OCR copy (+90° CW uncropped copy) in parallel
      const [{ dataUrl, base64Data }, ocrResult] = await Promise.all([
        canvasToBase64Jpeg(canvas, JPEG_QUALITY),
        options?.skipOcrEnhancement
          ? Promise.resolve({
              ocrBase64Data: undefined,
              ocrRotated90Base64Data: undefined,
              likelySideways: origW > origH * 1.25,
            })
          : generateOcrEnhancedBase64(img, origW, origH),
      ]);
      const byteSize = Math.ceil((base64Data.length * 3) / 4);

      // If the original file was HEIC, update objectUrl so the browser can render it in Proof view
      const ext = sourceFile.name.split(".").pop()?.toLowerCase() || "";
      let displayObjectUrl = photo.objectUrl;
      if (ext === "heic" || ext === "heif") {
        if (photo.objectUrl.startsWith("blob:")) {
          URL.revokeObjectURL(photo.objectUrl);
        }
        displayObjectUrl = dataUrl;
      }

      return {
        ...photo,
        objectUrl: displayObjectUrl,
        base64Data,
        ocrBase64Data: ocrResult.ocrBase64Data,
        ocrRotated90Base64Data: ocrResult.ocrRotated90Base64Data,
        likelySideways: ocrResult.likelySideways,
        mimeType: "image/jpeg",
        width: targetW,
        height: targetH,
        byteSize,
      };
    } catch (err) {
      // Fallback: if browser Image decode failed on a non-empty file within size limits,
      // pass raw bytes with inferred MIME type to Gemini rather than dropping the file.
      if (sourceFile.size > 0 && sourceFile.size <= MAX_BATCH_BYTES) {
        const base64Data = await readBlobAsBase64(sourceFile);
        const inferredMime = inferMimeTypeFromFile(sourceFile);
        return {
          ...photo,
          base64Data,
          mimeType: inferredMime,
          width: 1000,
          height: 1300,
          byteSize: sourceFile.size,
        };
      }
      throw err;
    } finally {
      URL.revokeObjectURL(bitmapUrl);
    }
  })();

  inFlightProcessing.set(photo.id, task);
  try {
    return await task;
  } finally {
    inFlightProcessing.delete(photo.id);
  }
}

/**
 * Processes multiple photos concurrently with a worker pool (default concurrency = 4)
 * so large piles shrink in parallel without blocking the main thread.
 */
export async function processPhotosConcurrently(
  photos: UploadedPhoto[],
  concurrency = 4,
  onPhotoReady?: (processed: UploadedPhoto) => void
): Promise<UploadedPhoto[]> {
  const results: UploadedPhoto[] = new Array(photos.length);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < photos.length) {
      const idx = nextIdx++;
      const processed = await processPhotoInBrowser(photos[idx]);
      results[idx] = processed;
      if (onPhotoReady) {
        onPhotoReady(processed);
      }
    }
  };

  const workers = Array.from(
    { length: Math.min(concurrency, photos.length) },
    () => worker()
  );
  await Promise.all(workers);
  return results;
}

/**
 * Groups processed photos into batches of up to 10 photos and < 18MB payload size (B2).
 * Balances across 3 parallel workers so a 24-photo pile runs in 3 concurrent batches of 8.
 */
export function buildPhotoBatches(
  photos: UploadedPhoto[],
  maxPhotosPerBatch = 3
): UploadedPhoto[][] {
  const batches: UploadedPhoto[][] = [];
  let currentBatch: UploadedPhoto[] = [];
  let currentBytes = 0;
  const maxBatchPhotos = Math.max(1, Math.min(maxPhotosPerBatch, 8));

  for (const photo of photos) {
    const photoPayloadBytes =
      (photo.base64Data?.length || 0) +
      (photo.ocrBase64Data?.length || 0) +
      (photo.ocrRotated90Base64Data?.length || 0) +
      512;

    if (
      currentBatch.length > 0 &&
      (currentBatch.length >= maxBatchPhotos ||
        currentBytes + photoPayloadBytes > MAX_BATCH_BYTES)
    ) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBytes = 0;
    }

    currentBatch.push(photo);
    currentBytes += photoPayloadBytes;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return batches;
}

/**
 * Transforms normalized [ymin, xmin, ymax, xmax] (0..1000) when an image is rotated CW.
 */
export function rotateBox2dCW(
  box: number[],
  degCW: 0 | 90 | 180 | 270
): [number, number, number, number] {
  const ymin = Number.isFinite(Number(box[0])) ? Number(box[0]) : 25;
  const xmin = Number.isFinite(Number(box[1])) ? Number(box[1]) : 25;
  const ymax = Number.isFinite(Number(box[2])) ? Number(box[2]) : 975;
  const xmax = Number.isFinite(Number(box[3])) ? Number(box[3]) : 975;
  if (degCW === 90) {
    return [xmin, 1000 - ymax, xmax, 1000 - ymin];
  }
  if (degCW === 180) {
    return [1000 - ymax, 1000 - xmax, 1000 - ymin, 1000 - xmin];
  }
  if (degCW === 270) {
    return [1000 - xmax, ymin, 1000 - xmin, ymax];
  }
  return [ymin, xmin, ymax, xmax];
}

async function loadImageElementForCanvas(photo: UploadedPhoto): Promise<HTMLImageElement> {
  const candidates: string[] = [];
  if (photo.objectUrl) candidates.push(photo.objectUrl);
  if (photo.base64Data) {
    candidates.push(
      `data:${photo.mimeType || "image/jpeg"};base64,${photo.base64Data}`
    );
  }
  let lastError: Error | null = null;
  for (const src of candidates) {
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Could not load photo for canvas transform"));
        el.src = src;
      });
      return img;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastError || new Error("No readable image source for photo");
}

/**
 * Remaps a normalized [ymin, xmin, ymax, xmax] box (0..1000) into a newly cropped
 * and optionally clockwise-rotated image coordinate space.
 */
export function remapBoxAfterCrop(
  box: number[],
  cropBox: [number, number, number, number],
  degCW: 0 | 90 | 180 | 270 = 0
): [number, number, number, number] {
  const [cymin, cxmin, cymax, cxmax] = cropBox;
  const cw = Math.max(1, cxmax - cxmin);
  const ch = Math.max(1, cymax - cymin);

  const oymin = Number.isFinite(Number(box[0])) ? Number(box[0]) : 0;
  const oxmin = Number.isFinite(Number(box[1])) ? Number(box[1]) : 0;
  const oymax = Number.isFinite(Number(box[2])) ? Number(box[2]) : 1000;
  const oxmax = Number.isFinite(Number(box[3])) ? Number(box[3]) : 1000;

  const clamp = (v: number) => Math.max(0, Math.min(1000, Math.round(v)));
  const nymin = clamp(((oymin - cymin) / ch) * 1000);
  const nxmin = clamp(((oxmin - cxmin) / cw) * 1000);
  const nymax = clamp(((oymax - cymin) / ch) * 1000);
  const nxmax = clamp(((oxmax - cxmin) / cw) * 1000);

  const remapped: [number, number, number, number] =
    nymax - nymin < 20 || nxmax - nxmin < 20
      ? [0, 0, 1000, 1000]
      : [nymin, nxmin, nymax, nxmax];

  return rotateBox2dCW(remapped, degCW);
}

/**
 * Permanently crops a photo to the selected normalized box_2d [ymin, xmin, ymax, xmax] (0..1000)
 * in the source image's orientation, and optionally bakes a clockwise rotation (0/90/180/270)
 * in a single canvas pass so everything outside the selection is removed cleanly.
 */
export async function cropAndRotatePhoto(
  photo: UploadedPhoto,
  cropBox?: [number, number, number, number] | null,
  degCW: 0 | 90 | 180 | 270 = 0
): Promise<UploadedPhoto> {
  if (
    photo.mimeType === "application/pdf" ||
    photo.name.toLowerCase().endsWith(".pdf")
  ) {
    return photo;
  }

  const img = await loadImageElementForCanvas(photo);
  const w = img.naturalWidth || img.width || photo.width || 1000;
  const h = img.naturalHeight || img.height || photo.height || 1000;

  let sx = 0;
  let sy = 0;
  let sw = w;
  let sh = h;

  if (cropBox && cropBox.length === 4) {
    const [rawYmin, rawXmin, rawYmax, rawXmax] = cropBox;
    const ymin = Math.max(0, Math.min(999, Number(rawYmin) || 0));
    const xmin = Math.max(0, Math.min(999, Number(rawXmin) || 0));
    const ymax = Math.max(ymin + 1, Math.min(1000, Number(rawYmax) || 1000));
    const xmax = Math.max(xmin + 1, Math.min(1000, Number(rawXmax) || 1000));

    sx = Math.max(0, Math.min(w - 1, Math.round((xmin / 1000) * w)));
    sy = Math.max(0, Math.min(h - 1, Math.round((ymin / 1000) * h)));
    const ex = Math.max(sx + 1, Math.min(w, Math.round((xmax / 1000) * w)));
    const ey = Math.max(sy + 1, Math.min(h, Math.round((ymax / 1000) * h)));
    sw = Math.max(1, ex - sx);
    sh = Math.max(1, ey - sy);
  }

  const swap = degCW === 90 || degCW === 270;
  const outW = swap ? sh : sw;
  const outH = swap ? sw : sh;

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return photo;

  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, outW, outH);
  ctx.save();
  if (degCW === 90) {
    ctx.translate(outW, 0);
    ctx.rotate(Math.PI / 2);
  } else if (degCW === 180) {
    ctx.translate(outW, outH);
    ctx.rotate(Math.PI);
  } else if (degCW === 270) {
    ctx.translate(0, outH);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  ctx.restore();

  const blob: Blob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error("Canvas toBlob failed during crop/rotation"));
      },
      "image/jpeg",
      0.88
    );
  });

  const nextObjectUrl = URL.createObjectURL(blob);
  const nextBase64 = await readBlobAsBase64(blob);

  return {
    ...photo,
    objectUrl: nextObjectUrl,
    base64Data: nextBase64,
    mimeType: "image/jpeg",
    width: outW,
    height: outH,
    rotation: 0,
    byteSize: Math.ceil((nextBase64.length * 3) / 4),
  };
}

/**
 * Bakes an upright clockwise rotation (90°, 180°, or 270°) into the photo's display canvas
 * so gallery thumbnails, previews, and ProofPanel all display upright cleanly with no clipping.
 */
export async function bakePhotoRotationUpright(
  photo: UploadedPhoto,
  degCW: 90 | 180 | 270
): Promise<UploadedPhoto> {
  return cropAndRotatePhoto(photo, null, degCW);
}
