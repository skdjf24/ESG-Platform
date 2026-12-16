import type { FileOperationProgress, ProjectFileRecord } from "@/lib/types/project-data";
import type { ParseOptions, ParseResult } from "@/lib/types/parsing";

export interface OfficeParseRequest {
  parser: "docx" | "excel";
  file: ProjectFileRecord;
  options: Pick<ParseOptions, "sourceId" | "sourceKind">;
}

export type OfficeParseResponse =
  | { kind: "progress"; progress: FileOperationProgress }
  | { kind: "result"; result: ParseResult }
  | { kind: "error"; message: string };

export async function parseOfficeInWorker(
  parser: OfficeParseRequest["parser"], file: ProjectFileRecord, options: ParseOptions,
): Promise<ParseResult> {
  options.signal?.throwIfAborted();
  if (typeof Worker === "undefined") throw new Error("当前浏览器无法后台解析 Office 文件。请使用支持 Web Worker 的浏览器重试。");
  const worker = new Worker(new URL("./office-worker.ts", import.meta.url), { type: "module" });
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<ParseResult>((resolve, reject) => {
      onAbort = () => reject(options.signal?.reason ?? new Error("解析已取消。"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      options.signal?.throwIfAborted();
      worker.onmessage = ({ data }: MessageEvent<OfficeParseResponse>) => {
        if (data.kind === "progress") options.onProgress?.(data.progress);
        else if (data.kind === "result") resolve(data.result);
        else reject(new Error(data.message));
      };
      worker.onerror = () => reject(new Error("Office 后台解析器启动或运行失败。"));
      worker.onmessageerror = () => reject(new Error("无法读取后台解析结果。"));
      worker.postMessage({
        parser, file, options: { sourceId: options.sourceId, sourceKind: options.sourceKind },
      } satisfies OfficeParseRequest);
    });
  } finally {
    if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    worker.terminate();
  }
}
