import { sha256 } from "@noble/hashes/sha2.js";
import { Inflate } from "fflate";
import type { FileOperationOptions, ProjectFileRecord } from "@/lib/types/project-data";

const MIB = 1024 * 1024;
export const MAX_PDF_PAGES = 500;
export const MAX_UNCOMPRESSED_ZIP_BYTES = 100 * MIB;
export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_EXCEL_CELLS = 20_000;
const MAX_OFFICE_XML_BYTES = 24 * MIB;
const HASH_CHUNK_BYTES = 2 * MIB;

export const UPLOAD_LIMITS_MB = { pdf: 200, docx: 100, xlsx: 50, xls: 25, png: 25, jpg: 25, jpeg: 25 } as const;
export type UploadExtension = keyof typeof UPLOAD_LIMITS_MB;
export const HISTORICAL_REPORT_EXTENSIONS = ["pdf", "docx"] as const;
export const MATERIAL_FILE_EXTENSIONS = ["pdf", "docx", "xlsx", "xls"] as const;
const uploadExtensions = Object.keys(UPLOAD_LIMITS_MB) as UploadExtension[];

const formatMimes: Record<UploadExtension, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

const formatSignatures: Record<UploadExtension, number[]> = {
  pdf: [0x25, 0x50, 0x44, 0x46, 0x2d],
  docx: [0x50, 0x4b, 0x03, 0x04],
  xlsx: [0x50, 0x4b, 0x03, 0x04],
  xls: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1],
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpg: [0xff, 0xd8, 0xff],
  jpeg: [0xff, 0xd8, 0xff],
};

export class FileValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileValidationError";
  }
}

export function fileExtension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function fileInputAccept(extensions: readonly UploadExtension[]) {
  return extensions.map((extension) => "." + extension).join(",");
}

export function fileLimitsLabel(extensions: readonly UploadExtension[]) {
  return extensions.map((extension) => extension.toUpperCase() + " ≤ " + UPLOAD_LIMITS_MB[extension] + " MB").join("、");
}

export function formatFileSize(size: number) {
  return size >= MIB ? (size / MIB).toFixed(1) + " MB" : (size / 1024).toFixed(1) + " KB";
}

export function validateUploadMetadata(
  name: string, mimeType: string, size: number, extensions: readonly UploadExtension[] = uploadExtensions,
): UploadExtension {
  const extension = extensions.find((allowed) => allowed === fileExtension(name));
  if (!extension) {
    throw new FileValidationError("请选择 " + extensions.map((allowed) => allowed.toUpperCase()).join("、") + " 格式的文件。");
  }
  if (!Number.isSafeInteger(size) || size <= 0) throw new FileValidationError("文件为空或大小无效。");
  const limit = UPLOAD_LIMITS_MB[extension];
  if (size > limit * MIB) throw new FileValidationError(extension.toUpperCase() + " 单文件上限为 " + limit + " MB（所选文件 " + formatFileSize(size) + "）。");
  if (mimeType && mimeType !== "application/octet-stream" && mimeType !== formatMimes[extension]) {
    throw new FileValidationError("文件扩展名 ." + extension + " 与浏览器识别的类型 " + mimeType + " 不匹配。");
  }
  return extension;
}

export async function validateFileHeader(blob: Blob, extension: UploadExtension) {
  const signature = formatSignatures[extension];
  const header = new Uint8Array(await blob.slice(0, signature.length).arrayBuffer());
  // Older binary XLS files can start with a raw BIFF BOF instead of an OLE envelope.
  const rawBiff = extension === "xls" && header[0] === 0x09 && [0, 2, 4, 8].includes(header[1]) && header.length >= 4;
  if (!rawBiff && !signature.every((byte, index) => header[index] === byte)) {
    throw new FileValidationError("文件可能已损坏，文件头与 " + extension.toUpperCase() + " 格式不匹配。");
  }
}

interface ZipEntry {
  offset: number;
  dataOffset: number;
  compressed: number;
  uncompressed: number;
  method: number;
}

function zipDirectory(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset -= 1) {
    if (view.getUint32(offset, true) !== 0x06054b50 || offset + 22 + view.getUint16(offset + 20, true) !== bytes.length) continue;
    const count = view.getUint16(offset + 10, true);
    const start = view.getUint32(offset + 16, true);
    const length = view.getUint32(offset + 12, true);
    if (view.getUint16(offset + 4, true) || view.getUint16(offset + 6, true) || view.getUint16(offset + 8, true) !== count) {
      throw new FileValidationError("不支持分卷 Office ZIP 文件。");
    }
    if (count === 0xffff || start === 0xffffffff || length === 0xffffffff) {
      throw new FileValidationError("暂不支持 ZIP64 Office 文件，请拆分后重试。");
    }
    if (count > MAX_ZIP_ENTRIES) throw new FileValidationError("Office 文件条目超过 " + MAX_ZIP_ENTRIES + " 个，已阻止解析。");
    if (count && start + length === offset) return { view, count, start, end: offset };
  }
  throw new FileValidationError("Office 文件中央目录缺失或损坏。");
}

