import { standardEsgTopics, type StandardEsgTopic } from "@/lib/data/standard-esg-topics";
import type { EsgTopic } from "@/lib/types/esg";
import type { ReportProjectData } from "@/lib/types/project-data";

export function unscoredPresetTopic({ id, name, category, origin }: StandardEsgTopic): EsgTopic {
  return { id, name, category, origin, financialScore: 0, impactScore: 0, confirmed: false };
}

export function topicNameKey(name: string) {
  return name.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
}

export function availableTopicPresets(topics: readonly EsgTopic[]) {
  const ids = new Set(topics.map((topic) => topic.id));
  const names = new Set(topics.map((topic) => topicNameKey(topic.name)));
  return standardEsgTopics.filter((preset) => !ids.has(preset.id) && !names.has(topicNameKey(preset.name)));
}

export function describeTopicSupplement(topics: readonly EsgTopic[]) {
  const existing = topics.map((topic) => ({ topic, name: topicNameKey(topic.name) }));
  return availableTopicPresets(topics).map((preset) => {
    const name = topicNameKey(preset.name);
    const aliases = new Set(preset.relatedLegacyNames?.map(topicNameKey));
    const similarTopics = existing.filter((item) => aliases.has(item.name) || (
      item.topic.category === preset.category && item.name.length >= 2
      && (item.name.includes(name) || name.includes(item.name))
    )).map((item) => item.topic);
    return { preset, similarTopics };
  });
}

export function addPresetTopics(project: ReportProjectData, presetIds: readonly string[], includeInAssessment: boolean): ReportProjectData {
  const selected = new Set(presetIds);
  const additions = availableTopicPresets(project.topics).filter((preset) => selected.has(preset.id)).map(unscoredPresetTopic);
  if (!additions.length) return project;
  const { materiality } = project;
  return {
    ...project,
    topics: [...project.topics, ...additions],
    materiality: includeInAssessment ? {
      ...materiality,
      includedTopicIds: [...new Set([...materiality.includedTopicIds, ...additions.map((topic) => topic.id)])],
      confirmed: false,
      confirmedAt: undefined,
      reviewStatus: materiality.confirmed ? "待复核" : materiality.reviewStatus,
    } : materiality,
  };
}

export function topicOriginLabel(topic: EsgTopic) {
  const preset = standardEsgTopics.find((item) => item.id === topic.id);
  return preset && (preset.name !== topic.name || preset.category !== topic.category)
    ? `${topic.origin}（已调整）` : topic.origin;
}

export function describeTopicRemoval(project: ReportProjectData, id: string, savedProject: ReportProjectData) {
  const topic = project.topics.find((item) => item.id === id);
  if (!topic) return undefined;
  // Legacy associations are by name. Keep them if another topic still owns that name.
  const sharedName = project.topics.some((item) => item.id !== id && item.name === topic.name);
  const sections = sharedName ? [] : project.reportSections.filter((item) => item.sourceState !== "upstream-removed" && item.topics.includes(topic.name));
  const included = project.materiality.includedTopicIds.includes(id);
  const scored = topic.financialScore >= 1 || topic.impactScore >= 1;
  const savedTopic = savedProject.topics.find((item) => item.id === id);
  const lastSavedConfirmation = !project.materiality.confirmed && savedProject.materiality.confirmed
    && savedProject.materiality.includedTopicIds.includes(id) && savedTopic
    ? { topic: savedTopic, assessment: savedProject.materiality }
    : undefined;
  const assessmentNeedsReview = included || scored || topic.confirmed || Boolean(lastSavedConfirmation)
    || sections.length > 0;
  return { topic, sections, included, lastSavedConfirmation, assessmentNeedsReview };
}
