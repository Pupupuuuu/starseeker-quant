import { useId, useLayoutEffect, useRef } from "react";

export default function ClearDrawingsDialog({ symbol, period, onCancel, onConfirm }: {
  symbol: string;
  period: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="detail-clear-drawings-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      data-wheel-scope="local"
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
    >
      <h2 id={titleId}>全部删除绘图？</h2>
      <p id={descriptionId}>将删除 <strong>{symbol} · {period}</strong> 的所有绘图，包括当前视图之外的绘图。</p>
      <div className="detail-clear-drawings-actions">
        <button type="button" className="detail-tool-button" onClick={onCancel}>取消</button>
        <button type="button" className="detail-tool-button is-destructive" onClick={onConfirm}>全部删除</button>
      </div>
    </dialog>
  );
}
