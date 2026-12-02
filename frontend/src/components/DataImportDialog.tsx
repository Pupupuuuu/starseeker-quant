import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "../styles/data-import.css";

export default function DataImportDialog({ title, className, onClose, children }: {
  title: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return createPortal(
    <dialog ref={dialogRef} className={className ? `data-import-report ${className}` : "data-import-report"}
      aria-labelledby={titleId} data-wheel-scope="local"
      onCancel={(event) => { event.stopPropagation(); event.preventDefault(); onClose(); }}>
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>,
    document.body,
  );
}
