import { useCallback, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { drawingExtensions, type DrawingExtension } from "./drawingGeometry";

export const linePatterns = [
  { id: "solid", label: "实线", dash: undefined },
  { id: "dash", label: "虚线", dash: "7 4" },
  { id: "dot", label: "点线", dash: "2 4" },
  { id: "dash-dot", label: "点划线", dash: "8 4 2 4" },
  { id: "dash-dot-dot", label: "双点划线", dash: "8 4 2 4 2 4" },
] as const;

const lineWidths = [1, 2, 3, 4, 5, 6, 7];
export const defaultLineWidth = 1;
const colorPresets = [
  ["红色", "#ef5350"], ["橙色", "#f28a24"], ["黄色", "#f4ce46"], ["绿色", "#46b982"],
  ["青色", "#24bec2"], ["蓝色", "#4c8afa"], ["紫色", "#9e70eb"], ["白色", "#ffffff"],
  ["浅红", "#ff9f9c"], ["浅橙", "#ffc485"], ["浅黄", "#fff29a"], ["浅绿", "#a3e7a1"],
  ["浅青", "#9ce6e6"], ["浅蓝", "#9ac5ff"], ["浅紫", "#cbb0fa"], ["浅灰", "#bdc2c9"],
  ["深红", "#a92f3d"], ["棕色", "#a76437"], ["橄榄色", "#858c36"], ["深绿", "#2e7754"],
  ["深青", "#237e80"], ["深蓝", "#2c4f9a"], ["深紫", "#68439f"], ["黑色", "#111111"],
] as const;

const colorStorageKey = "starseeker.drawing.customColors";
const pickers = [
  { id: "color", label: "颜色" },
  { id: "pattern", label: "线型" },
  { id: "width", label: "粗细" },
  { id: "extension", label: "延伸方式" },
] as const;

type LinePattern = typeof linePatterns[number]["id"];
type Picker = typeof pickers[number];
type OpenPicker = { picker: Picker; anchor: HTMLButtonElement };

export type DrawingLineAppearance = { color: string; pattern: LinePattern; solidWidth: number };

export const defaultDrawingLineAppearance: DrawingLineAppearance = {
  color: "#f28a24",
  pattern: "solid",
  solidWidth: defaultLineWidth,
};

function readCustomColors(): string[] {
  try {
    const raw = localStorage.getItem(colorStorageKey);
    const colors: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(colors) ? colors.filter((color) => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) : [];
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof DOMException) return [];
    throw error;
  }
}

function placePicker(panel: HTMLDivElement, anchor: HTMLButtonElement) {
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

export function DrawingPickerPopover({ anchor, id, label, variant = "line", portalHost, onDismiss, children }: {
  anchor: HTMLButtonElement;
  id: string;
  label: string;
  variant?: "color" | "line";
  portalHost?: HTMLElement;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const pickerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const panel = pickerRef.current;
    if (!panel) return;
    const fit = () => placePicker(panel, anchor);
    fit();
    (panel.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ?? panel).focus({ preventScroll: true });
    const dismissOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !panel.contains(target) && !anchor.contains(target)) onDismiss();
    };
    const dismissOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onDismiss();
      anchor.focus({ preventScroll: true });
    };
    const observer = new ResizeObserver(fit);
    observer.observe(panel);
    observer.observe(anchor);
    window.addEventListener("resize", fit);
    document.addEventListener("scroll", fit, true);
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", fit);
      document.removeEventListener("scroll", fit, true);
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [anchor, onDismiss]);

  return createPortal(
    <div
      ref={pickerRef}
      id={id}
      role="group"
      aria-label={label}
      tabIndex={-1}
      data-wheel-scope="local"
      className={`detail-drawing-style-popover is-${variant}-picker`}
    >
      {children}
    </div>,
    portalHost ?? document.body,
  );
}

export function getDrawingLineDash(pattern: LinePattern): string | undefined {
  return linePatterns.find((option) => option.id === pattern)?.dash;
}

function LineStroke({ pattern = "solid", width = defaultLineWidth, color = "currentColor", sample = false }: {
  pattern?: LinePattern;
  width?: number;
  color?: string;
  sample?: boolean;
}) {
  return (
    <svg className={`detail-drawing-stroke${sample ? " detail-drawing-sample" : ""}`} height="12" aria-hidden="true">
      <line x2="100%" y1="50%" y2="50%" stroke={color} strokeWidth={width} strokeDasharray={getDrawingLineDash(pattern)} />
    </svg>
  );
}

