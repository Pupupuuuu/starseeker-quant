import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ReplayPeriod } from "../../app/replayApi";
import { formatReplayTimestamp } from "../../app/replayTime";
import { createTrainingNote } from "../../app/trainingAccountApi";
import { periodLabel } from "../detail/useDetailChartPanel";
import { ReplayDialog } from "./ReplayControls";

export type ReplayNoteDraft = { period: ReplayPeriod; date: string; order_index: number | null };

const noteTags = ["入场依据", "加仓", "卖出理由", "观望", "其他"];

export default function ReplayNoteDialog({ sessionId, draft, onClose, onSaved }: {
  sessionId: string;
  draft: ReplayNoteDraft;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [tag, setTag] = useState("");
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (request.current || !text.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setError(null);
    try {
      await createTrainingNote({ session_id: sessionId, ...draft, tag, text: text.trim() }, controller.signal);
      if (!controller.signal.aborted) onSaved();
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "保存操作笔记失败");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  return (
    <ReplayDialog title={draft.order_index === null ? "添加 K 线笔记" : "添加成交笔记"} onClose={() => {
      if (!saving) onClose();
    }}>
      <form className="replay-note-form" onSubmit={save}>
        <p className="replay-muted">{formatReplayTimestamp(draft.date)} · {periodLabel(draft.period)}</p>
        <label>标签<select value={tag} onChange={(event) => setTag(event.target.value)} disabled={saving}>
          <option value="">无标签</option>
          {noteTags.map((item) => <option key={item}>{item}</option>)}
        </select></label>
        <label>操作笔记<textarea value={text} onChange={(event) => setText(event.target.value)}
          rows={4} maxLength={1000} required disabled={saving} autoFocus /></label>
        {error && <p className="replay-error" role="alert">{error}</p>}
        <div className="replay-actions">
          <button type="button" onClick={onClose} disabled={saving}>取消</button>
          <button className="replay-primary" type="submit" disabled={saving || !text.trim()}>
            {saving ? "正在保存…" : "保存笔记"}
          </button>
        </div>
      </form>
    </ReplayDialog>
  );
}
