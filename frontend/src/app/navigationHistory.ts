import type { DetailContext } from "./detailNavigation";
import type { STRATEGY_REPLAY_SOURCE } from "./replayApi";
import type { SectionId } from "./sections";
import type { TrainingNote } from "./trainingAccountApi";

export type TrainingReplayTarget = { sessionId: string; note?: TrainingNote; source?: typeof STRATEGY_REPLAY_SOURCE };
type SectionEntry = { id: number; sectionId: SectionId; detail: null; replayTarget?: TrainingReplayTarget };
type DetailEntry = {
  id: number;
  sectionId: SectionId;
  detail: DetailContext;
  sessionId: number;
  originEntryId: number;
};

export type NavigationEntry = SectionEntry | DetailEntry;
export type NavigationHistory = {
  entries: NavigationEntry[];
  index: number;
  nextId: number;
};

export function createNavigationHistory(sectionId: SectionId = "overview"): NavigationHistory {
  return { entries: [{ id: 0, sectionId, detail: null }], index: 0, nextId: 1 };
}

export function currentPage(history: NavigationHistory): NavigationEntry {
  return history.entries[history.index];
}

function pushEntry(history: NavigationHistory, entry: NavigationEntry): NavigationHistory {
  return {
    entries: [...history.entries.slice(0, history.index + 1), entry],
    index: history.index + 1,
    nextId: history.nextId + 1,
  };
}

export function pushSection(history: NavigationHistory, sectionId: SectionId): NavigationHistory {
  const current = currentPage(history);
  if (!current.detail && current.sectionId === sectionId && !current.replayTarget) return history;
  return pushEntry(history, { id: history.nextId, sectionId, detail: null });
}

export function pushTrainingReplay(history: NavigationHistory, replayTarget: TrainingReplayTarget): NavigationHistory {
  return pushEntry(history, { id: history.nextId, sectionId: "blindReplay", detail: null, replayTarget });
}

export function pushDetail(history: NavigationHistory, detail: DetailContext): NavigationHistory {
  const current = currentPage(history);
  if (current.detail?.symbol === detail.symbol) return history;
  return pushEntry(history, {
    id: history.nextId,
    sectionId: current.sectionId,
    detail,
    sessionId: current.detail ? current.sessionId : history.nextId,
    originEntryId: current.detail ? current.originEntryId : current.id,
  });
}

export function moveHistory(history: NavigationHistory, offset: -1 | 1): NavigationHistory {
  const index = history.index + offset;
  return index < 0 || index >= history.entries.length ? history : { ...history, index };
}

export function closeDetailSession(history: NavigationHistory): NavigationHistory {
  const current = currentPage(history);
  if (!current.detail) return history;
  const entries = history.entries.filter((entry) => !entry.detail || entry.sessionId !== current.sessionId);
  const index = entries.findIndex((entry) => entry.id === current.originEntryId);
  if (index >= 0) return { ...history, entries, index };
  return {
    entries: [...entries, { id: history.nextId, sectionId: current.sectionId, detail: null }],
    index: entries.length,
    nextId: history.nextId + 1,
  };
}
