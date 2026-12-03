import { ChevronDown, Settings2 } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import type { ZoomDirection } from "./chartViewport";
import { SUB_CHART_DEFINITIONS, type SubChartKey } from "./subChartDefinitions";
import {
  DETAIL_PERIOD_LABELS,
  DETAIL_PERIOD_ORDER,
  DETAIL_PERIOD_VISIBILITY_KEY,
  notifyDetailPeriodVisibilityChange,
  readDetailPeriodVisibility,
  saveDetailPeriodVisibility,
  isDetailLinePeriod, type DetailCandlePeriod, type DetailChartPeriod,
} from "./chartPanelState";
import { DrawingPickerPopover } from "./DrawingLineStyleControls";

export const DEFAULT_SUB_CHARTS: SubChartKey[] = ["volume", "macd"];

const intradayPeriods = ["1分钟", "5分钟"];
const extendedIntradayPeriods = [...intradayPeriods, "15分钟", "30分钟", "60分钟"];
const periods = ["分时", "5日", ...intradayPeriods, "日线", "周线", "月线"];
const detailPeriods = ["分时", "5日", ...extendedIntradayPeriods, "日线", "周线", "月线"];

const periodValues: Partial<Record<string, DetailChartPeriod>> = {
  "日线": "daily",
  "1分钟": "1min",
  "5分钟": "5min",
  "15分钟": "15min",
  "30分钟": "30min",
  "60分钟": "60min",
};

export function ChartPeriodTabs<Period extends string = DetailChartPeriod>({
  label, dailyOnly = false, intradayOnly = false, availableOnly = false, visibleOnly = false, extendedIntraday = false,
  activePeriod = "daily" as Period, onChange, selectablePeriods,
}: {
  label: string;
  dailyOnly?: boolean;
  intradayOnly?: boolean;
  availableOnly?: boolean;
  visibleOnly?: boolean;
  extendedIntraday?: boolean;
  activePeriod?: Period;
  onChange?: (period: Period) => void;
  selectablePeriods?: readonly Period[];
}) {
  return (
    <div className="detail-period-tabs" role="tablist" aria-label={label}>
      {(intradayOnly ? intradayPeriods : extendedIntraday ? detailPeriods : periods)
        .filter((period) => !availableOnly || periodValues[period])
        .filter((period) => !visibleOnly || (periodValues[period]
          && selectablePeriods?.includes(periodValues[period] as Period)))
        .map((period) => {
        const value = periodValues[period];
        const selectedValue = value as Period | undefined;
        const active = selectedValue === activePeriod;
        const available = value !== undefined
          && (!dailyOnly || value === "daily") && (!selectablePeriods || selectablePeriods.includes(selectedValue!));
        const unavailableReason = value === undefined ? "该周期暂未接入"
          : dailyOnly ? "盲测目前仅支持日线" : "当前交易日暂无该周期数据";
        return (
          <button className={`detail-period-tab${active ? " is-active" : ""}`} key={period} type="button"
            role="tab" aria-selected={active} disabled={!available}
            title={available ? undefined : unavailableReason}
            onClick={() => { if (selectedValue && onChange) onChange(selectedValue); }}
            onKeyDown={dailyOnly ? (event) => { if (event.code === "Space") event.stopPropagation(); } : undefined}>
            {period}
          </button>
        );
      })}
    </div>
  );
}

const multiDayChoices = [2, 3, 4, 5, 6, 7, 8, 9, 10];

function MultiDayPeriodTab({ active, count, onSelect, onPointerSelect }: {
  active: boolean;
  count: number;
  onSelect: (days: number) => void;
  onPointerSelect?: () => void;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const menuId = useId();
  const dismiss = useCallback(() => setAnchor(null), []);
  return (
    <>
      <button className={`detail-period-tab detail-multi-day-tab${active ? " is-active" : ""}`} type="button"
        role="tab" aria-selected={active} aria-expanded={Boolean(anchor)} aria-controls={anchor ? menuId : undefined}
        title="选择多日周期" onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}>
        {count}日 <ChevronDown size={10} aria-hidden="true" />
      </button>
      {anchor && <DrawingPickerPopover anchor={anchor} id={menuId} label="多日周期" onDismiss={dismiss}>
        <div className="detail-multi-day-options">
          {multiDayChoices.map((days) => (
            <button key={days} className="detail-drawing-line-option" type="button" aria-pressed={days === count}
              onClick={(event) => {
                onSelect(days);
                dismiss();
                if (event.detail > 0 && onPointerSelect) onPointerSelect();
                else anchor.focus({ preventScroll: true });
              }}>{days}日</button>
          ))}
        </div>
      </DrawingPickerPopover>}
    </>
  );
}