function validateZipSizes(compressed: number, uncompressed: number, total: number, totalXml: number) {
  if (total > MAX_UNCOMPRESSED_ZIP_BYTES) throw new FileValidationError("Office 文件解压后超过 100 MB，已阻止解析。");
  if (uncompressed > compressed * 1000) throw new FileValidationError("Office 文件压缩比异常，已阻止解析。");
  if (totalXml > MAX_OFFICE_XML_BYTES) throw new FileValidationError("Office 文档结构解压后超过 24 MB 的浏览器解析上限，请拆分后重试。");
}

export function inspectZipCentralDirectory(bytes: Uint8Array) {
  const { view, count, start, end } = zipDirectory(bytes);
  const entries: ZipEntry[] = [];
  const decoder = new TextDecoder();
  let totalUncompressed = 0;
  let totalXml = 0;
  let cursor = start;
  const invalidZip = () => new FileValidationError("Office ZIP 中央目录与文件条目不一致，已阻止解析。");
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > end || view.getUint32(cursor, true) !== 0x02014b50) throw invalidZip();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressed = view.getUint32(cursor + 20, true);
    const uncompressed = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const offset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    cursor = nameStart + nameLength + view.getUint16(cursor + 30, true) + view.getUint16(cursor + 32, true);
    if (cursor > end || offset + 30 > start || view.getUint32(offset, true) !== 0x04034b50
      || flags & 1 || ![0, 8].includes(method) || view.getUint16(offset + 8, true) !== method) {
      throw invalidZip();
    }
    const localNameLength = view.getUint16(offset + 26, true);
    const dataOffset = offset + 30 + localNameLength + view.getUint16(offset + 28, true);
    const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
    if (localNameLength !== nameLength || !nameBytes.every((byte, index) => bytes[offset + 30 + index] === byte)
      || dataOffset + compressed > start || (method === 0 && compressed !== uncompressed)) {
      throw invalidZip();
    }
    const name = decoder.decode(nameBytes).toLowerCase();
    totalUncompressed += uncompressed;
    if (name.endsWith(".xml") || name.endsWith(".rels")) totalXml += uncompressed;
    validateZipSizes(compressed, uncompressed, totalUncompressed, totalXml);
    entries.push({ offset, dataOffset, compressed, uncompressed, method });
  }
  if (cursor !== end) throw invalidZip();
  let previousEnd = 0;
  for (const entry of entries.sort((left, right) => left.offset - right.offset)) {
    if (entry.offset < previousEnd) throw invalidZip();
    previousEnd = entry.dataOffset + entry.compressed;
  }
  return { entries, totalUncompressed };
}

export async function validateFileBytes(file: ProjectFileRecord, signal?: AbortSignal) {
  const extension = validateUploadMetadata(file.name, file.mimeType, file.size);
  if (extension === "xls") throw new FileValidationError("旧版二进制 XLS 暂不支持解析，请另存为 XLSX。");
  await validateFileHeader(file.blob, extension);
  signal?.throwIfAborted();
  const bytes = new Uint8Array(await file.blob.arrayBuffer());
  if (extension === "xlsx" || extension === "docx") {
    for (const entry of inspectZipCentralDirectory(bytes).entries) {
      signal?.throwIfAborted();
      if (entry.method !== 8) continue;
      const end = entry.dataOffset + entry.compressed;
      let produced = 0;
      // Verify actual output in bounded chunks before handing the archive to a ZIP consumer.
      const inflate = new Inflate((chunk) => {
        produced += chunk.length;
        if (produced > entry.uncompressed) {
          throw new FileValidationError("Office ZIP 解压数据超过声明大小，已阻止解析。");
        }
      });
      for (let offset = entry.dataOffset; offset < end; offset += 4096) {
        const until = Math.min(end, offset + 4096);
        inflate.push(bytes.subarray(offset, until), until === end);
      }
      if (produced !== entry.uncompressed) throw new FileValidationError("Office ZIP 解压数据长度不一致，已阻止解析。");
    }
  }
  return { bytes, extension };
}

export async function checksumBlob(blob: Blob, options: FileOperationOptions = {}) {
  const hash = sha256.create();
  try {
    options.onProgress?.({ phase: "reading", completed: 0, total: blob.size });
    for (let offset = 0; offset < blob.size; offset += HASH_CHUNK_BYTES) {
      options.signal?.throwIfAborted();
      const end = Math.min(blob.size, offset + HASH_CHUNK_BYTES);
      hash.update(new Uint8Array(await blob.slice(offset, end).arrayBuffer()));
      options.onProgress?.({ phase: "reading", completed: end, total: blob.size });
    }
    options.signal?.throwIfAborted();
    return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } finally {
    hash.destroy();
  }
}
