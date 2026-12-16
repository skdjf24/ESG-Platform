import type { OfficeParseRequest, OfficeParseResponse } from "@/lib/parsing/office-parse";

const scope = self as unknown as {
  onmessage: (event: MessageEvent<OfficeParseRequest>) => void;
  postMessage: (message: OfficeParseResponse) => void;
};

scope.onmessage = async ({ data }) => {
  try {
    const parser = data.parser === "docx"
      ? new (await import("./parsers/docx-parser")).DocxParser()
      : new (await import("./parsers/excel-parser")).ExcelParser();
    const result = await parser.parse(data.file, {
      ...data.options,
      onProgress: (progress) => scope.postMessage({ kind: "progress", progress }),
    });
    scope.postMessage({ kind: "result", result });
  } catch (error) {
    scope.postMessage({ kind: "error", message: error instanceof Error ? error.message : "Office 文件解析失败。" });
  }
};
