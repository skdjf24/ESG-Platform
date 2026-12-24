/* eslint-disable @typescript-eslint/no-require-imports */
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { readProject, readProjectFiles, writeProject } = require("./indexeddb-test-helpers.cjs");

const base = process.env.STANDARD_TOPICS_BASE_URL || "http://127.0.0.1:4343";
const output = process.env.STANDARD_TOPICS_OUTPUT_DIR || path.resolve(__dirname, "../work/step2-standard-topics");
const sampleId = "public-preview-sample-2025";
const energyName = "能源利用";
const dueDiligence = "尽职调查";
const results = [];
const browserErrors = [];

function check(condition, id, detail) {
  results.push({ id, status: condition ? "PASS" : "FAIL", detail });
  console.log(`${condition ? "PASS" : "FAIL"} ${id} ${detail}`);
  if (!condition) throw new Error(`${id} ${detail}`);
}

async function ready(page) {
  await page.locator('[aria-busy="false"]').first().waitFor();
}

async function openStep(page, id, step, query = "") {
  const url = new URL(`/reports/${encodeURIComponent(id)}/step/${step}${query}`, base);
  const response = await page.goto(url.href);
  if (!response?.ok()) throw new Error(`Step ${step} HTTP ${response?.status()}`);
  await ready(page);
}

async function waitSaved(page, id, before) {
  await page.getByRole("status").filter({ hasText: /已保存项目数据/ }).waitFor();
  const after = await readProject(page, id);
  if (after.revision <= before.revision) throw new Error(`Expected a new saved revision for ${id}`);
  return after;
}

async function save(page, id, action) {
  const before = await readProject(page, id);
  await page.getByRole("button", { name: action, exact: true }).click();
  return waitSaved(page, id, before);
}

function section(page, title) {
  return page.locator("section").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
}