export default function DrawingLineStyleControls({
  appearance, extension, portalHost, ariaLabel = "线条样式", showLabel = true,
  showExtension = true, disabled = false, onChange,
}: {
  appearance: DrawingLineAppearance;
  extension: DrawingExtension;
  portalHost?: HTMLElement;
  ariaLabel?: string;
  showLabel?: boolean;
  showExtension?: boolean;
  disabled?: boolean;
  onChange: (extension: DrawingExtension, appearance: DrawingLineAppearance) => void;
}) {
  const [openPicker, setOpenPicker] = useState<OpenPicker | null>(null);
  const [customColors, setCustomColors] = useState<string[]>([]);
  const [draftColor, setDraftColor] = useState(appearance.color);
  const [saveError, setSaveError] = useState(false);
  const pickerId = useId();
  const dismissPicker = useCallback(() => setOpenPicker(null), []);

  useLayoutEffect(() => {
    if (disabled) dismissPicker();
  }, [disabled, dismissPicker]);

  const togglePicker = (picker: Picker, event: MouseEvent<HTMLButtonElement>) => {
    const anchor = event.currentTarget;
    if (picker.id === "color") setCustomColors(readCustomColors());
    setDraftColor(appearance.color);
    setSaveError(false);
    setOpenPicker((current) => current?.picker.id === picker.id ? null : { picker, anchor });
  };

  const choose = (choice: Partial<DrawingLineAppearance>, nextExtension = extension) => {
    onChange(nextExtension, { ...appearance, ...choice });
    openPicker?.anchor.focus({ preventScroll: true });
    dismissPicker();
  };

  const saveColor = () => {
    const colors = [draftColor, ...readCustomColors().filter((color) => color !== draftColor)];
    try {
      localStorage.setItem(colorStorageKey, JSON.stringify(colors));
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
      setSaveError(true);
      return;
    }
    setCustomColors(colors);
    choose({ color: draftColor });
  };

  const swatch = (label: string, color: string) => (
    <button
      key={color}
      type="button"
      className="detail-drawing-swatch"
      style={{ backgroundColor: color }}
      aria-label={`${label} ${color.toUpperCase()}`}
      title={`${label} ${color.toUpperCase()}`}
      aria-pressed={appearance.color === color}
      onClick={() => choose({ color })}
    />
  );

  const picker = openPicker?.picker;
  const isSolid = appearance.pattern === "solid";
  const previewWidth = isSolid ? appearance.solidWidth : defaultLineWidth;

  return (
    <div className="detail-drawing-group" role="group" aria-label={ariaLabel}>
      {showLabel && <span className="detail-drawing-label">线条样式</span>}
      <div className="detail-drawing-controls">
        {pickers.filter((control) => showExtension || control.id !== "extension").map((control) => (
          <button
            key={control.id}
            type="button"
            className={`detail-tool-button detail-drawing-picker-button${picker?.id === control.id ? " is-active" : ""}`}
            aria-label={control.id === "extension" ? control.label : undefined}
            disabled={disabled || (control.id === "width" && !isSolid)}
            title={control.id === "width" && !isSolid ? "仅实线可调整粗细" : undefined}
            aria-expanded={picker?.id === control.id}
            aria-controls={picker?.id === control.id ? pickerId : undefined}
            onClick={(event) => togglePicker(control, event)}
          >
            {control.id === "extension" ? `延伸 ${drawingExtensions.find((option) => option.id === extension)?.label}` : control.label}
            {control.id === "color" ? (
              <span className="detail-drawing-color-preview" style={{ backgroundColor: appearance.color }} aria-hidden="true" />
            ) : control.id === "pattern" ? <LineStroke pattern={appearance.pattern} />
              : control.id === "width" ? <LineStroke width={previewWidth} /> : null}
            <span className="detail-drawing-chevron" aria-hidden="true" />
          </button>
        ))}
        <LineStroke pattern={appearance.pattern} width={previewWidth} color={appearance.color} sample />
      </div>
      {!disabled && openPicker && (
        <DrawingPickerPopover
          anchor={openPicker.anchor}
          id={pickerId}
          label={`${openPicker.picker.label}选项`}
          variant={picker?.id === "color" ? "color" : "line"}
          portalHost={portalHost}
          onDismiss={dismissPicker}
        >
          {picker?.id === "color" && (
            <>
              <div className="detail-drawing-palette-label">预设颜色</div>
              <div className="detail-drawing-color-grid">{colorPresets.map(([label, color]) => swatch(label, color))}</div>
              {customColors.length > 0 && (
                <>
                  <div className="detail-drawing-palette-label">常用颜色</div>
                  <div className="detail-drawing-color-grid">{customColors.map((color) => swatch("常用色", color))}</div>
                </>
              )}
              <div className="detail-drawing-custom-color">
                <label>
                  自定义颜色
                  <input type="color" defaultValue={draftColor} onInput={(event) => setDraftColor(event.currentTarget.value)} />
                </label>
                <button type="button" className="detail-tool-button" onClick={() => choose({ color: draftColor })}>使用</button>
                <button type="button" className="detail-tool-button" onClick={saveColor}>保存并使用</button>
              </div>
              {saveError && <div className="detail-drawing-palette-error" role="alert">无法保存常用色，可直接使用。</div>}
            </>
          )}
          {picker?.id === "pattern" && linePatterns.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="detail-drawing-line-option"
              aria-pressed={appearance.pattern === id}
              aria-label={label}
              title={label}
              onClick={() => choose({ pattern: id })}
            ><LineStroke pattern={id} /></button>
          ))}
          {picker?.id === "width" && lineWidths.map((width) => (
            <button
              key={width}
              type="button"
              className="detail-drawing-line-option"
              aria-pressed={appearance.solidWidth === width}
              aria-label={`粗细 ${width} 档`}
              onClick={() => choose({ solidWidth: width })}
            ><LineStroke width={width} /></button>
          ))}
          {picker?.id === "extension" && drawingExtensions.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              className="detail-drawing-line-option detail-drawing-text-option"
              aria-pressed={extension === id}
              onClick={() => choose({}, id)}
            >{label}</button>
          ))}
        </DrawingPickerPopover>
      )}
    </div>
  );
}
