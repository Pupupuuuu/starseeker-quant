import { useId, useRef, useState, type FormEvent } from "react";
import "../../styles/replay-order-presets.css";

export const DEFAULT_REPLAY_ORDER_PRESETS = [20, 40, 60, 80, 100];

const presetsKey = "starseeker.replay.order-presets.v1";
const maxPresets = 8;

function isOrderPercent(value: unknown): value is number {
  return typeof value === "number" && value >= 0.01 && value <= 100 && Math.round(value * 100) / 100 === value;
}

export function readReplayOrderPresets(independent = false): number[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(independent ? `${presetsKey}.blind` : presetsKey) ?? "null");
    if (Array.isArray(stored) && stored.length > 0 && stored.length <= maxPresets &&
        stored.every(isOrderPercent) && new Set(stored).size === stored.length) {
      return stored;
    }
  } catch {
    // 浏览器存储不可用或旧值损坏时，使用默认仓位比例。
  }
  return [...DEFAULT_REPLAY_ORDER_PRESETS];
}

export function writeReplayOrderPresets(values: number[], independent = false): void {
  try {
    localStorage.setItem(independent ? `${presetsKey}.blind` : presetsKey, JSON.stringify(values));
  } catch {
    // 浏览器存储不可用时，本轮仍可使用修改后的比例。
  }
}

type PresetDraft = { id: number; value: string };

function toDrafts(values: number[]): PresetDraft[] {
  return values.map((value, id) => ({ id, value: String(value) }));
}

export function ReplayOrderPresetSettings({ values, onSave, onCancel }: {
  values: number[];
  onSave: (values: number[]) => void;
  onCancel: () => void;
}) {
  const [drafts, setDrafts] = useState(() => toDrafts(values));
  const [error, setError] = useState<{ index: number; message: string } | null>(null);
  const nextId = useRef(Math.max(values.length, DEFAULT_REPLAY_ORDER_PRESETS.length));
  const newInput = useRef<HTMLInputElement>(null);
  const helpId = useId();
  const errorId = useId();

  function updateDrafts(next: PresetDraft[]) {
    setDrafts(next);
    setError(null);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const percentages: number[] = [];
    for (const [index, { value }] of drafts.entries()) {
      const input = value.trim();
      const percent = Number(input);
      if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(input) || !isOrderPercent(percent)) {
        setError({ index, message: `按钮 ${index + 1} 的比例须在 0.01% 到 100% 之间，最多两位小数。` });
        return;
      }
      if (percentages.includes(percent)) {
        setError({ index, message: `按钮 ${index + 1} 的比例重复，请改用其他比例。` });
        return;
      }
      percentages.push(percent);
    }
    onSave(percentages);
  }

  return (
    <form className="replay-order-presets-form" onSubmit={handleSubmit}>
      <p id={helpId} className="replay-muted">可设置 1 到 {maxPresets} 个仓位比例，买入和卖出共用这一组按钮。</p>
      <div className="replay-order-presets-list" aria-describedby={helpId}>
        {drafts.map((draft, index) => (
          <div key={draft.id} className="replay-order-presets-row">
            <label>
              <span>按钮 {index + 1}</span>
              <input type="text" inputMode="decimal" value={draft.value} autoComplete="off"
                aria-label={`按钮 ${index + 1} 的比例（百分比）`}
                ref={index === drafts.length - 1 ? newInput : undefined}
                aria-invalid={error?.index === index || undefined}
                aria-describedby={error?.index === index ? errorId : undefined}
                onChange={(event) => updateDrafts(drafts.map((row) =>
                  row.id === draft.id ? { ...row, value: event.target.value } : row))} />
              <span aria-hidden="true">%</span>
            </label>
            <button type="button" aria-label={`删除按钮 ${index + 1}`} disabled={drafts.length === 1}
              onClick={() => updateDrafts(drafts.filter((row) => row.id !== draft.id))}>删除</button>
          </div>
        ))}
      </div>
      {error && <p id={errorId} className="replay-order-presets-error" role="alert">{error.message}</p>}
      <div className="replay-order-presets-actions">
        <button type="button" disabled={drafts.length >= maxPresets} onClick={() => {
          updateDrafts([...drafts, { id: nextId.current++, value: "" }]);
          requestAnimationFrame(() => newInput.current?.focus());
        }}>添加比例</button>
        <button type="button" onClick={() => updateDrafts(toDrafts(DEFAULT_REPLAY_ORDER_PRESETS))}>恢复默认</button>
      </div>
      <div className="replay-actions">
        <button type="button" onClick={onCancel}>取消</button>
        <button type="submit" className="replay-primary">确定</button>
      </div>
    </form>
  );
}
