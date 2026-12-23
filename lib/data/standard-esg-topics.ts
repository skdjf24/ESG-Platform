import type { EsgTopic } from "@/lib/types/esg";

export type StandardEsgTopic = Readonly<Pick<EsgTopic, "id" | "name" | "category"> & {
  origin: "交易所标准议题" | "平台补充议题";
  relatedLegacyNames?: readonly string[];
}>;

// IDs are stored in project assessments and material links. Keep them stable when editing the library.
// Related names are review suggestions for legacy projects and carry no automatic mapping.
const exchangeTopics: readonly Omit<StandardEsgTopic, "origin">[] = [
  { id: "topic-standard-climate-change", category: "E", name: "应对气候变化", relatedLegacyNames: ["气候变化", "碳排放", "温室气体排放"] },
  { id: "topic-standard-pollutant-emissions", category: "E", name: "污染物排放" },
  { id: "topic-standard-waste", category: "E", name: "废弃物处理", relatedLegacyNames: ["废弃物管理", "固体废弃物管理"] },
  { id: "topic-standard-biodiversity", category: "E", name: "生态系统和生物多样性保护", relatedLegacyNames: ["生态与生物多样性", "生物多样性"] },
  { id: "topic-standard-environmental-compliance", category: "E", name: "环境合规管理", relatedLegacyNames: ["环境合规", "环保合规", "环境管理"] },
  { id: "topic-standard-energy", category: "E", name: "能源利用", relatedLegacyNames: ["能源管理", "能源消耗"] },
  { id: "topic-standard-water", category: "E", name: "水资源利用", relatedLegacyNames: ["水资源管理", "用水管理"] },
  { id: "topic-standard-circular-economy", category: "E", name: "循环经济", relatedLegacyNames: ["资源循环利用"] },
  { id: "topic-standard-rural-revitalization", category: "S", name: "乡村振兴" },
  { id: "topic-standard-social-contribution", category: "S", name: "社会贡献", relatedLegacyNames: ["社区参与", "社区发展", "公益慈善"] },
  { id: "topic-standard-innovation", category: "S", name: "创新驱动", relatedLegacyNames: ["研发创新"] },
  { id: "topic-standard-technology-ethics", category: "S", name: "科技伦理" },
  { id: "topic-standard-supply-chain", category: "S", name: "供应链安全", relatedLegacyNames: ["供应链管理"] },
  { id: "topic-standard-sme-treatment", category: "S", name: "平等对待中小企业" },
  { id: "topic-standard-product-safety", category: "S", name: "产品和服务安全与质量", relatedLegacyNames: ["产品安全", "产品质量", "服务质量"] },
  { id: "topic-standard-data-privacy", category: "S", name: "数据安全与客户隐私保护", relatedLegacyNames: ["数据安全", "客户隐私保护", "信息安全"] },
  { id: "topic-standard-employees", category: "S", name: "员工", relatedLegacyNames: ["员工发展", "职业健康与安全", "员工权益", "劳动用工"] },
  { id: "topic-standard-due-diligence", category: "G", name: "尽职调查" },
  { id: "topic-standard-stakeholder-communication", category: "G", name: "利益相关方沟通", relatedLegacyNames: ["利益相关方参与"] },
  { id: "topic-standard-anti-bribery", category: "G", name: "反商业贿赂及反贪污", relatedLegacyNames: ["商业道德", "反腐败", "反贿赂"] },
  { id: "topic-standard-fair-competition", category: "G", name: "反不正当竞争" },
];

export const standardEsgTopics: readonly StandardEsgTopic[] = [
  ...exchangeTopics.map((topic) => ({ ...topic, origin: "交易所标准议题" as const })),
  { id: "topic-standard-corporate-governance", category: "G", name: "公司治理", origin: "平台补充议题" },
  { id: "topic-standard-risk-controls", category: "G", name: "风险管理与内部控制", origin: "平台补充议题", relatedLegacyNames: ["风险管理", "内部控制"] },
];
