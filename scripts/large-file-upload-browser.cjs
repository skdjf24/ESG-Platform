/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");
const { PDFDocument } = require("pdf-lib");
const { unzipSync, zipSync } = require("fflate");
const { mutateProject, readProject } = require("./indexeddb-test-helpers.cjs");

const base = process.env.ESG_UPLOAD_TEST_BASE_URL || "http://127.0.0.1:4340";
const MiB = 1024 * 1024;
const results = [];
const browserErrors = [];
const metrics = [];
const fixtureDir = path.resolve(__dirname, "../fixtures/phase2");

function pass(test, detail) {
  results.push({ test, result: "PASS", detail });
  console.log("PASS " + test + " " + detail);
}

async function writePdf(file, pageCount, size, slowWhitespace = false) {
  const pdf = await PDFDocument.create();
  for (let number = 1; number <= pageCount; number += 1) {
    pdf.addPage().drawText("Upload regression page " + number);
  }
  const paddingRef = size && !slowWhitespace ? pdf.context.register(pdf.context.stream(new Uint8Array(0))) : null;
  const original = Buffer.from(await pdf.save({ useObjectStreams: false }));
  if (!size) return fs.writeFile(file, original);
  const xref = Number(/startxref\s+(\d+)/.exec(original.toString("latin1"))[1]);
  if (paddingRef) {
    // The last object is an unused raw stream. Its length and startxref grow
    // to the target file's digit width, while all object offsets stay fixed.
    const digits = String(size).length;
    const extraDigits = (digits - 1) + (digits - String(xref).length);
    pdf.context.assign(paddingRef, pdf.context.stream(new Uint8Array(size - original.length - extraDigits)));
    const padded = await pdf.save({ useObjectStreams: false });
    assert.equal(padded.byteLength, size);
    return fs.writeFile(file, padded);
  }
  // PDF permits NULs as whitespace before the cross-reference table. A sparse
  // gap reproduces a slow final text page without allocating padding in Node.
  const trailer = original.subarray(xref).toString("latin1");
  let offset = size - trailer.length;
  let tail = Buffer.from(trailer.replace(/(startxref\s+)\d+/, (_, prefix) => prefix + offset), "latin1");
  offset = size - tail.length;
  tail = Buffer.from(trailer.replace(/(startxref\s+)\d+/, (_, prefix) => prefix + offset), "latin1");
  assert.equal(offset + tail.length, size);
  const handle = await fs.open(file, "w");
  try {
    await handle.writeFile(original.subarray(0, xref));
    await handle.write(tail, 0, tail.length, offset);
  } finally {
    await handle.close();
  }
}

