import {
  Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type FormEvent, type KeyboardEvent,
} from "react";
import type { DetailContext, DetailItem, DetailListSource } from "../app/detailNavigation";
import { formatChange, marketChangeClass } from "../app/marketFormat";
import {
  deleteCustomCondition,
  fetchSelectionConditions,
  runSelection,
  saveCustomCondition,
  type ConditionDefinition,
  type ConditionSide,
  type ConditionUse,
  type CustomCondition,
  type ForwardHorizon,
  type SelectionStatistics,
  type SelectionPeriod,
  type SelectionRequest,
  type SelectionResult,
  type SelectionRun,
} from "../app/selectionApi";
import "../styles/selection-page.css";

const periodOptions: Array<{ value: SelectionPeriod; label: string }> = [
  { value: "daily", label: "日线" },
  { value: "weekly", label: "周线" },
  { value: "monthly", label: "月线" },
];

function labelForPeriod(period: SelectionPeriod): string {
  return periodOptions.find((option) => option.value === period)?.label ?? period;
}

function conditionSettingsLabel(condition: ConditionUse, definition?: ConditionDefinition): string {
  const periodLabel = labelForPeriod(condition.period);
  return definition?.indicator?.startsWith("sma")
    ? `${periodLabel} · ${condition.fast_window}/${condition.slow_window}`
    : periodLabel;
}
const statisticHorizons: Array<{ key: ForwardHorizon; label: string }> = [
  { key: "3", label: "3 日" },
  { key: "5", label: "5 日" },
  { key: "10", label: "10 日" },
];
const customCodeExample = `def evaluate(context):
    close = context["close"]
    fast = context["sma"](close, 5)
    slow = context["sma"](close, 20)
    return context["cross_up"](fast, slow)`;

function defaultRange(): { start: string; end: string } {
  const year = new Date().getFullYear();
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

function SelectionDateField({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="selection-field selection-date-field">
      <input type="date" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} required />
      {!value && <span className="selection-date-placeholder" aria-hidden="true">{label}</span>}
    </label>
  );
}

function makeKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

function firstHit(item: SelectionResult): string {
  return item.hits.reduce((earliest, hit) => hit.start_date < earliest ? hit.start_date : earliest, item.hits[0]?.start_date ?? "");
}

function hitCount(results: SelectionResult[]): number {
  return results.reduce((total, result) => total + result.hits.length, 0);
}

function formatReturn(value: number | null): string {
  return formatChange(value, "%");
}

