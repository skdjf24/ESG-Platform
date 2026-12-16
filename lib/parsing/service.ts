import { extractionCandidateRepository, parsedDocumentRepository } from "@/lib/parsing/repository";
import { documentParserRegistry } from "@/lib/parsing/registry";
import { parseOfficeInWorker } from "@/lib/parsing/office-parse";
import { fileExtension } from "@/lib/parsing/security";
import { projectFileRepository } from "@/lib/project/repository";
import { materialSources } from "@/lib/project/materials";
import type { FileOperationOptions, ReportProjectData } from "@/lib/types/project-data";
import type { ParsedDocument, ParserType } from "@/lib/types/parsing";

function parserTypeForFile(name: string): ParserType {
  const extension = fileExtension(name);
  if (["xlsx", "xls"].includes(extension)) return "excel";
  if (extension === "docx") return "docx";
  if (extension === "pdf") return "pdf";
  return "image";
}

export class DocumentParsingError extends Error {
  constructor(message: string, public readonly document?: ParsedDocument) {
    super(message);
    this.name = "DocumentParsingError";
  }
}

interface ParseProjectFileInput extends FileOperationOptions {
  projectId: string;
  fileId: string;
  sourceId: string;
  sourceKind?: "current" | "historical";
}

let parsing = false;

export async function parseProjectFile(input: ParseProjectFileInput) {
  if (parsing) throw new DocumentParsingError("已有文件正在解析，请等待完成后再试。");
  parsing = true;
  const controller = new AbortController();
  const onAbort = () => controller.abort(input.signal?.reason);
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  const deadline = setTimeout(() => {
    controller.abort(new Error("文件解析超过 3 分钟的浏览器处理时限，请拆分文件后重试。"));
  }, 180_000);
  const request = { ...input, signal: controller.signal };
  try {
    if (typeof navigator !== "undefined" && navigator.locks) {
      return await navigator.locks.request("esg-file-parsing", { ifAvailable: true }, (lock) => {
        if (!lock) throw new DocumentParsingError("另一页面正在解析文件，请等待完成后再试。");
        return parseSavedProjectFile(request);
      });
    }
    return await parseSavedProjectFile(request);
  } finally {
    clearTimeout(deadline);
    input.signal?.removeEventListener("abort", onAbort);
    parsing = false;
  }
}