export function DetailChartPeriodControls({
  label, activePeriod, onChange, multiDayCount, onMultiDayChange, onPointerSelect, onCandleIntent,
}: {
  label: string;
  activePeriod: DetailChartPeriod;
  onChange: (period: DetailChartPeriod) => void;
  multiDayCount: number;
  onMultiDayChange: (days: number) => void;
  onPointerSelect?: () => void;
  onCandleIntent?: (period: DetailCandlePeriod, active: boolean) => void;
}) {
  const [visiblePeriods, setVisiblePeriods] = useState(readDetailPeriodVisibility);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [storageError, setStorageError] = useState(false);
  const settingsId = useId();
  const dismiss = useCallback(() => setAnchor(null), []);

  useEffect(() => {
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<DetailChartPeriod[]>).detail;
      if (Array.isArray(detail)) setVisiblePeriods(DETAIL_PERIOD_ORDER.filter((period) => detail.includes(period)));
    };
    const syncStorage = (event: StorageEvent) => {
      if (event.key === DETAIL_PERIOD_VISIBILITY_KEY || event.key === null) setVisiblePeriods(readDetailPeriodVisibility());
    };
    window.addEventListener("starseeker:detail-period-visibility-change", sync);
    window.addEventListener("storage", syncStorage);
    return () => {
      window.removeEventListener("starseeker:detail-period-visibility-change", sync);
      window.removeEventListener("storage", syncStorage);
    };
  }, []);

  const togglePeriod = (period: DetailChartPeriod, checked: boolean) => {
    const next = checked
      ? [...visiblePeriods, period]
      : visiblePeriods.filter((current) => current !== period);
    const ordered = DETAIL_PERIOD_ORDER.filter((current) => next.includes(current));
    setVisiblePeriods(ordered);
    setStorageError(false);
    try {
      saveDetailPeriodVisibility(ordered);
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      setStorageError(true);
      notifyDetailPeriodVisibilityChange(ordered);
    }
  };

  return (
    <div className="detail-chart-period-controls">
      <div className="detail-period-tabs" role="tablist" aria-label={label} data-wheel-scope="local">
        {visiblePeriods.map((period) => period === "multi-day"
          ? <MultiDayPeriodTab key={period} active={period === activePeriod} count={multiDayCount}
            onSelect={onMultiDayChange} onPointerSelect={onPointerSelect} />
          : (
            <button className={`detail-period-tab${period === activePeriod ? " is-active" : ""}`} key={period} type="button"
              role="tab" aria-selected={period === activePeriod} onClick={(event) => {
                onChange(period);
                if (event.detail > 0) onPointerSelect?.();
              }} {...(onCandleIntent && !isDetailLinePeriod(period) ? {
                onPointerEnter: (event: React.PointerEvent<HTMLButtonElement>) => {
                  if (event.pointerType !== "touch") onCandleIntent(period, true);
                },
                onPointerLeave: () => onCandleIntent(period, false),
                onFocus: (event: React.FocusEvent<HTMLButtonElement>) => {
                  if (event.currentTarget.matches(":focus-visible")) onCandleIntent(period, true);
                },
                onBlur: () => onCandleIntent(period, false),
              } : {})}>
              {DETAIL_PERIOD_LABELS[period].replace(" 分钟线", "分钟")}
            </button>
          ))}
      </div>
      <button className={`detail-period-settings-trigger${anchor ? " is-active" : ""}`} type="button"
        aria-label="周期显示设置" title="周期显示设置" aria-haspopup="true" aria-expanded={Boolean(anchor)}
        aria-controls={anchor ? settingsId : undefined}
        onClick={(event) => setAnchor((current) => current ? null : event.currentTarget)}>
        <Settings2 size={14} aria-hidden="true" />
      </button>
      {anchor && <DrawingPickerPopover anchor={anchor} id={settingsId} label="周期显示设置" onDismiss={dismiss}>
        <div className="detail-period-visibility-list">
          {DETAIL_PERIOD_ORDER.map((period) => (
            <label key={period}>
              <input type="checkbox" checked={visiblePeriods.includes(period)}
                onChange={(event) => togglePeriod(period, event.currentTarget.checked)} />
              <span>{period === "multi-day" ? `${multiDayCount}日` : DETAIL_PERIOD_LABELS[period]}</span>
            </label>
          ))}
          {storageError && <span className="detail-period-visibility-error" role="status">设置仅在当前页面生效</span>}
        </div>
      </DrawingPickerPopover>}
    </div>
  );
}

type ViewToolProps = {
  locked: boolean;
  canLock: boolean;
  canZoomIn: boolean;
  canZoomOut: boolean;
  onToggleLock: () => void;
  onZoom: (direction: ZoomDirection) => void;
};

export function ChartViewTools({ locked, canLock, canZoomIn, canZoomOut, onToggleLock, onZoom }: ViewToolProps) {
  const lockLabel = locked ? "解除视角锁定" : "锁定当前视角";
  return (
    <>
      <button className={`detail-tool-button detail-lock-button${locked ? " is-active" : ""}`} type="button"
        onClick={onToggleLock} disabled={!canLock} title={lockLabel} aria-label={lockLabel} aria-pressed={locked}>
        {locked ? "已锁定" : "锁定"}
      </button>
      <button className="detail-tool-button" type="button" onClick={() => onZoom("in")} disabled={!canZoomIn}
        title="放大" aria-label="放大">＋</button>
      <button className="detail-tool-button" type="button" onClick={() => onZoom("out")} disabled={!canZoomOut}
        title="缩小" aria-label="缩小">－</button>
    </>
  );
}

export function SubChartToolbar({ active, onChange }: {
  active: SubChartKey[];
  onChange: (next: SubChartKey[]) => void;
}) {
  const toggle = (key: SubChartKey) => {
    const selected = new Set(active);
    if (selected.has(key)) selected.delete(key);
    else selected.add(key);
    onChange(SUB_CHART_DEFINITIONS.map(({ key }) => key).filter((key) => selected.has(key)));
  };

  return (
    <div className="detail-subchart-toolbar" role="group" aria-label="副图选择">
      {SUB_CHART_DEFINITIONS.map(({ key, label }) => (
        <button key={key} type="button" className={`detail-subchart-toggle${active.includes(key) ? " is-active" : ""}`}
          aria-pressed={active.includes(key)} onClick={() => toggle(key)}>{label}</button>
      ))}
    </div>
  );
}
