import { useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { DailyBar } from "../../app/detailApi";
import DrawingAuxiliaryControls from "./DrawingAuxiliaryControls";
import DrawingLineStyleControls from "./DrawingLineStyleControls";
import { createDrawingEditInput, drawingEditFields, type DrawingDatePick, type DrawingEditInput } from "./drawingEditing";
import { drawingTypes, supportsDrawingAuxiliaryLines, usesRayDirection, type DrawingExtension, type SavedDrawing } from "./drawingGeometry";
import { formatDrawingDateInput, parseDrawingDate } from "./drawingDates";
import type { DrawingPeriod } from "./drawingStorage";
import { isCalendarBarPeriod } from "./chartPanelState";
import { periodLabel as getPeriodLabel } from "./chartPanelState";
import "../../styles/drawing-edit-dialog.css";

const editTabs = [
  { id: "style", label: "线条样式" },
  { id: "points", label: "定位点" },
  { id: "auxiliary", label: "辅助线" },
] as const;

type EditTab = typeof editTabs[number]["id"];
type PointQuote = Pick<DailyBar, "open" | "high" | "low" | "close">;
type QuoteFeedback = { loading: boolean; text: string };

const quickPrices = [
  { key: "open", label: "开", name: "开盘价" },
  { key: "high", label: "高", name: "最高价" },
  { key: "low", label: "低", name: "最低价" },
  { key: "close", label: "收", name: "收盘价" },
] as const;

function abortQuotes(pending: Map<number, AbortController>) {
  for (const request of pending.values()) request.abort();
  pending.clear();
}

function pointQuoteDate(
  points: DrawingEditInput["points"], index: number, editableDate: boolean, period: DrawingPeriod, numberedDays: boolean,
): string {
  const value = points[index].date || (editableDate ? "" : points[0].date);
  return parseDrawingDate(value, period, numberedDays) ?? "";
}

export default function DrawingEditDialog({
  drawing, period = "daily", numberedDays = false, onDismiss, onSave, loadPointQuote, datePick, onDatePick, prepareConversion,
}: {
  drawing: SavedDrawing;
  period?: DrawingPeriod;
  numberedDays?: boolean;
  onDismiss: () => void;
  onSave: (input: DrawingEditInput, signal: AbortSignal) => Promise<void>;
  loadPointQuote: (date: string, signal: AbortSignal) => Promise<PointQuote | null>;
  datePick: DrawingDatePick | null;
  onDatePick: (pick: DrawingDatePick | null) => void;
  prepareConversion: (input: DrawingEditInput, signal: AbortSignal) => Promise<SavedDrawing>;
}) {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  const [input, setInput] = useState(() => createDrawingEditInput(drawing, period, numberedDays));
  const [tab, setTab] = useState<EditTab>("style");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quoteFeedback, setQuoteFeedback] = useState<Partial<Record<number, QuoteFeedback>>>({});
  const pendingSave = useRef<AbortController | null>(null);
  const pendingConversion = useRef<AbortController | null>(null);
  const pendingQuotes = useRef(new Map<number, AbortController>());
  const tabRefs = useRef<Partial<Record<EditTab, HTMLButtonElement | null>>>({});
  const id = useId();
  const typeLabel = drawingTypes.find(({ id: type }) => type === drawing.type)?.label;
  const fields = drawingEditFields(drawing.type, input.extension, input.rayDirection);
  const hasAuxiliaryTab = supportsDrawingAuxiliaryLines(drawing.type);
  const tabs = hasAuxiliaryTab ? editTabs : editTabs.slice(0, -1);
  const loadingQuote = Object.values(quoteFeedback).some((feedback) => feedback?.loading);
  const calendar = isCalendarBarPeriod(period);
  const timeLabel = calendar ? (numberedDays ? "日序" : "日期") : "时间";
  const quoteLabel = (date: string) => numberedDays ? formatDrawingDateInput(date, period, true) : date;

  useLayoutEffect(() => {
    if (!dialog) return;
    if (datePick && dialog.open) dialog.close();
    if (!datePick && !dialog.open) dialog.showModal();
  }, [dialog, datePick]);

  useLayoutEffect(() => {
    if (!dialog) return;
    return () => {
      pendingSave.current?.abort();
      pendingConversion.current?.abort();
      abortQuotes(pendingQuotes.current);
      dialog.close();
    };
  }, [dialog]);

  const dismiss = () => {
    pendingSave.current?.abort();
    pendingConversion.current?.abort();
    abortQuotes(pendingQuotes.current);
    onDismiss();
  };

  const saveInput = async (next: DrawingEditInput, onFailure?: () => void) => {
    if (pendingSave.current || pendingQuotes.current.size) return;
    const controller = new AbortController();
    pendingSave.current = controller;
    setSaving(true);
    setError(null);
    try {
      await onSave(next, controller.signal);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : "无法保存绘图，请重试");
      setTab("points");
      onFailure?.();
    } finally {
      pendingSave.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void saveInput(input);
  };

  const cancelPointQuote = (index: number) => {
    pendingQuotes.current.get(index)?.abort();
    pendingQuotes.current.delete(index);
    setQuoteFeedback((current) => current[index] ? { ...current, [index]: undefined } : current);
  };

  const changePoint = (index: number, field: "date" | "price", value: string) => {
    cancelPointQuote(index);
    if (index === 0 && field === "date") {
      for (const pointField of fields) {
        if (pointField.price && !pointField.date && !input.points[pointField.index].date) {
          cancelPointQuote(pointField.index);
        }
      }
    }
    setInput((current) => ({
      ...current,
      points: current.points.map((point, position) => position === index ? { ...point, [field]: value } : point),
    }));
    setError(null);
  };

  const pickPointDate = (index: number, label: string) => {
    abortQuotes(pendingQuotes.current);
    setQuoteFeedback({});
    onDatePick({
      mode: "date", drawing, input, index, label, period, numberedDays,
      onSelect: (next) => {
        setInput(next);
        setError(null);
        onDatePick(null);
      },
      onCancel: () => onDatePick(null),
    });
  };

  const changeStyle = (extension: DrawingExtension, appearance: DrawingEditInput["appearance"]) => {
    const next = { ...input, extension, appearance };
    setError(null);
    if (extension === input.extension) {
      setInput(next);
      return;
    }

    abortQuotes(pendingQuotes.current);
    setQuoteFeedback({});
    if (extension === "line") {
      setInput(next);
      void saveInput(next);
      return;
    }

    setTab("points");
    if (!parseDrawingDate(next.points[0].date, period, numberedDays)) {
      setInput(next);
      return;
    }

    const pick: DrawingDatePick = {
      mode: "convert", drawing, input: next, period, numberedDays,
      label: extension === "ray" ? "延伸方向" : "终点",
      onSelect: (selected) => {
        setInput(selected);
        onDatePick({ ...pick, saving: true });
        void saveInput(selected, () => onDatePick(null));
      },
      onCancel: dismiss,
      onPrecise: () => {
        pendingConversion.current?.abort();
        setInput(next);
        onDatePick(null);
      },
    };
    if (usesRayDirection(drawing.type, "ray")) {
      onDatePick(pick);
      return;
    }

    const controller = new AbortController();
    pendingConversion.current = controller;
    onDatePick({ ...pick, preparing: true });
    void prepareConversion(next, controller.signal).then((source) => {
      if (!controller.signal.aborted) onDatePick({ ...pick, source });
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : "无法定位原绘图，请核对定位点");
      pick.onPrecise();
    }).finally(() => {
      if (pendingConversion.current === controller) pendingConversion.current = null;
    });
  };

  const applyQuotedPrice = async (index: number, editableDate: boolean, key: keyof PointQuote) => {
    const date = pointQuoteDate(input.points, index, editableDate, period, numberedDays);
    if (!date || pendingSave.current) return;

    pendingQuotes.current.get(index)?.abort();
    const controller = new AbortController();
    pendingQuotes.current.set(index, controller);
    setQuoteFeedback((current) => ({ ...current, [index]: { loading: true, text: "正在读取行情…" } }));
    setError(null);
    try {
      const quote = await loadPointQuote(date, controller.signal);
      if (controller.signal.aborted) return;
      if (!quote) {
        setQuoteFeedback((current) => ({ ...current, [index]: { loading: false, text: `${quoteLabel(date)} 无${getPeriodLabel(period)}行情。` } }));
        return;
      }
      setInput((current) => {
        if (controller.signal.aborted || pointQuoteDate(current.points, index, editableDate, period, numberedDays) !== date) return current;
        return {
          ...current,
          points: current.points.map((point, position) => position === index ? { ...point, price: String(quote[key]) } : point),
        };
      });
      setQuoteFeedback((current) => ({ ...current, [index]: undefined }));
    } catch {
      if (!controller.signal.aborted) {
        setQuoteFeedback((current) => ({ ...current, [index]: { loading: false, text: "读取行情失败，请重试。" } }));
      }
    } finally {
      if (pendingQuotes.current.get(index) === controller) pendingQuotes.current.delete(index);
    }
  };

  const navigateTabs = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex(({ id: tabId }) => tabId === tab);
    let nextIndex: number;
    if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = tabs.length - 1;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
    else return;
    event.preventDefault();
    event.stopPropagation();
    const next = tabs[nextIndex].id;
    setTab(next);
    tabRefs.current[next]?.focus();
  };

  return (
    <dialog
      ref={setDialog}
      className="drawing-edit-dialog"
      aria-labelledby={`${id}-title`}
      data-wheel-scope="local"
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
    >
      <form onSubmit={save} aria-busy={saving}>
        <header className="drawing-edit-header">
          <h2 id={`${id}-title`}>编辑{typeLabel}</h2>
          <button type="button" className="detail-tool-button drawing-edit-close" aria-label="关闭绘图编辑" onClick={dismiss}>×</button>
        </header>
        <div className="drawing-edit-tabs" role="tablist" aria-label="绘图编辑" onKeyDown={navigateTabs}>
          {tabs.map(({ id: tabId, label }) => (
            <button
              key={tabId}
              ref={(element) => { tabRefs.current[tabId] = element; }}
              type="button"
              role="tab"
              id={`${id}-${tabId}-tab`}
              aria-controls={`${id}-${tabId}-panel`}
              aria-selected={tab === tabId}
              tabIndex={tab === tabId ? 0 : -1}
              onClick={() => setTab(tabId)}
            >{label}</button>
          ))}
        </div>
        <div className="drawing-edit-content">
          <fieldset disabled={saving}>
            <div id={`${id}-style-panel`} role="tabpanel" aria-labelledby={`${id}-style-tab`} hidden={tab !== "style"}>
              {tab === "style" && <DrawingLineStyleControls
                appearance={input.appearance}
                extension={input.extension}
                portalHost={dialog ?? undefined}
                showLabel={false}
                disabled={saving}
                onChange={changeStyle}
              />}
            </div>
            <div id={`${id}-points-panel`} role="tabpanel" aria-labelledby={`${id}-points-tab`} hidden={tab !== "points"}>
              {usesRayDirection(drawing.type, input.extension) && (
                <div className="drawing-edit-ray-direction" role="group" aria-label="延伸方向">
                  <span>延伸方向</span>
                  {(["left", "right"] as const).map((direction) => (
                    <button key={direction} type="button" className={`detail-tool-button${input.rayDirection === direction ? " is-active" : ""}`}
                      aria-pressed={input.rayDirection === direction}
                      onClick={() => { setInput((current) => ({ ...current, rayDirection: direction })); setError(null); }}>
                      {direction === "left" ? "向左" : "向右"}
                    </button>
                  ))}
                </div>
              )}
              <table className="drawing-edit-points">
                <thead><tr><th scope="col">定位点</th><th scope="col">价格</th><th scope="col">{timeLabel}</th></tr></thead>
                <tbody>
                  {fields.map((field) => {
                    const label = field.index === 0 && input.extension !== "line" ? "起点"
                      : field.index === 1 && input.extension === "segment" ? "终点" : field.label;
                    const quoteDate = pointQuoteDate(input.points, field.index, field.date, period, numberedDays);
                    const feedback = quoteFeedback[field.index];
                    return (
                      <tr key={field.index}>
                        <th scope="row">{label}</th>
                        <td>{field.price ? (
                          <>
                            <input type="text" inputMode="decimal" aria-label={`${field.label}价格`}
                              value={input.points[field.index].price} onChange={(event) => changePoint(field.index, "price", event.currentTarget.value)} />
                            <div className="drawing-edit-quick-prices" role="group" aria-label={`${field.label}快速取价`}>
                              {quickPrices.map(({ key, label, name }) => (
                                <button key={key} type="button" className="detail-tool-button"
                                  aria-label={`${field.label}${name}`} title={quoteDate ? `${quoteLabel(quoteDate)} ${name}` : `先选择定位点${timeLabel}`}
                                  disabled={!quoteDate} onClick={() => void applyQuotedPrice(field.index, field.date, key)}>{label}</button>
                              ))}
                            </div>
                            {feedback && (
                              <p className={`drawing-edit-quote-feedback${feedback.loading ? "" : " is-error"}`}
                                role="status">{feedback.text}</p>
                            )}
                          </>
                        ) : <span aria-hidden="true">—</span>}</td>
                        <td>{field.date ? (
                          <>
                            <input type={numberedDays ? "text" : calendar ? "date" : "datetime-local"}
                              aria-label={`${field.label}${timeLabel}`}
                              placeholder={numberedDays && period !== "daily" ? "1 09:35" : undefined}
                              value={input.points[field.index].date}
                              onInput={(event) => changePoint(field.index, "date", event.currentTarget.value)} />
                            <button type="button" className="detail-tool-button drawing-edit-pick-date"
                              aria-label={`在图上选${label}`} onClick={() => pickPointDate(field.index, label)}>在图上选</button>
                          </>
                        ) : quoteDate ? <span className="drawing-edit-quote-date">取价时间 {quoteLabel(quoteDate)}</span> : <span aria-hidden="true">—</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {hasAuxiliaryTab && (
              <div id={`${id}-auxiliary-panel`} role="tabpanel" aria-labelledby={`${id}-auxiliary-tab`} hidden={tab !== "auxiliary"}>
                {tab === "auxiliary" && <DrawingAuxiliaryControls
                  appearance={input.appearance}
                  extension={input.extension}
                  auxiliaryLines={input.auxiliaryLines}
                  portalHost={dialog ?? undefined}
                  disabled={saving}
                  onChange={(auxiliaryLines) => {
                    setInput((current) => ({ ...current, auxiliaryLines }));
                    setError(null);
                  }}
                />}
              </div>
            )}
          </fieldset>
          {error && <p className="drawing-edit-error" role="alert">{error}</p>}
        </div>
        <footer className="drawing-edit-actions">
          <button type="button" className="detail-tool-button" onClick={dismiss}>取消</button>
          <button type="submit" className="detail-tool-button is-active" disabled={saving || loadingQuote}>{saving ? "正在保存…" : "保存"}</button>
        </footer>
      </form>
    </dialog>
  );
}
