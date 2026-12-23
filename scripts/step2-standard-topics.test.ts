import assert from "node:assert/strict";
import test from "node:test";
import { standardEsgTopics } from "@/lib/data/standard-esg-topics";
import { appendSuggestedSections, suggestReportOutline } from "@/lib/project/outline";
import { normalizeProjectData } from "@/lib/project/repository";
import { createBlankProjectData, createSampleProjectData } from "@/lib/project/seed";
import { synchronizeProjectData } from "@/lib/project/synchronize";
import { addPresetTopics, describeTopicSupplement } from "@/lib/project/topics";

const names = {
  E: ["应对气候变化", "污染物排放", "废弃物处理", "生态系统和生物多样性保护", "环境合规管理", "能源利用", "水资源利用", "循环经济"],
  S: ["乡村振兴", "社会贡献", "创新驱动", "科技伦理", "供应链安全", "平等对待中小企业", "产品和服务安全与质量", "数据安全与客户隐私保护", "员工"],
  G: ["尽职调查", "利益相关方沟通", "反商业贿赂及反贪污", "反不正当竞争", "公司治理", "风险管理与内部控制"],
};
const energy = standardEsgTopics.find((topic) => topic.name === "能源利用")!;
const water = standardEsgTopics.find((topic) => topic.name === "水资源利用")!;

test("new projects use the full ordered catalog with stable IDs, correct sources and no scores", () => {
  const first = createBlankProjectData("new-standard-topics");
  const second = createBlankProjectData("another-standard-project");
  for (const [category, expected] of Object.entries(names)) {
    assert.deepEqual(first.topics.filter((topic) => topic.category === category).map((topic) => topic.name), expected);
  }
  assert.equal(first.topics.length, 23);
  assert.equal(new Set(first.topics.map((topic) => topic.id)).size, 23);
  assert.deepEqual(first.topics, second.topics);
  assert.notEqual(first.topics[0], second.topics[0]);
  assert.deepEqual(first.materiality.includedTopicIds, first.topics.map((topic) => topic.id));
  assert.equal(first.materiality.confirmed, false);
  assert.ok(first.topics.every((topic) => topic.financialScore === 0 && topic.impactScore === 0 && !topic.confirmed));
  assert.equal(first.topics.filter((topic) => topic.origin === "交易所标准议题").length, 21);
  assert.deepEqual(first.topics.filter((topic) => topic.origin === "平台补充议题").map((topic) => topic.name), ["公司治理", "风险管理与内部控制"]);
  assert.equal(describeTopicSupplement(first.topics).length, 0);
});

test("reading an older project preserves topics, confirmation and existing associations", () => {
  const earlier = createSampleProjectData("existing-project");
  delete earlier.projectKind;
  earlier.dataRequirements[0].topicIds = ["topic-energy"];
  const stored = JSON.parse(JSON.stringify(earlier));
  const loaded = normalizeProjectData(stored, earlier.projectId);
  assert.equal(loaded.topics.length, 9);
  assert.deepEqual(loaded.topics, earlier.topics);
  assert.deepEqual(loaded.materiality, earlier.materiality);
  assert.deepEqual(loaded.reportSections, earlier.reportSections);
  assert.deepEqual(loaded.dataRequirements[0].topicIds, ["topic-energy"]);
});

test("preview excludes matching IDs and normalized names, and points out similar older topics", () => {
  const earlier = createSampleProjectData("duplicate-check");
  earlier.topics.find((topic) => topic.name === "污染物排放")!.name = "　污染物 排放 ";
  earlier.topics.push({ ...earlier.topics[0], id: water.id, name: "改名后的用水管理" });
  const preview = describeTopicSupplement(earlier.topics);
  assert.ok(!preview.some(({ preset }) => preset.name === "污染物排放" || preset.id === water.id));
  assert.deepEqual(preview.find(({ preset }) => preset.id === energy.id)?.similarTopics.map((topic) => topic.name), ["能源管理"]);
  assert.deepEqual(preview.find(({ preset }) => preset.name === "数据安全与客户隐私保护")?.similarTopics.map((topic) => topic.name), ["数据安全"]);
  assert.deepEqual(preview.find(({ preset }) => preset.name === "员工")?.similarTopics.map((topic) => topic.name), ["职业健康与安全", "员工发展"]);
  assert.ok(preview.find(({ preset }) => preset.name === "反不正当竞争"));
});

test("supplement stores selected additions only and invalidates confirmation through Step 2 synchronization", () => {
  const earlier = createSampleProjectData("supplement-existing");
  earlier.materiality.includedTopicIds = earlier.materiality.includedTopicIds.filter((id) => id !== "topic-safety");
  earlier.dataRequirements[0].topicIds = ["topic-energy"];
  const candidate = addPresetTopics(earlier, [energy.id, energy.id, "missing-preset"], true);
  const { project: after, impacts } = synchronizeProjectData(earlier, candidate, 2);
  assert.deepEqual(after.topics.slice(0, earlier.topics.length), earlier.topics);
  assert.deepEqual(after.topics.at(-1), { id: energy.id, name: energy.name, category: "E", origin: "交易所标准议题", financialScore: 0, impactScore: 0, confirmed: false });
  assert.deepEqual(after.materiality.includedTopicIds, [...earlier.materiality.includedTopicIds, energy.id]);
  assert.equal(after.materiality.confirmed, false);
  assert.equal(after.materiality.confirmedAt, undefined);
  assert.equal(after.materiality.reviewStatus, "待复核");
  assert.equal(after.materiality.revision, earlier.materiality.revision + 1);
  assert.equal(impacts[0].entityId, energy.id);
  assert.ok(impacts[0].targetSteps.includes(3) && impacts[0].targetSteps.includes(4));
  for (const key of ["dataRequirements", "sources", "facts", "resources", "reportSections", "writing", "finalization"] as const) {
    assert.deepEqual(after[key], earlier[key]);
  }
  assert.equal(addPresetTopics(after, [energy.id], true), after);
});

test("a single preset can be restored to the pool while retaining the earlier assessment scope", () => {
  const project = createBlankProjectData("independent-catalog");
  project.topics = project.topics.filter((topic) => topic.id !== energy.id);
  project.materiality.includedTopicIds = project.materiality.includedTopicIds.filter((id) => id !== energy.id);
  const restored = addPresetTopics(project, [energy.id], false);
  assert.equal(restored.topics.length, 23);
  assert.deepEqual(restored.materiality, project.materiality);
  assert.equal(restored.topics.at(-1)?.financialScore, 0);
});

test("a supplemented topic connects its material ID through the outline to a writing chapter", () => {
  const earlier = createSampleProjectData("topic-downstream");
  const project = addPresetTopics(earlier, [energy.id], true);
  const material = { ...project.dataRequirements[0], topicIds: [energy.id] };
  project.dataRequirements[0] = material;
  const suggestion = suggestReportOutline(project).find((item) => item.id === energy.id)!;
  assert.deepEqual(suggestion.topics, [energy.name]);
  assert.deepEqual(suggestion.materialIds, [material.id]);
  const reportSections = appendSuggestedSections(project.reportSections, [suggestion]);
  const { project: after } = synchronizeProjectData(project, { ...project, reportSections }, 4);
  const chapter = after.reportSections.find((section) => section.title === energy.name)!;
  assert.deepEqual(chapter.materialIds, [material.id]);
  assert.equal(after.writing.chapters.find((item) => item.id === chapter.id)?.title, energy.name);
  assert.deepEqual(after.writing.chapters.slice(0, earlier.writing.chapters.length), earlier.writing.chapters);
});
