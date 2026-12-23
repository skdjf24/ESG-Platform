"use client";

import { useEffect, useRef, useState } from "react";
import { formatFileSize } from "@/lib/parsing/security";
import type { FileOperationOptions, FileOperationProgress } from "@/lib/types/project-data";

export function useFileOperation() {
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<FileOperationProgress>();

  useEffect(() => () => {
    active.current?.abort(new Error("已离开当前页面，操作已取消。"));
  }, []);

  function begin(initial: FileOperationProgress): FileOperationOptions | null {
    if (active.current) return null;
    const controller = new AbortController();
    active.current = controller;
    setProgress(initial);
    return {
      signal: controller.signal,
      onProgress: (next) => {
        if (!controller.signal.aborted) setProgress(next);
      },
    };
  }

  function finish() {
    active.current = null;
    setProgress(undefined);
  }

  return { progress, begin, finish, cancel: () => active.current?.abort(new Error("解析已取消。")) };
}

function progressLabel(progress: FileOperationProgress) {
  switch (progress.phase) {
    case "checking": return "正在检查文件格式、大小和可用存储空间…";
    case "reading": return `正在读取并校验原件 · ${formatFileSize(progress.completed)} / ${formatFileSize(progress.total)}`;
    case "saving-file": return "正在保存原始文件和来源记录…";
    case "opening": return "正在读取文件和准备解析…";
    case "parsing": return progress.total === undefined
      ? "正在解析文件…"
      : `正在解析 · ${progress.completed ?? 0} / ${progress.total} ${progress.unit ?? ""}`;
    case "saving-result": return "正在保存解析结果…";
  }
}

export function FileProgress({ progress, onCancel }: { progress: FileOperationProgress; onCancel?: () => void }) {
  const label = progressLabel(progress);
  const max = progress.phase === "reading" || progress.phase === "parsing" ? progress.total : undefined;
  const value = progress.phase === "reading" || progress.phase === "parsing" ? progress.completed : undefined;
  return (
    <div className="my-2 flex items-start gap-3 rounded-lg border border-[#dce6df] bg-[#f5faf7] px-3 py-2">
      <div className="min-w-0 flex-1">
        <p role="status" className="text-[11px] font-medium text-[#405b4b]">{label}</p>
        <progress aria-label={label} className="mt-1 block h-1.5 w-full accent-[#176b52]" max={max || 1} value={value} />
      </div>
      {onCancel && (progress.phase === "opening" || progress.phase === "parsing") ? (
        <button type="button" onClick={onCancel} className="shrink-0 px-1 text-[11px] font-semibold text-[#176b52] hover:underline">取消解析</button>
      ) : null}
    </div>
  );
}