async function writeOffice(file, template, size) {
  const archive = unzipSync(await fs.readFile(path.join(fixtureDir, template)));
  const padding = "upload-regression-padding.bin";
  const overhead = zipSync({ ...archive, [padding]: [new Uint8Array(), { level: 0 }] }).length;
  const complete = zipSync({ ...archive, [padding]: [new Uint8Array(size - overhead), { level: 0 }] });
  assert.equal(complete.length, size);
  await fs.writeFile(file, complete);
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function beginMeasure(page) {
  await page.evaluate(() => {
    const data = { started: performance.now(), previous: performance.now(), ticks: 0, maxGapMs: 0, peakJsHeapBytes: 0 };
    const timer = setInterval(() => {
      const now = performance.now();
      data.ticks += 1;
      data.maxGapMs = Math.max(data.maxGapMs, now - data.previous);
      data.previous = now;
      data.peakJsHeapBytes = Math.max(data.peakJsHeapBytes, performance.memory?.usedJSHeapSize || 0);
    }, 50);
    window.largeUploadMeasure = { data, timer };
  });
}

async function endMeasure(page, operation) {
  const measured = await page.evaluate(() => {
    const { data, timer } = window.largeUploadMeasure;
    clearInterval(timer);
    delete window.largeUploadMeasure;
    const now = performance.now();
    return {
      durationMs: Math.round(now - data.started),
      ticks: data.ticks,
      maxGapMs: Math.round(Math.max(data.maxGapMs, now - data.previous)),
      peakJsHeapBytes: data.peakJsHeapBytes,
    };
  });
  metrics.push({ operation, ...measured });
  assert.ok(measured.ticks > 0 && measured.maxGapMs < 2000, operation + " must yield to the page event loop");
}

async function projectFiles(page, projectId) {
  return page.evaluate(async (id) => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open("esg-disclosure-platform");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const records = await new Promise((resolve, reject) => {
        const request = database.transaction("files", "readonly").objectStore("files").index("projectId").getAll(id);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return records.map(({ name, fileId, size, checksum, blob, parserStatus }) => ({ name, fileId, size, checksum, bytes: blob.size, parserStatus }));
    } finally {
      database.close();
    }
  }, projectId);
}

async function createProject(page) {
  await page.goto(base);
  await page.getByRole("button", { name: "新建报告", exact: true }).click();
  await page.locator("#report-name").fill("Synthetic large upload acceptance");
  await page.locator("#enterprise").fill("本地文件回归验收企业");
  await page.locator("#report-year").fill("2026");
  await page.getByRole("button", { name: "创建并开始" }).click();
  await page.waitForURL(/\/reports\/[^/]+\/step\/1$/);
  await page.locator('[aria-busy="false"]').first().waitFor({ state: "attached" });
  return decodeURIComponent(new URL(page.url()).pathname.split("/")[2]);
}

async function collectionUpload(page, file) {
  const dialog = page.getByRole("dialog", { name: "上传资料文件" });
  await page.getByRole("button", { name: "上传资料", exact: true }).click();
  await dialog.getByLabel("选择资料文件").setInputFiles(file);
  await dialog.getByRole("button", { name: "保存来源记录" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 90_000 });
}

async function checkStored(page, projectId, file, parserStatus) {
  const name = path.basename(file);
  const source = (await readProject(page, projectId)).sources.find((entry) => entry.name === name);
  assert.ok(source, "Expected a saved source for " + name);
  const record = (await projectFiles(page, projectId)).find((entry) => entry.fileId === source.fileId);
  assert.ok(record, "Expected original bytes for " + name);
  assert.equal(source.fileStatus, "available");
  assert.equal(record.size, (await fs.stat(file)).size);
  assert.equal(record.bytes, record.size);
  assert.equal(record.checksum, await digest(file));
  assert.equal(record.parserStatus, parserStatus);
}

async function run() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "esg-upload-regression-"));
  let browser;
  let page;
  let version;
  try {
    const pdf = path.join(tmp, "limit-200mb.pdf");
    const tooManyPages = path.join(tmp, "over-500-pages.pdf");
    const slowPdf = path.join(tmp, "slow-whitespace.pdf");
    const docx = path.join(tmp, "limit-100mb.docx");
    const xlsx = path.join(tmp, "limit-50mb.xlsx");
    await writePdf(pdf, 500, 200 * MiB);
    await writePdf(tooManyPages, 501);
    await writePdf(slowPdf, 500, 200 * MiB, true);
    await writeOffice(docx, "phase2-structured.docx", 100 * MiB);
    await writeOffice(xlsx, "phase2-metrics.xlsx", 50 * MiB);

    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_EXECUTABLE || "/usr/bin/chromium",
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--enable-precise-memory-info"],
    });
    version = browser.version();
    const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, acceptDownloads: true });
    page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => browserErrors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") browserErrors.push(message.text()); });
    page.on("crash", () => browserErrors.push("Chromium page crashed."));

    const id = await createProject(page);
    const reportUrl = new URL("/reports/" + encodeURIComponent(id) + "/step/", base).href;
    await page.getByLabel("总部所在地", { exact: true }).fill("文件回归既有资料");
    await page.getByRole("button", { name: "保存基础信息", exact: true }).click();
    await page.getByText(/已保存项目数据/).waitFor();
    const existing = await readProject(page, id);
    assert.ok(existing.revision > 1);

    const historical = page.getByLabel("选择历史报告文件");
    const historySaved = page.getByText("历史报告原件和来源记录已保存。可随时开始解析。");
    await beginMeasure(page);
    await historical.setInputFiles(pdf);
    await historySaved.waitFor({ timeout: 90_000 });
    await endMeasure(page, "200 MB PDF upload");
    await checkStored(page, id, pdf, "not-started");
    pass("PDF_UPLOAD", "200 MB 原件和来源一次提交，上传未自动触发解析");

    await beginMeasure(page);
    await page.getByRole("button", { name: "解析历史报告 limit-200mb.pdf" }).click();
    await page.getByText(/正在解析 · \d+ \/ 500 页/).first().waitFor();
    await page.getByText(/历史报告已在浏览器本地解析/).waitFor({ timeout: 185_000 });
    await endMeasure(page, "200 MB PDF with 500 pages");
    await checkStored(page, id, pdf, "parsed");
    const downloadEvent = page.waitForEvent("download");
    await page.getByRole("button", { name: "下载历史报告 limit-200mb.pdf" }).click();
    assert.equal(await digest(await (await downloadEvent).path()), await digest(pdf));
    pass("PDF_PARSE_AND_DOWNLOAD", "500 页解析显示进度，下载文件与原件 SHA-256 一致");

    await historical.setInputFiles(tooManyPages);
    await historySaved.waitFor();
    await page.getByRole("button", { name: "解析历史报告 over-500-pages.pdf" }).click();
    await page.getByText(/501 页，超过 500 页解析上限/).waitFor();
    await page.reload();
    await page.getByRole("button", { name: "下载历史报告 over-500-pages.pdf" }).waitFor();
    await checkStored(page, id, tooManyPages, "failed");
    pass("PDF_PAGE_LIMIT", "501 页解析被拒绝，刷新仍保留来源及原件");

    await historical.setInputFiles(slowPdf);
    await historySaved.waitFor({ timeout: 90_000 });
    await page.getByRole("button", { name: "解析历史报告 slow-whitespace.pdf" }).click();
    await page.getByText(/正在解析 · 496 \/ 500 页/).waitFor();
    await page.getByRole("button", { name: "取消解析", exact: true }).click();
    await page.getByText(/解析已取消。 原始文件及来源记录已保留/).waitFor({ timeout: 5_000 });
    await checkStored(page, id, slowPdf, "failed");
    pass("PDF_CANCEL", "最后一页耗时过长时可取消后台解析，原件与来源仍可用");

    await page.goto(reportUrl + "3");
    await beginMeasure(page);
    await collectionUpload(page, docx);
    await endMeasure(page, "100 MB DOCX upload");
    await checkStored(page, id, docx, "not-started");
    await beginMeasure(page);
    await collectionUpload(page, xlsx);
    await endMeasure(page, "50 MB XLSX upload");
    await checkStored(page, id, xlsx, "not-started");
    pass("MATERIAL_LIMITS", "Step 3 接收 100 MB DOCX 与 50 MB XLSX，未自动解析");

    const oversized = path.join(tmp, "over-50mb.xlsx");
    await fs.writeFile(oversized, "");
    await fs.truncate(oversized, 50 * MiB + 1);
    await page.getByRole("button", { name: "上传资料", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "上传资料文件" });
    await dialog.getByLabel("选择资料文件").setInputFiles(oversized);
    await dialog.getByRole("alert").filter({ hasText: /XLSX 单文件上限为 50 MB/ }).waitFor();
    await dialog.getByRole("button", { name: "关闭" }).click();
    assert.equal((await projectFiles(page, id)).length, 5);
    pass("SIZE_REJECTION", "超过 XLSX 上限 1 字节即拒绝，未留孤立文件");

    await page.getByRole("button", { name: /解析结果 \/ 候选确认/ }).click();
    await page.getByRole("button", { name: /limit-100mb\.docx/ }).click();
    await page.getByRole("button", { name: "开始解析", exact: true }).click();
    await page.getByText(/解压后超过 100 MB/).first().waitFor({ timeout: 60_000 });
    await checkStored(page, id, docx, "failed");
    pass("ZIP_LIMIT", "Office 解压限制生效，解析失败后原件和来源仍可用");

    await page.getByRole("button", { name: /limit-50mb\.xlsx/ }).click();
    await beginMeasure(page);
    await page.getByRole("button", { name: "开始解析", exact: true }).click();
    await page.getByText(/已使用 .*浏览器本地解析/).waitFor({ timeout: 120_000 });
    await endMeasure(page, "50 MB XLSX background parsing");
    await checkStored(page, id, xlsx, "parsed");
    pass("XLSX_PARSE", "50 MB XLSX 在后台完成结构化解析");

    await page.goto(reportUrl + "1");
    await page.locator('[aria-busy="false"]').first().waitFor({ state: "attached" });
    const sample = path.join(fixtureDir, "phase2-text.pdf");
    await page.evaluate(() => {
      Object.defineProperty(navigator.storage, "estimate", {
        configurable: true, value: async () => ({ quota: 1024, usage: 1024 }),
      });
    });
    await historical.setInputFiles(sample);
    await page.getByText(/本地存储剩余空间不足/).waitFor();
    assert.equal((await projectFiles(page, id)).length, 5);
    await page.evaluate(() => { delete navigator.storage.estimate; });
    pass("QUOTA_REJECTION", "模拟空间不足时明确提示，未写入原件或来源");

    await mutateProject(page, (project) => {
      project.revision += 1;
      project.boundary.note = "并发验收保留字段";
      return project;
    }, null, id);
    await historical.setInputFiles(sample);
    await page.getByText(/项目已在另一个页面更新/).waitFor();
    assert.equal((await projectFiles(page, id)).length, 5);
    const after = await readProject(page, id);
    assert.equal(after.sources.length, 5);
    assert.equal(after.boundary.note, "并发验收保留字段");
    assert.deepEqual(after.enterprise, existing.enterprise);
    assert.deepEqual(after.writing, existing.writing);
    pass("ATOMIC_CONFLICT", "版本冲突未留下孤立文件，也未覆盖已有项目内容");

    assert.deepEqual(browserErrors, []);
    pass("BROWSER_ERRORS", "未观察到页面崩溃、脚本错误或控制台错误");
  } catch (error) {
    const statuses = await page?.getByRole("status").allTextContents().catch(() => []);
    results.push({ result: "FAIL", detail: error instanceof Error ? error.message : String(error), statuses });
    throw error;
  } finally {
    await browser?.close();
    await fs.rm(tmp, { recursive: true, force: true });
    const report = { base, chromium: version, results, browserErrors, metrics };
    console.log(JSON.stringify(report, null, 2));
    if (process.env.ESG_UPLOAD_TEST_OUTPUT) await fs.writeFile(process.env.ESG_UPLOAD_TEST_OUTPUT, JSON.stringify(report, null, 2) + "\n");
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
