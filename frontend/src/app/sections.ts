export type SectionId = "overview" | "watchlist" | "market" | "selection" | "sectors" | "indices" | "blindReplay";

export type AppSection = {
  id: SectionId;
  label: string;
  description: string;
};

export const appSections: AppSection[] = [
  {
    id: "overview",
    label: "全景",
    description: "全景页面占位",
  },
  {
    id: "watchlist",
    label: "自选",
    description: "本地自选标的",
  },
  {
    id: "market",
    label: "个股",
    description: "个股行情列表",
  },
  {
    id: "selection",
    label: "选股",
    description: "历史策略筛选",
  },
  {
    id: "sectors",
    label: "板块",
    description: "板块页面占位",
  },
  {
    id: "indices",
    label: "大盘",
    description: "大盘页面占位",
  },
  {
    id: "blindReplay",
    label: "盲测",
    description: "匿名盘感训练",
  },
];