async function score(page, topic, financial, impact) {
  await page.getByLabel(`${topic}财务重要性`, { exact: true }).fill(financial);
  await page.getByLabel(`${topic}影响重要性`, { exact: true }).fill(impact);
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE || (fs.existsSync(chromium.executablePath()) ? chromium.executablePath() : "/usr/bin/chromium"),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  let failure;
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    page.on("console", (message) => { if (message.type() === "error") browserErrors.push(`console: ${message.text()}`); });
    page.on("pageerror", (error) => browserErrors.push(`page: ${error.message}`));
    page.on("crash", () => browserErrors.push("Chromium page crashed."));
    const homepage = await page.goto(base);
    await page.getByRole("heading", { name: "尚无本地项目", exact: true }).waitFor();
    check(homepage?.status() === 200, "HTTP-ISOLATED", "工作台首页 HTTP 200，独立会话没有用户存档");

    await page.getByRole("button", { name: "新建报告", exact: true }).click();
    await page.locator("#report-name").fill("标准议题验收报告");
    await page.locator("#enterprise").fill("议题验收企业");
    await page.locator("#report-year").fill("2026");
    await page.getByRole("button", { name: "创建并开始", exact: true }).click();
    await page.waitForURL(/\/reports\/[^/]+\/step\/1$/);
    await ready(page);
    const id = decodeURIComponent(new URL(page.url()).pathname.split("/")[2]);
    const blank = await readProject(page, id);
    await openStep(page, id, 2);
    const pool = section(page, "议题池与议题调整");
    const scoring = section(page, "双重重要性评估");
    const confirm = page.getByRole("button", { name: "确认评估结果", exact: true });
    const points = page.locator(".matrix-grid .group");
    for (const label of ["全部 21", "E 8", "S 9", "G 4"]) await pool.getByRole("button", { name: label, exact: true }).waitFor();
    check(await pool.getByRole("button", { name: "全部 21", exact: true }).getAttribute("aria-pressed") === "true"
      && blank.topics.length === 21 && await scoring.locator("tbody tr").count() === 21
      && isDeepStrictEqual(blank.materiality.includedTopicIds, blank.topics.map((topic) => topic.id))
      && !blank.materiality.confirmed && await confirm.isDisabled() && await points.count() === 0
      && blank.topics.every((topic) => topic.financialScore === 0 && topic.impactScore === 0 && !topic.confirmed),
    "NEW-SCOPE", "新项目存档及评分表均为 21 项，E 8 / S 9 / G 4，全部纳入、待评分和待确认");
    await page.screenshot({ path: path.join(output, "step2-desktop.png"), animations: "disabled" });
    check(await pool.getByText("来源：交易所标准议题", { exact: true }).count() === 21
      && !await pool.getByText(/平台补充议题|公司治理|风险管理与内部控制/).count(), "SOURCE-COUNTS", "默认议题全部带有交易所标准来源标签");
    await pool.getByRole("button", { name: "G 4", exact: true }).click();
    check(await pool.getByText(dueDiligence, { exact: true }).isVisible() && !await pool.getByText(energyName, { exact: true }).count(), "CATEGORY-FILTER", "分类筛选只展示该类议题，统计保持完整");
    await page.screenshot({ path: path.join(output, "step2-governance-sources.png"), animations: "disabled" });
    await pool.getByRole("button", { name: "全部 21", exact: true }).click();
    await pool.getByLabel("搜索议题").fill(energyName);
    check(await pool.getByRole("button", { name: `编辑${energyName}`, exact: true }).count() === 1
      && await pool.getByRole("button", { name: /^编辑/ }).count() === 1, "SEARCH", "搜索按议题名称筛出唯一匹配");
    await pool.getByLabel("搜索议题").clear();
    await page.setViewportSize({ width: 390, height: 844 });
    const layout = await scoring.locator("table").evaluate((table) => ({
      singleLine: [...table.querySelectorAll("th, td")].every((cell) => getComputedStyle(cell).whiteSpace === "nowrap" && getComputedStyle(cell).fontSize === "12px"),
      scrolls: table.parentElement.scrollWidth > table.parentElement.clientWidth,
      pageFits: document.documentElement.scrollWidth === window.innerWidth,
    }));
    check(layout.singleLine && layout.scrolls && layout.pageFits, "NARROW-TABLE", "窄屏评分表统一 12px 单行，容器横向滚动");
    await scoring.getByRole("heading", { name: "双重重要性评估" }).evaluate((heading) => heading.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: path.join(output, "step2-mobile-table.png"), animations: "disabled" });
    await page.setViewportSize({ width: 1440, height: 1000 });

    await pool.getByRole("button", { name: "新增议题", exact: true }).click();
    const addTopic = page.getByRole("dialog", { name: "新增议题", exact: true });
    await addTopic.getByLabel("议题名称").fill("公司治理");
    await addTopic.getByLabel("ESG 类别").selectOption("G");
    await addTopic.getByRole("button", { name: "保存议题", exact: true }).click();
    check(await pool.getByRole("button", { name: "全部 22", exact: true }).isVisible()
      && await pool.getByRole("button", { name: "G 5", exact: true }).isVisible() && await scoring.locator("tbody tr").count() === 22,
    "CUSTOM-ADD", "用户可以自行新增公司治理，总数、分类和评分行即时更新");
    await pool.getByRole("button", { name: "编辑公司治理", exact: true }).click();
    const editTopic = page.getByRole("dialog", { name: "编辑议题", exact: true });
    await editTopic.getByLabel("ESG 类别").selectOption("S");
    await editTopic.getByRole("button", { name: "保存议题", exact: true }).click();
    const edited = await save(page, id, "保存草稿");
    const custom = edited.topics.find((topic) => topic.name === "公司治理");
    check(custom?.category === "S" && custom.origin === "用户新增"
      && await pool.getByRole("button", { name: "全部 22", exact: true }).isVisible()
      && await pool.getByRole("button", { name: "S 10", exact: true }).isVisible()
      && await pool.getByRole("button", { name: "G 4", exact: true }).isVisible(), "CUSTOM-EDIT", "编辑类别后计数重新分组，用户新增来源保留");
    await pool.getByRole("button", { name: "编辑公司治理", exact: true }).click();
    await editTopic.getByRole("button", { name: "删除议题", exact: true }).click();
    const remove = page.getByRole("dialog", { name: "删除议题“公司治理”？", exact: true });
    await remove.getByRole("button", { name: "确认删除", exact: true }).click();
    await remove.waitFor({ state: "hidden" });
    await openStep(page, id, 2);
    const afterDelete = await readProject(page, id);
    check(isDeepStrictEqual(afterDelete.topics, blank.topics)
      && await pool.getByRole("button", { name: "全部 21", exact: true }).isVisible()
      && await pool.getByRole("button", { name: "S 9", exact: true }).isVisible(), "CUSTOM-DELETE", "删除自定义议题后刷新恢复 21 项，S 类恢复 9 项");

    const old23 = structuredClone(afterDelete);
    const supplements = [
      { id: "topic-standard-corporate-governance", name: "公司治理", category: "G", origin: "平台补充议题", financialScore: 4.2, impactScore: 4.3, confirmed: true },
      { id: "topic-standard-risk-controls", name: "风险管理与内部控制", category: "G", origin: "平台补充议题", financialScore: 3.9, impactScore: 4.1, confirmed: true },
    ];
    old23.topics = [...old23.topics.map((topic) => ({ ...topic, financialScore: 3, impactScore: 3, confirmed: true })), ...supplements];
    old23.materiality = { ...old23.materiality, includedTopicIds: old23.topics.map((topic) => topic.id), confirmed: true, confirmedAt: "2026-10-26T08:00:00.000Z", reviewStatus: undefined };
    old23.reportSections[0].topics = supplements.map((topic) => topic.name);
    await writeProject(page, old23, id);
    await openStep(page, id, 2);
    check(await pool.getByRole("button", { name: "全部 23", exact: true }).isVisible()
      && await pool.getByRole("button", { name: "G 6", exact: true }).isVisible()
      && await pool.getByRole("button", { name: "编辑公司治理", exact: true }).count() === 1
      && await pool.getByRole("button", { name: "编辑风险管理与内部控制", exact: true }).count() === 1
      && await page.getByRole("button", { name: "已由用户确认", exact: true }).isVisible()
      && isDeepStrictEqual(await readProject(page, id), old23), "LEGACY-23", "已有 23 项项目保留原议题、评分、确认和章节关联");

    await page.goto(base);
    await page.getByRole("button", { name: "打开示例项目", exact: true }).click();
    await page.waitForURL(/\/reports\/public-preview-sample-2025\/step\/1$/);
    await ready(page);
    await page.getByLabel("选择历史报告文件").setInputFiles(path.resolve(__dirname, "../fixtures/phase2/phase2-text.pdf"));
    await page.getByText(/历史报告原件和来源记录已保存/).waitFor();
    const legacy = await readProject(page, sampleId);
    delete legacy.projectKind;
    legacy.dataRequirements[0].topicIds = ["topic-energy"];
    await writeProject(page, legacy, sampleId);
    const beforeFiles = await readProjectFiles(page, sampleId);
    await openStep(page, sampleId, 2);
    check(await pool.getByRole("button", { name: "全部 9", exact: true }).isVisible()
      && await page.getByRole("button", { name: "已由用户确认", exact: true }).isVisible()
      && isDeepStrictEqual(await readProject(page, sampleId), legacy), "LEGACY-LOAD", "旧项目仍为 9 项，原确认、评分与存档保持一致");
    await pool.getByRole("button", { name: "新增议题", exact: true }).click();
    const options = await addTopic.getByLabel("从预设添加").locator("option").allTextContents();
    check(options.length === 21 && !options.some((label) => /公司治理|风险管理与内部控制/.test(label)), "SINGLE-PRESETS", "单项预设只有该项目缺少的交易所议题");
    await addTopic.getByRole("button", { name: "取消", exact: true }).click();

    await pool.getByRole("button", { name: "补齐标准议题", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "补齐标准议题", exact: true });
    await preview.waitFor();
    const previewEnergy = preview.getByRole("checkbox", { name: `补齐${energyName}`, exact: true });
    check(await preview.getByRole("checkbox").count() === 20
      && !await preview.getByRole("checkbox", { name: "补齐污染物排放", exact: true }).count()
      && !await preview.getByRole("checkbox", { name: /补齐公司治理|补齐风险管理与内部控制/ }).count()
      && await preview.getByRole("row").filter({ has: page.getByRole("checkbox", { name: `补齐${energyName}`, exact: true }) }).getByText("能源管理", { exact: true }).isVisible()
      && !await previewEnergy.isChecked() && await preview.getByRole("checkbox", { name: `补齐${dueDiligence}`, exact: true }).isChecked(),
    "SUPPLEMENT-PREVIEW", "同名议题排除，显示相近旧议题并留给用户勾选");
    await previewEnergy.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, "step2-legacy-supplement.png"), animations: "disabled" });
    await preview.getByRole("button", { name: "取消", exact: true }).click();
    check(isDeepStrictEqual(await readProject(page, sampleId), legacy), "CANCEL-UNCHANGED", "取消补齐后项目存档完全一致");

    await pool.getByRole("button", { name: "补齐标准议题", exact: true }).click();
    await preview.waitFor();
    for (const checkbox of await preview.getByRole("checkbox").all()) {
      if (await checkbox.isChecked()) await checkbox.uncheck();
    }
    await previewEnergy.check();
    await preview.getByRole("checkbox", { name: `补齐${dueDiligence}`, exact: true }).check();
    await preview.getByRole("button", { name: "确认补齐 2 项", exact: true }).click();
    await preview.waitFor({ state: "hidden" });
    await openStep(page, sampleId, 2);
    const supplemented = await readProject(page, sampleId);
    const energy = supplemented.topics.find((topic) => topic.name === energyName);
    check(isDeepStrictEqual(supplemented.topics.slice(0, 9), legacy.topics) && supplemented.topics.length === 11
      && energy.financialScore === 0 && supplemented.materiality.includedTopicIds.includes(energy.id)
      && !supplemented.materiality.confirmed && supplemented.materiality.reviewStatus === "待复核" && await confirm.isDisabled(),
    "SUPPLEMENT-PERSIST", "刷新后只有显式选择的两项加入评估，旧评分保留，整组结果待复核");
    for (const key of ["dataRequirements", "facts", "writing", "reportSections"]) {
      assert.deepEqual(supplemented[key], legacy[key], `保留旧项目 ${key}`);
    }
    // Loading a source fills optional parsing fields. Compare its persisted values.
    assert.deepEqual(JSON.parse(JSON.stringify(supplemented.sources)), JSON.parse(JSON.stringify(legacy.sources)), "保留旧项目来源字段");
    assert.deepEqual(await readProjectFiles(page, sampleId), beforeFiles, "保留旧项目原件");
    assert.deepEqual(await readProject(page, id), old23, "独立的历史 23 项存档一致");
    check(true, "PRESERVE-ASSOCIATIONS", "原资料关联、事实、正文及上传文件完整保留，另一项目无变化");

    const pointCount = await points.count();
    await score(page, energyName, "4.8", "4.9");
    const energyPoint = points.filter({ hasText: new RegExp(`${energyName} · 4.8/4.9`) });
    check(await points.count() === pointCount + 1 && await energyPoint.count() === 1 && await confirm.isDisabled(), "SCORE-MATRIX", "评分即时新增矩阵点，仍有未评分议题时不能确认");
    await score(page, dueDiligence, "3.7", "4.0");
    await confirm.click();
    const confirmed = await save(page, sampleId, "保存草稿");
    check(confirmed.materiality.confirmed && !confirmed.materiality.reviewStatus
      && await scoring.getByRole("row").filter({ hasText: energyName }).getByText("已评分", { exact: true }).isVisible(),
    "RECONFIRM", "新增议题录分后可重新确认，评分表与确认结果同步");

    await openStep(page, sampleId, 3);
    await page.getByRole("button", { name: "新增资料", exact: true }).click();
    const materialName = "议题验收能源资料";
    await page.getByLabel("资料名称", { exact: true }).fill(materialName);
    await page.getByRole("checkbox", { name: /^能源利用.*已确认评估/ }).check();
    const collected = await save(page, sampleId, "保存资料");
    const material = collected.dataRequirements.find((item) => item.itemName === materialName);
    check(material?.topicIds.includes(energy.id), "COLLECTION-REFERENCE", "Step 3 使用同一项目议题 ID 保存资料关联");

    await openStep(page, sampleId, 4);
    await page.getByRole("button", { name: "生成建议大纲", exact: true }).click();
    const suggestions = page.getByLabel("大纲建议列表");
    for (const checkbox of await suggestions.getByRole("checkbox").all()) await checkbox.uncheck();
    await suggestions.getByRole("checkbox", { name: energyName, exact: true }).check();
    const outlined = await save(page, sampleId, "采用所选建议（1）");
    const chapter = outlined.reportSections.find((item) => item.title === energyName);
    check(chapter?.topics.includes(energyName) && chapter?.materialIds.includes(material.id), "OUTLINE-REFERENCE", "Step 4 读取新增议题与关联资料，保存到大纲章节");

    await openStep(page, sampleId, 5, `?chapterId=${encodeURIComponent(chapter.id)}`);
    await page.getByRole("tab", { name: "相关资料", exact: true }).click();
    check(await page.getByLabel("章节标题", { exact: true }).inputValue() === energyName
      && await page.getByText(materialName, { exact: true }).isVisible()
      && isDeepStrictEqual(outlined.writing.chapters.slice(0, legacy.writing.chapters.length), legacy.writing.chapters),
    "WRITING-REFERENCE", "Step 5 读取新增章节与同一资料，原正文完整保留");
    check(browserErrors.length === 0, "BROWSER-ERRORS", "Chromium console、page error 和崩溃均为 0");
  } catch (error) {
    failure = error.stack || String(error);
    console.error(failure);
  } finally {
    const pass = results.filter(({ status }) => status === "PASS").length;
    const fail = results.filter(({ status }) => status === "FAIL").length || (failure ? 1 : 0);
    const testedCommit = process.env.TESTED_COMMIT || execFileSync("git", ["rev-parse", "HEAD"], { cwd: path.resolve(__dirname, ".."), encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(output, "results.json"), JSON.stringify({ base, testedCommit, chromium: browser.version(), pass, fail, results, browserErrors, failure }, null, 2) + "\n");
    console.log(`SUMMARY pass=${pass} fail=${fail} browserErrors=${browserErrors.length}`);
    await browser.close();
  }
  if (failure) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
