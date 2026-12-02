import { useCallback, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import {
  createDefaultMovingAverageSettings,
  getMovingAverageLines,
  MAX_MOVING_AVERAGE_PERIOD,
  MOVING_AVERAGE_COLORS,
  movingAverageIntervalLabel,
  movingAveragePeriodUnit,
  type MovingAverageInterval,
  type MovingAverageSetting,
} from "./movingAverageSettings";

type MovingAverageToolbarProps = {
  settings: MovingAverageSetting[];
  currentValues: Record<string, number | null> | null;
  previousValues: Record<string, number | null> | null;
  onSave: (settings: MovingAverageSetting[]) => void;
  interval?: MovingAverageInterval;
  loading: boolean;
  error: string | null;
  onRetry?: () => void;
};

type DraftSetting = { period: string; enabled: boolean };
type DraftError = { message: string; slot?: number };

function createDraft(settings: MovingAverageSetting[]): DraftSetting[] {
  return settings.map(({ period, enabled }) => ({ period: period?.toString() ?? "", enabled }));
}

function placeSettings(panel: HTMLElement, anchor: HTMLElement) {
  const margin = 8;
  const gap = 4;
  const { clientWidth, clientHeight } = document.documentElement;
  const box = anchor.getBoundingClientRect();
  const below = clientHeight - box.bottom - gap - margin;
  const above = box.top - gap - margin;
  const contentHeight = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
  const openAbove = below < contentHeight && above > below;
  panel.style.maxHeight = `${Math.max(0, openAbove ? above : below)}px`;
  panel.style.top = `${openAbove ? box.top - gap - panel.offsetHeight : box.bottom + gap}px`;
  panel.style.left = `${Math.max(margin, Math.min(box.left, clientWidth - panel.offsetWidth - margin))}px`;
}

export default function MovingAverageToolbar({
  settings, currentValues, previousValues, onSave, interval = "daily", loading, error, onRetry,
}: MovingAverageToolbarProps) {
  const [draft, setDraft] = useState<DraftSetting[] | null>(null);
  const [draftError, setDraftError] = useState<DraftError | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLFormElement>(null);
  const dialogId = useId();
  const titleId = useId();
  const hintId = useId();
  const errorId = useId();
  const open = draft !== null;
  const lines = getMovingAverageLines(settings);
  const intervalLabel = movingAverageIntervalLabel(interval);
  const periodUnit = movingAveragePeriodUnit(interval);
  const directionLabel = periodUnit === "日" ? "较前一交易日" : "较前一根";

  const dismiss = useCallback((restoreFocus = false) => {
    setDraft(null);
    setDraftError(null);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    const anchor = triggerRef.current;
    if (!open || !panel || !anchor) return;
    const fit = () => placeSettings(panel, anchor);
    fit();
    panel.querySelector<HTMLInputElement>('input[type="text"]')?.focus({ preventScroll: true });
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !panel.contains(target) && !anchor.contains(target)) dismiss();
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(panel);
    observer.observe(anchor);
    window.addEventListener("resize", fit);
    document.addEventListener("scroll", fit, true);
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
      document.removeEventListener("scroll", fit, true);
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape, true);
    };
  }, [open, dismiss]);

  const updateDraft = (slot: number, patch: Partial<DraftSetting>) => {
    setDraft((current) => current?.map((setting, index) => index === slot ? { ...setting, ...patch } : setting) ?? null);
    setDraftError(null);
  };

  const showDraftError = (message: string, slot?: number) => {
    setDraftError({ message, slot });
    if (slot !== undefined) panelRef.current?.querySelector<HTMLInputElement>(`[data-ma-slot="${slot}"]`)?.focus();
  };

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draft) return;
    const next: MovingAverageSetting[] = [];
    const periods = new Set<number>();
    for (const [slot, setting] of draft.entries()) {
      const text = setting.period.trim();
      if (text && !/^\d+$/.test(text)) {
        showDraftError(`第 ${slot + 1} 条均线的周期须为 1 至 ${MAX_MOVING_AVERAGE_PERIOD} 的整数`, slot);
        return;
      }
      const period = text ? Number(text) : 0;
      if (!Number.isSafeInteger(period) || period > MAX_MOVING_AVERAGE_PERIOD) {
        showDraftError(`第 ${slot + 1} 条均线的周期须为 1 至 ${MAX_MOVING_AVERAGE_PERIOD} 的整数`, slot);
        return;
      }
      if (period === 0 && setting.enabled) {
        showDraftError(`请填写第 ${slot + 1} 条均线的周期，或取消显示`, slot);
        return;
      }
      if (period > 0 && periods.has(period)) {
        showDraftError(`周期 ${period} 已存在，请使用不同周期`, slot);
        return;
      }
      if (period > 0) periods.add(period);
      next.push({ period: period || null, enabled: setting.enabled });
    }
    try {
      onSave(next);
    } catch (caught) {
      if (!(caught instanceof Error)) throw caught;
      showDraftError(caught.message);
      return;
    }
    dismiss(true);
  };

  return (
    <div className="detail-ma-toolbar" aria-label={`${intervalLabel}均线`}>
      <button
        ref={triggerRef}
        className={`detail-ma-settings-trigger${open ? " is-active" : ""}`}
        type="button"
        aria-label="均线设置"
        title="均线设置"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        onClick={() => {
          if (open) dismiss(true);
          else {
            setDraft(createDraft(settings));
            setDraftError(null);
          }
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m9.5 3-.6 2.2-1.7 1-2.2-.6-2.5 4.3 1.6 1.6v2l-1.6 1.6 2.5 4.3 2.2-.6 1.7 1 .6 2.2h5l.6-2.2 1.7-1 2.2.6 2.5-4.3-1.6-1.6v-2l1.6-1.6L19 5.6l-2.2.6-1.7-1L14.5 3z" />
          <circle cx="12" cy="12.5" r="3" />
        </svg>
      </button>
      <div className="detail-ma-values" data-wheel-scope="local">
        {lines.map(({ slot, period, color }) => {
          const value = currentValues?.[String(period)] ?? null;
          const previous = previousValues?.[String(period)] ?? null;
          const direction = value !== null && previous !== null ? Math.sign(value - previous) : 0;
          const arrow = direction > 0 ? "↑" : direction < 0 ? "↓" : "";
          return (
            <span className="detail-ma-value" style={{ color }} key={slot}
              title={arrow ? `${directionLabel}${direction > 0 ? "上升" : "下降"}` : undefined}>
              MA{period}: {value === null ? "—" : value.toFixed(2)}{arrow}
            </span>
          );
        })}
        {loading && <span className="detail-ma-status" role="status">均线加载中…</span>}
        {error && (
          <span className="detail-ma-status is-error" role="alert" title={error}>
            {onRetry ? <>均线加载失败 <button type="button" onClick={onRetry}>重试</button></> : error}
          </span>
        )}
      </div>
      {draft && createPortal(
        <form ref={panelRef} id={dialogId} className="detail-ma-settings" role="dialog" aria-labelledby={titleId}
          aria-describedby={draftError ? errorId : hintId} data-wheel-scope="local" onSubmit={save} noValidate>
          <header className="detail-ma-settings-header">
            <h2 id={titleId}>均线设置</h2>
            <button type="button" className="detail-ma-close" aria-label="关闭均线设置" title="关闭" onClick={() => dismiss(true)}>×</button>
          </header>
          <p className="detail-ma-settings-hint" id={hintId}>勾选显示；空白或 0 作为预留位。</p>
          <div className="detail-ma-settings-list">
            {draft.map((setting, slot) => (
              <div className="detail-ma-setting" key={slot}>
                <label>
                  <input type="checkbox" checked={setting.enabled} onChange={(event) => {
                    updateDraft(slot, { enabled: event.currentTarget.checked });
                    if (event.currentTarget.checked && !Number(setting.period)) {
                      panelRef.current?.querySelector<HTMLInputElement>(`[data-ma-slot="${slot}"]`)?.focus();
                    }
                  }} />
                  <span className="detail-ma-color" style={{ backgroundColor: MOVING_AVERAGE_COLORS[slot] }} aria-hidden="true" />
                  均线 {slot + 1}
                </label>
                <input type="text" inputMode="numeric" autoComplete="off" aria-label={`第 ${slot + 1} 条均线周期`}
                  aria-invalid={draftError?.slot === slot || undefined} aria-describedby={draftError?.slot === slot ? errorId : undefined}
                  data-ma-slot={slot} value={setting.period} placeholder="预留"
                  onChange={(event) => updateDraft(slot, { period: event.currentTarget.value })} />
                <span className="detail-ma-period-unit">{periodUnit}</span>
              </div>
            ))}
          </div>
          {draftError && <p className="detail-ma-settings-error" id={errorId} role="alert">{draftError.message}</p>}
          <footer className="detail-ma-settings-actions">
            <button type="button" onClick={() => {
              setDraft(createDraft(createDefaultMovingAverageSettings()));
              setDraftError(null);
            }}>恢复默认</button>
            <button type="submit" className="is-primary">确定</button>
          </footer>
        </form>,
        document.body,
      )}
    </div>
  );
}
