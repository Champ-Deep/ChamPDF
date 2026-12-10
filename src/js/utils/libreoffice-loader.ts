/**
 * LibreOffice WASM Converter Wrapper
 *
 * Uses @matbee/libreoffice-converter package for document conversion.
 * Handles progress tracking and provides simpler API.
 */

import { WorkerBrowserConverter } from '@matbee/libreoffice-converter/browser';
import { withTimeout } from './with-timeout.js';

const LIBREOFFICE_LOCAL_PATH = import.meta.env.BASE_URL + 'libreoffice-wasm/';

export interface LoadProgress {
  phase: 'loading' | 'initializing' | 'converting' | 'complete' | 'ready';
  percent: number;
  message: string;
}

export type ProgressCallback = (progress: LoadProgress) => void;

// Singleton for converter instance
let converterInstance: LibreOfficeConverter | null = null;

const INIT_TIMEOUT_MS = 120_000; // 2 minutes for WASM download + init
// Start-up takes a few seconds once downloaded; a stall is retried once.
const STARTUP_TIMEOUT_MS = 30_000;
const CONVERT_TIMEOUT_MS = 180_000; // 3 minutes per file conversion

const ZIP_FORMATS = [
  'docx',
  'docm',
  'dotx',
  'xlsx',
  'xlsm',
  'pptx',
  'ppsx',
  'potx',
  'odt',
  'ods',
  'odp',
  'odg',
  'ott',
  'ots',
  'otp',
  'pages',
  'numbers',
  'key',
];
const OLE_FORMATS = ['doc', 'xls', 'ppt', 'pps', 'vsd', 'pub', 'wps', 'msg'];

/**
 * Returns a readable reason when the bytes cannot be the document format the
 * extension names (empty file, or not the ZIP or OLE container it needs).
 * Formats without a fixed signature (csv, txt, wpd, ...) only fail when empty.
 */