async function parseSavedProjectFile(input: ParseProjectFileInput & { signal: AbortSignal }) {
  const { signal } = input;
  input.onProgress?.({ phase: "opening" });
  signal.throwIfAborted();
  const file = await projectFileRepository.get(input.projectId, input.fileId);
  if (!file) throw new DocumentParsingError("来源文件缺失，未执行解析。");
  const previous = await parsedDocumentRepository.getByFile(input.projectId, input.fileId);
  const parser = documentParserRegistry.resolve(file);
  const now = new Date().toISOString();
  const parserType = parser?.type ?? parserTypeForFile(file.name);
  const parsedDocumentId = `parsed-${file.fileId}-${file.checksum.slice(0, 12)}`;
  const retainsPrevious = previous?.parsedDocumentId === parsedDocumentId && previous.status === "parsed";
  const pending: ParsedDocument = {
    parsedDocumentId,
    projectId: file.projectId,
    fileId: file.fileId,
    sourceId: input.sourceId,
    parserType,
    parserVersion: parser?.version ?? "unsupported-1",
    status: "pending",
    createdAt: now,
    updatedAt: now,
    fileChecksum: file.checksum,
    fileRevision: file.revision,
    sourceKind: input.sourceKind ?? "current",
    blocks: [],
    tables: [],
    warnings: [],
  };
  try {
    await projectFileRepository.updateParsingState(input.projectId, input.fileId, { parserStatus: "pending", parseError: undefined }, file.revision);
    if (!parser) {
      const extension = fileExtension(file.name);
      throw new Error(extension === "xls"
        ? "当前浏览器解析器不支持旧版二进制 XLS，请另存为 XLSX 后重试。"
        : "当前文件类型尚无可用解析器；图片 OCR 计划在 Phase 2.1 提供。");
    }
    await projectFileRepository.updateParsingState(input.projectId, input.fileId, { parserStatus: "parsing", parserVersion: parser.version }, file.revision);
    const options = { sourceId: input.sourceId, sourceKind: input.sourceKind, signal, onProgress: input.onProgress };
    const result = typeof window !== "undefined" && (parser.type === "docx" || parser.type === "excel")
      ? await parseOfficeInWorker(parser.type, file, options)
      : await parser.parse(file, options);
    signal.throwIfAborted();
    input.onProgress?.({ phase: "saving-result" });
    await projectFileRepository.updateParsingState(input.projectId, input.fileId, { parserStatus: "parsing" }, file.revision);
    const candidates = await extractionCandidateRepository.mergeParsed(result.candidates);
    const parserVersionChanged = Boolean(previous && previous.parserVersion !== result.document.parserVersion);
    if (parserVersionChanged) await extractionCandidateRepository.markFileNeedsReview(input.projectId, input.fileId);
    await parsedDocumentRepository.save(result.document);
    await projectFileRepository.updateParsingState(input.projectId, input.fileId, {
      parserStatus: "parsed",
      parserVersion: result.document.parserVersion,
      parsedAt: result.document.parsedAt,
      parseError: undefined,
    }, file.revision);
    return { document: result.document, candidates, parserVersionChanged };
  } catch (error) {
    const message = error instanceof Error ? error.message : "未知解析错误";
    const failed: ParsedDocument = {
      ...pending,
      status: "failed",
      updatedAt: new Date().toISOString(),
      error: message,
      warnings: [{ code: "PARSE_FAILED", message }],
    };
    try {
      if (retainsPrevious) {
        await projectFileRepository.updateParsingState(input.projectId, input.fileId, {
          parserStatus: "parsed", parseError: message, parserVersion: previous.parserVersion, parsedAt: previous.parsedAt,
        }, file.revision);
      } else {
        await projectFileRepository.updateParsingState(input.projectId, input.fileId, { parserStatus: "failed", parseError: message, parserVersion: pending.parserVersion }, file.revision);
        await parsedDocumentRepository.save(failed);
      }
    } catch {
      // A deleted/replaced file or exhausted quota must not be overwritten by an old parse.
      throw new DocumentParsingError(`${message} 解析状态未能保存，请核对当前来源文件和本地存储空间。`);
    }
    throw new DocumentParsingError(message, retainsPrevious ? undefined : failed);
  }
}

export async function replaceProjectSourceFile(input: FileOperationOptions & {
  projectId: string;
  fileId: string;
  sourceId: string;
  file: File;
}) {
  const previous = await projectFileRepository.get(input.projectId, input.fileId);
  if (!previous) throw new DocumentParsingError("要替换的来源文件不存在。");
  const next = await projectFileRepository.replace(input.projectId, input.fileId, input.file, undefined, input);
  if (next.checksum === previous.checksum) return { file: next, changed: false };
  await parsedDocumentRepository.markStale(input.projectId, input.fileId, "原始文件已替换；旧解析快照保留为 stale，等待重新解析。");
  await extractionCandidateRepository.markFileNeedsReview(input.projectId, input.fileId);
  return { file: next, changed: true };
}

export function markProjectSourceNeedsReview(project: ReportProjectData, sourceId: string) {
  return {
    ...project,
    dataRequirements: project.dataRequirements.map((item) => materialSources(project, item).some((source) => source.id === sourceId)
      ? { ...item, state: "待确认" as const, reviewStatus: "待复核" as const } : item),
    sources: project.sources.map((source) => source.id === sourceId ? {
      ...source,
      parserStatus: "stale" as const,
      state: "已上传" as const,
      parsedAt: undefined,
      parseError: undefined,
    } : source),
    facts: project.facts.map((fact) => fact.sourceReferences.some((reference) => reference.sourceId === sourceId) ? {
      ...fact,
      state: "待人工确认" as const,
      confirmedBy: undefined,
      sourceConfirmationStatus: "待确认" as const,
    } : fact),
    resources: project.resources.map((resource) => resource.sourceReferences.some((reference) => reference.sourceId === sourceId) ? {
      ...resource,
      confirmed: false,
      confirmedBy: undefined,
      confirmedAt: undefined,
    } : resource),
  };
}