function formatWinRate(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)}%`;
}

function StockHorizonStatistics({ statistics, horizon }: {
  statistics: SelectionStatistics;
  horizon: ForwardHorizon;
}) {
  const item = statistics[horizon];
  const average = formatReturn(item.average_return_pct);
  const median = formatReturn(item.median_return_pct);
  const winRate = formatWinRate(item.win_rate_pct);
  const title = `${horizon} 日后：平均 ${average}，中位数 ${median}，上涨比例 ${winRate}，样本 ${item.sample_count}`;
  return (
    <td>
      <div className="selection-stock-stat" title={title}>
        <strong className={marketChangeClass(item.average_return_pct)}>{average}</strong>
        <span>中位 <span className={marketChangeClass(item.median_return_pct)}>{median}</span></span>
        <small>上涨 {winRate} · n={item.sample_count}</small>
      </div>
    </td>
  );
}

function asDetailItem(item: SelectionResult, period: SelectionPeriod): DetailItem {
  return {
    symbol: item.symbol,
    name: item.name ?? undefined,
    anchorDate: firstHit(item),
    initialPeriod: period,
    signalRanges: item.hits.map((hit) => ({
      startDate: hit.start_date,
      endDate: hit.end_date,
      kind: hit.kind,
      complete: hit.complete,
      signalClose: hit.signal_close,
      forwardReturns: hit.forward_returns,
      labels: [...new Set([...hit.start_labels, ...hit.end_labels])],
    })),
  };
}

const SELECTION_ROW_HEIGHT = 48;
const SELECTION_HEADER_HEIGHT = 33;
const SELECTION_BUFFER_ROWS = 8;
const selectionTableSizing = {
  "--selection-row-height": `${SELECTION_ROW_HEIGHT}px`,
  "--selection-header-height": `${SELECTION_HEADER_HEIGHT}px`,
} as CSSProperties;

function SelectionTableSpacer({ rows }: { rows: number }) {
  return rows > 0 ? (
    <tr className="selection-table-spacer" aria-hidden="true">
      <td colSpan={8} style={{ height: rows * SELECTION_ROW_HEIGHT }} />
    </tr>
  ) : null;
}

const SelectionResultsTable = memo(function SelectionResultsTable({ active, run, onOpenDetail }: {
  active: boolean;
  run: SelectionRun;
  onOpenDetail: (context: DetailContext) => void;
}) {
  const { results } = run;
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollPosition = useRef({ top: 0, left: 0 });
  const pendingFocus = useRef<number | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 0 });
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const visibleStart = Math.floor(viewport.top / SELECTION_ROW_HEIGHT);
  const visibleEnd = Math.ceil((viewport.top + Math.max(0, viewport.height - SELECTION_HEADER_HEIGHT)) / SELECTION_ROW_HEIGHT);
  const start = Math.max(0, visibleStart - SELECTION_BUFFER_ROWS);
  const end = Math.min(results.length, visibleEnd + SELECTION_BUFFER_ROWS);
  const visibleIndexes = Array.from({ length: end - start }, (_, offset) => start + offset);
  // 滚轮离开当前焦点时保留该行，键盘仍可从这只股票继续浏览。
  if (focusedIndex !== null) {
    if (focusedIndex < start) visibleIndexes.unshift(focusedIndex);
    if (focusedIndex >= end) visibleIndexes.push(focusedIndex);
  }

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!active || !root) return;
    root.scrollTop = scrollPosition.current.top;
    root.scrollLeft = scrollPosition.current.left;
    const measure = () => {
      const top = root.scrollTop;
      const height = root.clientHeight;
      scrollPosition.current = { top, left: root.scrollLeft };
      setViewport((current) => current.top === top && current.height === height ? current : { top, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [active]);

  useLayoutEffect(() => {
    if (pendingFocus.current === null) return;
    const target = scrollRef.current?.querySelector<HTMLButtonElement>(
      `[data-result-index="${pendingFocus.current}"] button`,
    );
    if (!target) return;
    pendingFocus.current = null;
    target.focus({ preventScroll: true });
  }, [viewport]);

  const openDetail = (selected: SelectionResult) => {
    const source: DetailListSource = {
      id: `selection:${run.id}`,
      getAdjacent: async (symbol, direction, signal) => {
        if (signal.aborted) throw new DOMException("请求已取消", "AbortError");
        const currentIndex = results.findIndex((item) => item.symbol === symbol);
        const next = results[currentIndex + (direction === "next" ? 1 : -1)];
        return next ? asDetailItem(next, run.request.initial_period) : null;
      },
    };
    onOpenDetail({ ...asDetailItem(selected, run.request.initial_period), source });
  };

  const handleRowKey = (event: KeyboardEvent<HTMLTableRowElement>, index: number) => {
    if (event.key !== "Tab") return;
    const next = index + (event.shiftKey ? -1 : 1);
    if (next < 0 || next >= results.length || visibleIndexes.includes(next)) return;
    const root = scrollRef.current;
    if (!root) return;
    event.preventDefault();
    pendingFocus.current = next;
    root.scrollTop = next * SELECTION_ROW_HEIGHT;
    scrollPosition.current.top = root.scrollTop;
    setViewport({ top: root.scrollTop, height: root.clientHeight });
  };

  return (
    <div className="selection-table-scroll" style={selectionTableSizing} ref={scrollRef} onScroll={(event) => {
      if (!active) return;
      const { scrollTop: top, scrollLeft: left } = event.currentTarget;
      scrollPosition.current = { top, left };
      setViewport((current) => current.top === top ? current : { ...current, top });
    }}>
      <table className="selection-table" aria-rowcount={results.length + 1}>
        <thead><tr aria-rowindex={1}><th>代码</th><th>名称</th><th>命中次数</th><th>首次命中</th><th>条件标签</th><th>3 日后</th><th>5 日后</th><th>10 日后</th></tr></thead>
        <tbody onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedIndex(null);
        }}>
          {visibleIndexes.map((index, offset) => {
            const item = results[index];
            const code = item.symbol.split(".")[0];
            const labels = [...new Set(item.hits.flatMap(({ start_labels, end_labels }) => [...start_labels, ...end_labels]))];
            const gap = index - (visibleIndexes[offset - 1] ?? -1) - 1;
            return (
              <Fragment key={item.symbol}>
                <SelectionTableSpacer rows={gap} />
                <tr className="selection-stock-row" aria-rowindex={index + 2} data-result-index={index}
                  onClick={() => openDetail(item)} onKeyDown={(event) => handleRowKey(event, index)}>
                  <td className="selection-code">
                    <button type="button" className="selection-row-button" onFocus={() => setFocusedIndex(index)}
                      aria-label={`打开 ${code} 详情，${item.hits.length} 次命中`}>{code}</button>
                  </td>
                  <td className="selection-stock-name" title={item.name ?? undefined}>{item.name ?? "—"}</td>
                  <td>{item.hits.length}</td>
                  <td>{firstHit(item)}</td>
                  <td><div className="selection-tag-list" title={labels.join("、")}>{labels.map((label) => <span key={label}>{label}</span>)}</div></td>
                  {statisticHorizons.map(({ key }) => <StockHorizonStatistics key={key} statistics={item.statistics} horizon={key} />)}
                </tr>
              </Fragment>
            );
          })}
          <SelectionTableSpacer rows={results.length - (visibleIndexes.at(-1) ?? -1) - 1} />
        </tbody>
      </table>
    </div>
  );
});

export default function SelectionPage({ active, onOpenDetail }: {
  active: boolean;
  onOpenDetail: (context: DetailContext) => void;
}) {
  const range = useMemo(defaultRange, []);
  const [fixedConditions, setFixedConditions] = useState<ConditionDefinition[]>([]);
  const [customConditions, setCustomConditions] = useState<CustomCondition[]>([]);
  const [startConditions, setStartConditions] = useState<ConditionUse[]>([]);
  const [endConditions, setEndConditions] = useState<ConditionUse[]>([]);
  const [startDate, setStartDate] = useState(range.start);
  const [endDate, setEndDate] = useState(range.end);
  const [datePreset, setDatePreset] = useState(() => String(new Date().getFullYear()));
  const [durationBars, setDurationBars] = useState<number | null>(null);
  const [durationPeriod, setDurationPeriod] = useState<SelectionPeriod>("daily");
  const [configCollapsed, setConfigCollapsed] = useState(false);
  const [run, setRun] = useState<SelectionRun | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [targetSide, setTargetSide] = useState<ConditionSide>("start");
  const [expandedCondition, setExpandedCondition] = useState<{ side: ConditionSide; key: string } | null>(null);
  const [editor, setEditor] = useState<{
    id?: string;
    name: string;
    code: string;
    side: ConditionSide;
    originalSide?: ConditionSide;
    useKey?: string;
  } | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const currentYear = new Date().getFullYear();
  const quickYears = [currentYear, currentYear - 1, currentYear - 2];
  const fixedById = useMemo(() => new Map(fixedConditions.map((item) => [item.id, item])), [fixedConditions]);
  const customById = useMemo(() => new Map(customConditions.map((item) => [item.id, item])), [customConditions]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingCatalog(true);
    void fetchSelectionConditions(controller.signal)
      .then(({ fixed, custom }) => {
        if (controller.signal.aborted) return;
        setFixedConditions(fixed);
        setCustomConditions(custom);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "读取选股条件失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingCatalog(false);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => () => requestRef.current?.abort(), []);

  const definitionFor = (id: string): ConditionDefinition | CustomCondition | undefined => fixedById.get(id) ?? customById.get(id);
  const setSideConditions = (side: ConditionSide, update: (items: ConditionUse[]) => ConditionUse[]) => {
    if (side === "start") setStartConditions(update);
    else setEndConditions(update);
    setRun(null);
  };

  const addCondition = (id: string, side = targetSide) => {
    const target = side === "start" ? startConditions : endConditions;
    if (target.length >= 12) {
      setError(`${side === "start" ? "开始" : "结束"}区最多添加 12 个条件`);
      return;
    }
    const next = {
      key: makeKey(),
      condition_id: id,
      period: "daily" as SelectionPeriod,
      fast_window: 5,
      slow_window: 20,
    };
    setSideConditions(side, (current) => [...current, next]);
    if (side === "end") setDurationBars(null);
    setModalOpen(false);
    setError(null);
  };

  const updateCondition = (side: ConditionSide, key: string, patch: Partial<ConditionUse>) => {
    setSideConditions(side, (items) => items.map((item) => item.key === key ? { ...item, ...patch } : item));
  };

  const removeCondition = (side: ConditionSide, key: string) => {
    setSideConditions(side, (items) => items.filter((item) => item.key !== key));
  };

  const openEditor = (side: ConditionSide, condition?: CustomCondition, useKey?: string) => {
    setModalOpen(true);
    setEditor({
      id: condition?.id,
      name: condition?.name ?? "",
      code: condition?.code ?? customCodeExample,
      side,
      originalSide: condition && useKey ? side : undefined,
      useKey,
    });
  };

  const saveEditor = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editor || pending) return;
    setPending(true);
    setError(null);
    try {
      const saved = await saveCustomCondition({ name: editor.name, code: editor.code }, editor.id);
      setCustomConditions((items) => items.some((item) => item.id === saved.id)
        ? items.map((item) => item.id === saved.id ? saved : item)
        : [...items, saved]);
      setRun(null);
      if (!editor.id) {
        addCondition(saved.id, editor.side);
      } else if (editor.useKey && editor.originalSide && editor.side !== editor.originalSide) {
        const sourceItems = editor.originalSide === "start" ? startConditions : endConditions;
        const selected = sourceItems.find((item) => item.key === editor.useKey);
        if (selected) {
          setSideConditions(editor.originalSide, (items) => items.filter((item) => item.key !== editor.useKey));
          setSideConditions(editor.side, (items) => [...items, selected]);
          if (editor.side === "end") setDurationBars(null);
        }
        setModalOpen(false);
        setRun(null);
      }
      setEditor(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存自定义条件失败");
    } finally {
      setPending(false);
    }
  };

  const removeCustomDefinition = async (condition: CustomCondition) => {
    if (!window.confirm(`删除自定义条件“${condition.name}”？`)) return;
    try {
      await deleteCustomCondition(condition.id);
      setCustomConditions((items) => items.filter((item) => item.id !== condition.id));
      setStartConditions((items) => items.filter((item) => item.condition_id !== condition.id));
      setEndConditions((items) => items.filter((item) => item.condition_id !== condition.id));
      setRun(null);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "删除自定义条件失败");
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || startConditions.length === 0) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const request: SelectionRequest = {
      start_date: startDate,
      end_date: endDate,
      start_conditions: startConditions,
      end_conditions: endConditions,
      duration_bars: endConditions.length ? null : durationBars,
      duration_period: durationPeriod,
      initial_period: startConditions[0]?.period ?? "daily",
    };
    setPending(true);
    setError(null);
    void runSelection(request, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setRun(next);
        setConfigCollapsed(true);
      })
      .catch((caught) => {
        if (!controller.signal.aborted) setError(caught instanceof Error ? caught.message : "选股扫描失败");
      })
      .finally(() => {
        if (requestRef.current === controller) {
          requestRef.current = null;
          setPending(false);
        }
      });
  };

  const totalHits = useMemo(() => run ? hitCount(run.results) : 0, [run]);

  return (
    <section className="selection-page" hidden={!active} aria-label="选股工作台">
      <header className="selection-header">
        <div>
          <span className="selection-eyebrow">HISTORICAL SCREENER</span>
          <h1>选股工作台</h1>
          <p>设置开始与结束条件，按历史行情逐日筛选。</p>
        </div>
        <div className="selection-header-actions">
          <button className="selection-secondary-button" type="button" disabled={pending}
            onClick={() => { setConfigCollapsed(false); setEditor(null); setModalOpen(true); }}>
            添加条件
          </button>
          <button className="selection-primary-button" type="submit" form="selection-scan-form" disabled={pending || loadingCatalog || startConditions.length === 0}>
            {pending ? "正在筛选…" : "开始筛选"}
          </button>
        </div>
      </header>

      <form id="selection-scan-form" className="selection-config" onSubmit={submit} onInvalid={() => setConfigCollapsed(false)}>
        <div className="selection-config-heading">
          {configCollapsed ? (
            <div className="selection-config-summary" aria-label="筛选条件摘要">
              <div><span>日期</span><strong>{startDate || "未设开始日"} 至 {endDate || "未设结束日"}</strong></div>
              {(["start", "end"] as const).map((side) => {
                const conditions = side === "start" ? startConditions : endConditions;
                const emptyLabel = side === "start" ? "未设置" : durationBars === null
                  ? "仅标记起始信号"
                  : `起始后延伸 ${durationBars} 根 K 线（${labelForPeriod(durationPeriod)}）`;
                return (
                  <div key={side}>
                    <span>{side === "start" ? "起始" : "收束"}</span>
                    {!conditions.length ? <strong>{emptyLabel}</strong> : conditions.map((condition) => {
                      const definition = definitionFor(condition.condition_id);
                      return (
                        <strong className="selection-summary-chip" key={condition.key}>
                          {definition?.name ?? "条件已删除"} <small>{conditionSettingsLabel(condition, definition)}</small>
                        </strong>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          ) : <strong>筛选条件</strong>}
          <button type="button" className="selection-inline-button selection-config-toggle"
            aria-expanded={!configCollapsed} aria-controls="selection-config-fields"
            onClick={() => setConfigCollapsed(!configCollapsed)}>
            {configCollapsed ? "展开条件" : "收起条件"}
          </button>
        </div>
        <fieldset className="selection-config-fields" id="selection-config-fields" hidden={configCollapsed} disabled={pending}
          aria-label="筛选条件设置">
          <div className="selection-date-range">
            <div className="selection-date-presets" role="group" aria-label="快速选择日期范围">
              {quickYears.map((year) => {
                const value = String(year);
                return (
                  <button
                    className={`selection-date-preset${datePreset === value ? " is-active" : ""}`}
                    type="button"
                    key={year}
                    aria-pressed={datePreset === value}
                    onClick={() => {
                      setDatePreset(value);
                      setStartDate(`${value}-01-01`);
                      setEndDate(`${value}-12-31`);
                      setRun(null);
                    }}
                  >
                    {year}年
                  </button>
                );
              })}
              <button
                className={`selection-date-preset${datePreset === "custom" ? " is-active" : ""}`}
                type="button"
                aria-pressed={datePreset === "custom"}
                onClick={() => { setDatePreset("custom"); setRun(null); }}
              >
                自定义
              </button>
            </div>
            {datePreset === "custom" ? (
              <div className="selection-custom-date-range">
                <SelectionDateField label="开始日期" value={startDate} onChange={(value) => { setStartDate(value); setRun(null); }} />
                <span className="selection-date-separator" aria-hidden="true">-</span>
                <SelectionDateField label="结束日期" value={endDate} onChange={(value) => { setEndDate(value); setRun(null); }} />
              </div>
            ) : null}
            <span className="selection-date-hint">仅使用当时已经收盘的 K 线</span>
          </div>

          <div className="selection-condition-zones">
            {(["start", "end"] as const).map((side) => {
              const conditions = side === "start" ? startConditions : endConditions;
              const expanded = expandedCondition?.side === side
                ? conditions.find((item) => item.key === expandedCondition.key)
                : undefined;
              const expandedDefinition = expanded ? definitionFor(expanded.condition_id) : undefined;
              const expandedIsCustom = expandedDefinition?.kind === "custom";
              const expandedIsSma = expandedDefinition?.kind === "fixed" && expandedDefinition.indicator?.startsWith("sma");
              return (
                <section className={`selection-condition-zone is-${side}`} key={side} aria-labelledby={`selection-${side}-title`}>
                  <div className="selection-zone-heading">
                    <div>
                      <strong id={`selection-${side}-title`}>{side === "start" ? "起始条件" : "收束条件"}</strong>
                      <small>{conditions.length ? "所有条件都满足时触发 · 双击标签设置" : side === "start" ? "至少添加一个条件" : ""}</small>
                    </div>
                    <button className="selection-inline-button" type="button" onClick={() => { setTargetSide(side); setEditor(null); setModalOpen(true); }}>
                      + 添加条件
                    </button>
                  </div>
                  {conditions.length ? (
                    <div className="selection-condition-list">
                      {conditions.map((condition) => {
                        const definition = definitionFor(condition.condition_id);
                        const isCustom = definition?.kind === "custom";
                        const summary = conditionSettingsLabel(condition, definition);
                        const isExpanded = expandedCondition?.side === side && expandedCondition.key === condition.key;
                        return (
                          <div
                            className={`selection-condition-chip${isCustom ? " is-custom" : ""}${isExpanded ? " is-expanded" : ""}`}
                            key={condition.key}
                            role="group"
                            tabIndex={0}
                            aria-label={`${definition?.name ?? "条件已删除"}，${summary}，双击设置`}
                            aria-expanded={isExpanded}
                            title="双击设置"
                            onDoubleClick={(event) => {
                              if ((event.target as HTMLElement).closest("button")) return;
                              setExpandedCondition({ side, key: condition.key });
                            }}
                            onKeyDown={(event) => {
                              if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
                              event.preventDefault();
                              setExpandedCondition({ side, key: condition.key });
                            }}
                          >
                            <strong className="selection-condition-chip-name">{definition?.name ?? "条件已删除"}</strong>
                            <span className="selection-condition-chip-meta">{summary}</span>
                            <button type="button" className="selection-remove-button" aria-label="从条件区移除" title="从条件区移除"
                              onClick={() => {
                                removeCondition(side, condition.key);
                                if (isExpanded) setExpandedCondition(null);
                              }}>×</button>
                          </div>
                        );
                      })}
                    </div>
                  ) : side === "start" ? (
                    <div className="selection-zone-empty">添加一个或多个条件，全部满足时触发。</div>
                  ) : durationBars === null ? (
                    <div className="selection-zone-empty">未设置收束条件时，默认只标记起始信号。</div>
                  ) : (
                    <div className="selection-duration-row">
                      <span>起始后延伸</span>
                      <input className="selection-duration-input" type="number" min="1" max="120" value={durationBars}
                        onChange={(event) => { setDurationBars(Number(event.target.value)); setRun(null); }} aria-label="延伸根数" required />
                      <span>根</span>
                      <select className="selection-duration-period" value={durationPeriod} onChange={(event) => {
                        setDurationPeriod(event.target.value as SelectionPeriod);
                        setRun(null);
                      }} aria-label="延伸周期">
                        {periodOptions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                      </select>
                      <button type="button" className="selection-inline-button"
                        onClick={() => { setDurationBars(null); setRun(null); }}>移除延伸</button>
                    </div>
                  )}
                  {expanded && expandedDefinition ? (
                    <div className="selection-condition-detail">
                      <div className="selection-condition-detail-heading">
                        <strong>{expandedDefinition.name} 设置</strong>
                        <button type="button" className="selection-inline-button" onClick={() => setExpandedCondition(null)}>收起</button>
                      </div>
                      <div className="selection-condition-detail-controls">
                        <label className="selection-field selection-period-field">
                          <span>周期</span>
                          <select value={expanded.period} disabled={pending} onChange={(event) => updateCondition(side, expanded.key, { period: event.target.value as SelectionPeriod })}>
                            {periodOptions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                          </select>
                        </label>
                        {expandedIsSma ? <>
                          <label className="selection-field selection-window-field">
                            <span>快线</span>
                            <input type="number" min="2" max="60" value={expanded.fast_window} disabled={pending}
                              onChange={(event) => updateCondition(side, expanded.key, { fast_window: Number(event.target.value) })} />
                          </label>
                          <label className="selection-field selection-window-field">
                            <span>慢线</span>
                            <input type="number" min={expanded.fast_window + 1} max="240" value={expanded.slow_window} disabled={pending}
                              onChange={(event) => updateCondition(side, expanded.key, { slow_window: Number(event.target.value) })} />
                          </label>
                        </> : null}
                        {expandedIsCustom ? (
                          <div className="selection-condition-actions">
                            <button type="button" className="selection-inline-button" onClick={() => openEditor(side, expandedDefinition as CustomCondition, expanded.key)}>编辑名称与代码</button>
                            <button type="button" className="selection-inline-button is-danger" onClick={() => void removeCustomDefinition(expandedDefinition as CustomCondition)}>删除自定义</button>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
          <p className="selection-data-note">固定条件的定义不可修改；自定义条件名称和代码保存在本机。筛选结果只在当前页面保留，不写入历史记录。</p>
        </fieldset>
      </form>

      {error ? <div className="selection-error" role="alert">{error}</div> : null}
      {run ? (
        <div className="selection-results">
          <div className="selection-result-summary">
            <div><span>命中股票</span><strong>{run.results.length.toLocaleString()}</strong></div>
            <div><span>命中次数</span><strong>{totalHits.toLocaleString()}</strong></div>
            {!configCollapsed && <>
              <div><span>开始条件</span><strong>{run.condition_names.join(" + ")}</strong></div>
              <div><span>扫描区间</span><strong>{run.request.start_date} — {run.request.end_date}</strong></div>
            </>}
          </div>
          <section className="selection-statistics-overview" aria-label="全部股票命中统计">
            <div className="selection-section-heading">
              <div><strong>全部命中统计</strong><span>每次命中等权计算 · 信号日收盘价起算后续日 K</span></div>
            </div>
            <div className="selection-statistics-grid">
              {statisticHorizons.map(({ key, label }) => {
                const statistics = run.statistics[key];
                return (
                  <article className="selection-statistics-card" key={key}>
                    <div className="selection-statistics-card-heading">
                      <span>{label}后涨幅</span>
                      <strong className={marketChangeClass(statistics.average_return_pct)}>{formatReturn(statistics.average_return_pct)}</strong>
                    </div>
                    <dl>
                      <div><dt>中位数</dt><dd className={marketChangeClass(statistics.median_return_pct)}>{formatReturn(statistics.median_return_pct)}</dd></div>
                      <div><dt>上涨比例</dt><dd>{formatWinRate(statistics.win_rate_pct)}</dd></div>
                      <div><dt>有效样本</dt><dd>{statistics.sample_count.toLocaleString()}</dd></div>
                    </dl>
                  </article>
                );
              })}
            </div>
          </section>
          <section className="selection-stock-results" aria-label="命中股票列表">
            <div className="selection-section-heading"><div><strong>命中股票</strong><span>每只股票按全部命中汇总；进入详情后悬浮命中色带可查看单次统计</span></div></div>
            {run.results.length ? (
              <SelectionResultsTable key={run.id} active={active} run={run} onOpenDetail={onOpenDetail} />
            ) : (
              <div className="selection-empty-state"><strong>这段时间没有命中结果</strong><span>可以调整日期范围、条件或参数后再运行。</span></div>
            )}
          </section>
        </div>
      ) : (
        <div className="selection-welcome">
          <div className="selection-welcome-mark">S</div>
          <strong>设置条件后开始筛选</strong>
          <span>每个条件独立选择日线、周线或月线。开始区和结束区内的条件都按“全部满足”组合。</span>
        </div>
      )}

      {modalOpen ? (
        <div className="selection-modal-backdrop">
          <section className="selection-modal" role="dialog" aria-modal="true" aria-labelledby="selection-modal-title">
            <header className="selection-modal-heading">
              <div><span className="selection-eyebrow">CONDITION LIBRARY</span><h2 id="selection-modal-title">添加条件</h2></div>
              <button type="button" className="selection-remove-button" aria-label="关闭" onClick={() => { setModalOpen(false); setEditor(null); }}>×</button>
            </header>
            <div className="selection-modal-side-picker" role="group" aria-label="选择条件区域">
              <button type="button" className={targetSide === "start" ? "is-active" : ""} onClick={() => setTargetSide("start")}>添加到开始区</button>
              <button type="button" className={targetSide === "end" ? "is-active" : ""} onClick={() => setTargetSide("end")}>添加到结束区</button>
            </div>
            {editor ? (
              <form className="selection-custom-editor" onSubmit={saveEditor}>
                <div className="selection-editor-heading"><strong>{editor.id ? "编辑自定义条件" : "编写自定义条件"}</strong>
                  <button type="button" className="selection-inline-button" onClick={() => setEditor(null)}>返回条件库</button></div>
                <label className="selection-field"><span>条件名称</span><input value={editor.name} maxLength={40} required
                  onChange={(event) => setEditor({ ...editor, name: event.target.value })} /></label>
                {!editor.id || editor.useKey ? (
                  <div className="selection-editor-side">
                    <span>{editor.id ? "放入" : "添加到"}</span>
                    <button type="button" className={editor.side === "start" ? "is-active" : ""} onClick={() => setEditor({ ...editor, side: "start" })}>开始区</button>
                    <button type="button" className={editor.side === "end" ? "is-active" : ""} onClick={() => setEditor({ ...editor, side: "end" })}>结束区</button>
                  </div>
                ) : <div className="selection-code-help">修改条件定义后，可返回条件库单独添加到开始区或结束区。</div>}
                <label className="selection-field"><span>Python 条件代码</span>
                  <textarea value={editor.code} maxLength={16_000} spellCheck={false} required
                    onChange={(event) => setEditor({ ...editor, code: event.target.value })} />
                </label>
                <div className="selection-code-help">
                  <strong>可用数据</strong>
                  <code>context["symbol"] / ["period"] / ["bars"] / ["dates"] / ["open"] / ["high"] / ["low"] / ["close"] / ["volume"]</code>
                  <code>context["sma"](values, window) · context["macd"](values) · context["cross_up"](left, right) · context["cross_down"](...)</code>
                  <span>代码需定义 <code>evaluate(context)</code> 并返回与 K 线数量相同的布尔列表；只读已收盘 K 线。</span>
                </div>
                {error ? <div className="selection-error" role="alert">{error}</div> : null}
                <footer><button type="button" className="selection-secondary-button" onClick={() => setEditor(null)}>取消</button>
                  <button type="submit" className="selection-primary-button" disabled={pending}>{pending ? "保存中…" : "保存并添加"}</button></footer>
              </form>
            ) : (
              <div className="selection-condition-library">
                <section>
                  <div className="selection-library-heading"><strong>固定条件</strong><span>算法和名称固定，可调整周期及均线参数</span></div>
                  {fixedConditions.map((condition) => (
                    <article className="selection-library-item" key={condition.id}>
                      <div><strong>{condition.name}</strong><span>{condition.description}</span></div>
                      <button type="button" className="selection-inline-button" onClick={() => addCondition(condition.id)}>添加</button>
                    </article>
                  ))}
                </section>
                {targetSide === "end" && endConditions.length === 0 && durationBars === null && (
                  <section>
                    <div className="selection-library-heading"><strong>按根数收束</strong></div>
                    <article className="selection-library-item">
                      <div><strong>起始后延伸</strong><span>按所选周期的 K 线根数收束区间</span></div>
                      <button type="button" className="selection-inline-button" onClick={() => {
                        setDurationBars(5);
                        setRun(null);
                        setModalOpen(false);
                      }}>添加</button>
                    </article>
                  </section>
                )}
                <section>
                  <div className="selection-library-heading"><strong>自定义条件</strong><span>代码、名称可编辑或删除</span></div>
                  {customConditions.map((condition) => (
                    <article className="selection-library-item" key={condition.id}>
                      <div><strong>{condition.name}</strong><span>本机保存的 Python 条件</span></div>
                      <div className="selection-condition-actions">
                        <button type="button" className="selection-inline-button" onClick={() => addCondition(condition.id)}>添加</button>
                        <button type="button" className="selection-inline-button" onClick={() => openEditor(targetSide, condition)}>编辑</button>
                        <button type="button" className="selection-inline-button is-danger" onClick={() => void removeCustomDefinition(condition)}>删除</button>
                      </div>
                    </article>
                  ))}
                  {customConditions.length === 0 ? <p className="selection-library-empty">还没有自定义条件。</p> : null}
                </section>
                <button type="button" className="selection-create-custom" onClick={() => openEditor(targetSide)}>＋ 编写自定义条件</button>
              </div>
            )}
          </section>
        </div>
      ) : null}
    </section>
  );
}
