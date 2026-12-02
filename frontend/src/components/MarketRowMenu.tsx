import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { MarketSymbol } from "../app/marketApi";

export type MarketRowMenuAnchor = {
  item: MarketSymbol;
  row: HTMLTableRowElement;
  x: number;
  y: number;
};

export default function MarketRowMenu({ anchor, inWatchlist, pending, onSetMembership, onDismiss }: {
  anchor: MarketRowMenuAnchor;
  inWatchlist: boolean;
  pending: boolean;
  onSetMembership: (item: MarketSymbol, include: boolean) => Promise<void>;
  onDismiss: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const [updating, setUpdating] = useState<"添加" | "删除" | null>(null);
  const [error, setError] = useState<{ include: boolean; message: string } | null>(null);
  const { x, y } = anchor;
  const busy = pending || updating !== null;
  const action = updating ?? (inWatchlist ? "删除" : "添加");

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const placeMenu = () => {
      const margin = 8;
      const { clientWidth, clientHeight } = document.documentElement;
      menu.style.left = `${Math.max(margin, Math.min(x, clientWidth - menu.offsetWidth - margin))}px`;
      menu.style.top = `${Math.max(margin, Math.min(y, clientHeight - menu.offsetHeight - margin))}px`;
    };
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !menu.contains(event.target)) onDismiss();
    };
    placeMenu();
    actionRef.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(placeMenu);
    observer.observe(menu);
    window.addEventListener("resize", placeMenu);
    window.addEventListener("blur", onDismiss);
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", placeMenu);
      window.removeEventListener("blur", onDismiss);
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [x, y, onDismiss]);

  const dismissAndFocusRow = () => {
    anchor.row.focus({ preventScroll: true });
    onDismiss();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismissAndFocusRow();
    } else if (event.key === "Tab") {
      dismissAndFocusRow();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      actionRef.current?.focus({ preventScroll: true });
    }
  };

  const updateMembership = async () => {
    if (busy) return;
    const include = !inWatchlist;
    setUpdating(action);
    setError(null);
    try {
      const { symbol, name } = anchor.item;
      await onSetMembership({ symbol, name }, include);
      if (menuRef.current) dismissAndFocusRow();
    } catch (caught) {
      if (menuRef.current) {
        setError({
          include,
          message: caught instanceof Error ? caught.message : `${action}自选失败，请重试`,
        });
        setUpdating(null);
      }
    }
  };

  return createPortal(
    <div className="market-row-menu" ref={menuRef} onKeyDown={handleKeyDown}>
      <div role="menu" aria-label={`${anchor.item.name ?? anchor.item.symbol}的自选操作`} aria-busy={busy}>
        <button
          type="button"
          ref={actionRef}
          role="menuitem"
          tabIndex={-1}
          aria-disabled={busy}
          onClick={() => void updateMembership()}
        >
          {busy ? `正在${action}…` : `${action}自选`}
        </button>
      </div>
      {error && error.include !== inWatchlist && <p className="market-row-menu-error" role="alert">{error.message}</p>}
    </div>,
    document.body,
  );
}
