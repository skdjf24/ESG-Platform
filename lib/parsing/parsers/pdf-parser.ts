import { stableHash } from "@/lib/parsing/candidate-utils";
import { MAX_PDF_PAGES, validateFileHeader, validateUploadMetadata } from "@/lib/parsing/security";
import type { DocumentParser, ParsedBlock, ParsedDocument } from "@/lib/types/parsing";
import type { PDFDocumentLoadingTask, PDFPageProxy } from "pdfjs-dist";

const PDF_PAGE_BATCH = 8;
const MAX_PDF_PAGE_ITEMS = 32_768;
const MAX_PDF_PAGE_TEXT = 192_000;
const MAX_PDF_TEXT = 6_000_000;
const MAX_PDF_RANGE_BYTES = 32 * 1024 * 1024;

interface PdfTextItem {
  str: string;
  transform?: number[];
  hasEOL?: boolean;
}

function isPdfTextItem(value: unknown): value is PdfTextItem {
  return value !== null && typeof value === "object" && "str" in value && typeof (value as PdfTextItem).str === "string";
}

function pageText(textItems: PdfTextItem[]) {
  const lines: string[] = [];
  let line = "";
  let previousY: number | undefined;
  for (const item of textItems) {
    const y = item.transform?.[5];
    const startsNewLine = previousY !== undefined && y !== undefined && Math.abs(y - previousY) > 2;
    if (startsNewLine && line.trim()) {
      lines.push(line.trim());
      line = "";
    }
    line += `${line && !line.endsWith(" ") ? " " : ""}${item.str}`;
    if (item.hasEOL && line.trim()) {
      lines.push(line.trim());
      line = "";
    }
    if (y !== undefined) previousY = y;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

async function readPageText(page: PDFPageProxy, signal?: AbortSignal) {
  const reader = page.streamTextContent().getReader();
  const items: PdfTextItem[] = [];
  let length = 0;
  let done = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        return pageText(items);
      }
      for (const item of chunk.value.items) {
        if (!isPdfTextItem(item)) continue;
        length += item.str.length;
        if (items.length >= MAX_PDF_PAGE_ITEMS || length > MAX_PDF_PAGE_TEXT) {
          throw new Error("PDF 单页文本超出浏览器解析能力，请按页拆分或简化文件后再试。");
        }
        items.push(item);
      }
    }
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class PdfParser implements DocumentParser {
  readonly type = "pdf" as const;
  readonly version = "pdfjs-4.10.38/text-1";

  supports(file: { name: string }) {
    return file.name.toLowerCase().endsWith(".pdf");
  }

  async parse(file: Parameters<DocumentParser["parse"]>[0], options: Parameters<DocumentParser["parse"]>[1]) {
    validateUploadMetadata(file.name, file.mimeType, file.size, ["pdf"]);
    await validateFileHeader(file.blob, "pdf");
    options.signal?.throwIfAborted();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    options.signal?.throwIfAborted();
    const controller = new AbortController();
    const { signal } = controller;
    let closed = false;
    class BlobRange extends pdfjs.PDFDataRangeTransport {
      requestDataRange(begin: number, end: number) {
        if (end - begin > MAX_PDF_RANGE_BYTES) {
          controller.abort(new Error("PDF 需要一次读取过多数据，请优化 PDF 或拆分文件后再试。"));
          return;
        }
        void file.blob.slice(begin, end).arrayBuffer().then((buffer) => {
          if (!closed) this.onDataRange(begin, new Uint8Array(buffer));
        }).catch(() => {
          controller.abort(new Error("无法读取 PDF 的部分字节，请检查本地文件。"));
        });
      }
      abort() {
        closed = true;
      }
    }
    const range = new BlobRange(file.blob.size, new Uint8Array(0), true);
    const port = typeof window === "undefined" ? undefined : new Worker(
      new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).toString(), { type: "module" },
    );
    const interrupted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    port?.addEventListener("error", () => controller.abort(new Error("PDF 后台解析器启动或运行失败。")), { once: true });
    if (options.signal?.aborted) onAbort();
    let worker: ReturnType<typeof pdfjs.PDFWorker.fromPort> | undefined;
    let loadingTask: PDFDocumentLoadingTask | undefined;
    try {
      worker = port && pdfjs.PDFWorker.fromPort({ port });
      loadingTask = pdfjs.getDocument({ worker, range, disableAutoFetch: true, disableStream: true, isEvalSupported: false, useSystemFonts: true });
      return await Promise.race([this.extract(loadingTask, file, { ...options, signal }), interrupted]);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      range.abort();
      if (port) {
        // An overloaded PDF worker may never acknowledge a graceful shutdown.
        worker?.destroy();
        port.terminate();
      } else if (loadingTask) {
        const cleanup = loadingTask.destroy().catch(() => undefined);
        if (!signal.aborted) await cleanup;
      }
    }
  }

  private async extract(
    loadingTask: PDFDocumentLoadingTask,
    file: Parameters<DocumentParser["parse"]>[0],
    options: Parameters<DocumentParser["parse"]>[1],
  ) {
    const now = new Date().toISOString();
    const parsedDocumentId = `parsed-${file.fileId}-${file.checksum.slice(0, 12)}`;
    const blocks: ParsedBlock[] = [];
    let totalTextLength = 0;
    const pdf = await loadingTask.promise;
    const pageCount = pdf.numPages;
    if (pageCount > MAX_PDF_PAGES) throw new Error(`PDF 共 ${pageCount} 页，超过 ${MAX_PDF_PAGES} 页解析上限，请拆分后重试。`);
    options.onProgress?.({ phase: "parsing", completed: 0, total: pageCount, unit: "页" });
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      options.signal?.throwIfAborted();
      const page = await pdf.getPage(pageNumber);
      try {
        const lines = await readPageText(page, options.signal);
        const text = lines.join("\n");
        totalTextLength += text.length;
        if (totalTextLength > MAX_PDF_TEXT) throw new Error("PDF 文本总量超出浏览器解析能力，请拆分文件后再试。");
        blocks.push({
          blockId: `block-${stableHash(`${parsedDocumentId}|page|${pageNumber}|${text}`)}`,
          kind: "page-text",
          order: pageNumber - 1,
          text,
          page: pageNumber,
          lineCount: lines.length,
          locator: { fileId: file.fileId, sourceId: options.sourceId, page: pageNumber },
        });
      } finally {
        page.cleanup();
      }
      if (pageNumber % PDF_PAGE_BATCH === 0 || pageNumber === pageCount) {
        options.onProgress?.({ phase: "parsing", completed: pageNumber, total: pageCount, unit: "页" });
        if (pageNumber < pageCount) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
    const scanSuspected = totalTextLength < Math.max(10, pageCount * 5);
    const parsed: ParsedDocument = {
      parsedDocumentId,
      projectId: file.projectId,
      fileId: file.fileId,
      sourceId: options.sourceId,
      parserType: "pdf",
      parserVersion: this.version,
      status: "parsed",
      createdAt: now,
      updatedAt: now,
      parsedAt: now,
      fileChecksum: file.checksum,
      fileRevision: file.revision,
      sourceKind: options.sourceKind ?? "current",
      documentClassification: scanSuspected ? "scan-suspected" : "text",
      pageCount,
      blocks,
      tables: [],
      warnings: scanSuspected ? [{ code: "SCAN_SUSPECTED", message: "未检测到可直接读取文本，可能为扫描件；本阶段未启用 OCR。" }] : [{ code: "PDF_TABLE_LIMIT", message: "PDF 仅保留页面文本和页码定位，不对不可靠表格结构作自动推断。" }],
    };
    return { document: parsed, candidates: [] };
  }
}
