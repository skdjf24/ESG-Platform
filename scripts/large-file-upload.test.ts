import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import {
  checksumBlob, HISTORICAL_REPORT_EXTENSIONS, inspectZipCentralDirectory,
  MATERIAL_FILE_EXTENSIONS, MAX_PDF_PAGES, validateUploadMetadata,
} from "@/lib/parsing/security";

const mib = 1024 * 1024;

test("each upload cap accepts its exact limit and rejects the next byte", () => {
  for (const [file, limit] of [["report.pdf", 200], ["policy.DOCX", 100], ["metrics.xlsx", 50], ["legacy.xls", 25]] as const) {
    assert.ok(validateUploadMetadata(file, "", limit * mib, MATERIAL_FILE_EXTENSIONS));
    assert.throws(() => validateUploadMetadata(file, "", limit * mib + 1, MATERIAL_FILE_EXTENSIONS), new RegExp(`${limit} MB`));
  }
  assert.equal(MAX_PDF_PAGES, 500);
});

test("upload still checks supported extensions, MIME and empty files", () => {
  assert.throws(() => validateUploadMetadata("report.xlsx", "", 1, HISTORICAL_REPORT_EXTENSIONS), /PDF、DOCX/);
  assert.throws(() => validateUploadMetadata("pdf", "", 1), /请选择/);
  assert.throws(() => validateUploadMetadata("policy.docx", "application/pdf", 1), /不匹配/);
  assert.throws(() => validateUploadMetadata("policy.docx", "", 0), /为空/);
});

test("checksum remains SHA-256 and reads at most 2 MiB at a time", async () => {
  const chunks: number[] = [];
  class SliceOnlyBlob extends Blob {
    override arrayBuffer(): Promise<ArrayBuffer> { throw new Error("whole-file read"); }
    override slice(start?: number, end?: number, contentType?: string) {
      const chunk = super.slice(start, end, contentType);
      chunks.push(chunk.size);
      return chunk;
    }
  }
  const content = Buffer.alloc(4 * mib + 7, 42);
  const blob = new SliceOnlyBlob([content]);
  const progress: number[] = [];
  assert.equal(await checksumBlob(blob, {
    onProgress: (value) => { if (value.phase === "reading") progress.push(value.completed); },
  }), createHash("sha256").update(content).digest("hex"));
  assert.deepEqual(chunks, [2 * mib, 2 * mib, 7]);
  assert.deepEqual(progress, [0, 2 * mib, 4 * mib, blob.size]);
  await assert.rejects(checksumBlob(blob, { signal: AbortSignal.abort(new Error("cancelled")) }), /cancelled/);
});

test("Office ZIP verification bounds decompression and reports invalid directories", () => {
  const xml = strToU8("<document>local test</document>");
  const zip = zipSync({ "word/document.xml": xml });
  assert.equal(inspectZipCentralDirectory(zip).totalUncompressed, xml.length);
  assert.throws(() => inspectZipCentralDirectory(zip.slice(0, -2)), /中央目录/);
  const view = new DataView(zip.buffer);
  const directory = view.getUint32(zip.length - 6, true);
  view.setUint32(directory + 24, 100 * mib + 1, true);
  assert.throws(() => inspectZipCentralDirectory(zip), /解压后超过 100 MB/);
});