export function officeContainerProblem(
  name: string,
  bytes: Uint8Array
): string | null {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (bytes.length === 0) return `${name} is empty.`;
  const starts = (sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (ZIP_FORMATS.includes(ext) && !starts([0x50, 0x4b, 0x03, 0x04])) {
    return `${name} is not a valid .${ext} file (it is damaged or a different format).`;
  }
  if (
    OLE_FORMATS.includes(ext) &&
    !starts([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  ) {
    return `${name} is not a valid .${ext} file (it is damaged or a different format).`;
  }
  if (ext === 'rtf' && !starts([0x7b, 0x5c, 0x72, 0x74, 0x66])) {
    return `${name} is not a valid .rtf file.`;
  }
  return null;
}

/**
 * Fetch a pre-gzipped runtime file and return a same-origin blob: URL of the
 * decompressed bytes. The runtime only works if the host sends
 * `Content-Encoding: gzip` for the .gz files (nginx does); Vercel, Vite dev and
 * preview do not, and the WASM init then hangs until the timeout (issue #16).
 * Checking the gzip magic bytes makes it work on any host.
 */
export async function fetchRuntimeAsBlobUrl(
  url: string,
  type: string
): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Could not download ${url} (HTTP ${res.status})`);
  }
  let blob = await res.blob();
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) {
    const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
    blob = await new Response(stream).blob();
  }
  return URL.createObjectURL(new Blob([blob], { type }));
}

export class LibreOfficeConverter {
  private converter: WorkerBrowserConverter | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private initError: Error | null = null;
  private basePath: string;

  constructor(basePath?: string) {
    this.basePath = basePath || LIBREOFFICE_LOCAL_PATH;
  }

  async initialize(onProgress?: ProgressCallback): Promise<void> {
    if (this.initialized) return;

    // If a previous attempt failed, let the caller know immediately.
    if (this.initError) {
      throw this.initError;
    }

    // If another call is already initializing, piggy-back on its promise.
    if (this.initPromise) {
      await this.initPromise;
      if (this.initError) throw this.initError;
      return;
    }

    this.initPromise = this._doInitialize(onProgress).catch(async (err) => {
      // shortcut: about 1 in 15 fresh loads stalls inside soffice's own VCL
      // start-up (after "no OpenSSL CA certificate bundle found", in the
      // worker), so one retry with a new worker clears it. Root cause is in
      // the vendored runtime; drop the retry once it is fixed upstream.
      if (!String(err).includes('LibreOffice initialization timed out')) {
        throw err;
      }
      console.warn('[LibreOffice] Start-up stalled, retrying once');
      await this.converter?.destroy().catch(() => {});
      this.converter = null;
      return this._doInitialize(onProgress);
    });

    try {
      await this.initPromise;
    } catch (err) {
      this.initError = err instanceof Error ? err : new Error(String(err));
      throw this.initError;
    } finally {
      this.initPromise = null;
    }
  }

  private async _doInitialize(onProgress?: ProgressCallback): Promise<void> {
    let progressCallback = onProgress;

    progressCallback?.({
      phase: 'loading',
      percent: 0,
      message: 'Loading conversion engine...',
    });

    // Capture async errors emitted through the onError callback so we can
    // surface them to the caller rather than silently swallowing them.
    let rejectOnError: ((err: Error) => void) | null = null;
    const asyncErrorPromise = new Promise<never>((_, reject) => {
      rejectOnError = reject;
    });

    progressCallback?.({
      phase: 'loading',
      percent: 5,
      message:
        'Downloading conversion engine (about 80 MB, first time only)...',
    });
    const [sofficeWasm, sofficeData] = await withTimeout(
      Promise.all([
        fetchRuntimeAsBlobUrl(
          `${this.basePath}soffice.wasm.gz`,
          'application/wasm'
        ),
        fetchRuntimeAsBlobUrl(
          `${this.basePath}soffice.data.gz`,
          'application/octet-stream'
        ),
      ]),
      INIT_TIMEOUT_MS,
      'Conversion engine download'
    );

    this.converter = new WorkerBrowserConverter({
      sofficeJs: `${this.basePath}soffice.js`,
      sofficeWasm,
      sofficeData,
      sofficeWorkerJs: `${this.basePath}soffice.worker.js`,
      browserWorkerJs: `${this.basePath}browser.worker.global.js`,
      verbose: false,
      onProgress: (info: {
        phase: string;
        percent: number;
        message: string;
      }) => {
        if (progressCallback && !this.initialized) {
          const simplifiedMessage = `Loading conversion engine (${Math.round(info.percent)}%)...`;
          progressCallback({
            phase: info.phase as LoadProgress['phase'],
            percent: info.percent,
            message: simplifiedMessage,
          });
        }
      },
      onReady: () => {
        console.log('[LibreOffice] Ready!');
      },
      onError: (error: Error) => {
        console.error('[LibreOffice] Error:', error);
        rejectOnError?.(error);
      },
    });

    // Race: initialization vs async error vs hard timeout.
    try {
      await withTimeout(
        Promise.race([this.converter.initialize(), asyncErrorPromise]),
        STARTUP_TIMEOUT_MS,
        'LibreOffice initialization'
      );
    } finally {
      // The worker has its own copy once start-up ends; free the ~80 MB.
      URL.revokeObjectURL(sofficeWasm);
      URL.revokeObjectURL(sofficeData);
    }

    this.initialized = true;

    progressCallback?.({
      phase: 'ready',
      percent: 100,
      message: 'Conversion engine ready!',
    });
    progressCallback = undefined;
  }

  isReady(): boolean {
    return this.initialized && this.converter !== null;
  }

  async convertToPdf(file: File): Promise<Blob> {
    if (!this.converter || !this.initialized) {
      throw new Error('Converter not initialized. Call initialize() first.');
    }

    console.log(`[LibreOffice] Converting ${file.name} to PDF...`);
    console.log(
      `[LibreOffice] File type: ${file.type}, Size: ${file.size} bytes`
    );

    const arrayBuffer = await file.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);
    // A broken file can stall LibreOffice until the convert timeout.
    const invalid = officeContainerProblem(file.name, uint8Array);
    if (invalid) throw new Error(invalid);

    try {
      console.log(`[LibreOffice] File loaded, ${uint8Array.length} bytes`);

      const startTime = Date.now();

      // Detect input format - critical for CSV to apply import filters
      const ext = file.name.split('.').pop()?.toLowerCase() || '';
      console.log(`[LibreOffice] Detected format from extension: ${ext}`);

      const result = await withTimeout(
        this.converter.convert(
          uint8Array,
          {
            outputFormat: 'pdf',
            inputFormat: ext as any,
          },
          file.name
        ),
        CONVERT_TIMEOUT_MS,
        `Conversion of ${file.name}`
      );

      const duration = Date.now() - startTime;
      console.log(
        `[LibreOffice] Conversion complete! Duration: ${duration}ms, Size: ${result.data.length} bytes`
      );

      // Create a copy to avoid SharedArrayBuffer type issues
      const data = new Uint8Array(result.data);
      return new Blob([data], { type: result.mimeType });
    } catch (error) {
      console.error(`[LibreOffice] Conversion FAILED for ${file.name}:`, error);
      throw error;
    }
  }

  async wordToPdf(file: File): Promise<Blob> {
    return this.convertToPdf(file);
  }

  async pptToPdf(file: File): Promise<Blob> {
    return this.convertToPdf(file);
  }

  async excelToPdf(file: File): Promise<Blob> {
    return this.convertToPdf(file);
  }

  // There is deliberately no pdfToDocx here: LibreOffice imports a PDF as a
  // *Draw* document, and Draw has no word-processing export filter, so the
  // converter rejects pdf→docx outright ("PDF files are imported as Draw
  // documents and cannot be exported to Office formats"). PDF→Word lives in
  // utils/pdf-to-docx.ts, which writes WordprocessingML from MuPDF's text layout.

  async destroy(): Promise<void> {
    if (this.converter) {
      await this.converter.destroy();
    }
    this.converter = null;
    this.initialized = false;
  }
}

export function getLibreOfficeConverter(
  basePath?: string
): LibreOfficeConverter {
  if (!converterInstance) {
    converterInstance = new LibreOfficeConverter(basePath);
  }
  return converterInstance;
}
