import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { searchMarketSymbols, type MarketSymbol } from "../app/marketApi";

type SearchResult = { query: string; items: MarketSymbol[]; error?: string };

export default function MarketSearch({ onSelect }: { onSelect: (item: MarketSymbol) => void }) {
  const [text, setText] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [composing, setComposing] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const searchRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const query = text.trim();
  const open = expanded && !!query && !composing;
  const currentResult = result?.query === query ? result : null;
  const items = currentResult?.items ?? [];
  const selectedIndex = highlighted !== null && items[highlighted] ? highlighted : null;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const search = async () => {
      try {
        const items = await searchMarketSymbols(query, controller.signal);
        if (!controller.signal.aborted) setResult({ query, items });
      } catch (caught) {
        if (controller.signal.aborted) return;
        const error = caught instanceof Error && !(caught instanceof TypeError) ? caught.message : "标的搜索失败，请重试";
        setResult({ query, items: [], error });
      }
    };
    const timer = window.setTimeout(() => void search(), 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !searchRef.current?.contains(event.target)) dismiss();
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
      window.removeEventListener("blur", dismiss);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open && selectedIndex !== null) listRef.current?.children[selectedIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, selectedIndex]);

  function dismiss() {
    setExpanded(false);
    setHighlighted(null);
  }

  const changeText = (value: string) => {
    if (value.trim() !== query) setResult(null);
    setText(value);
    setExpanded(true);
    setHighlighted(null);
  };

  const choose = (item: MarketSymbol) => {
    dismiss();
    setText("");
    setResult(null);
    inputRef.current?.blur();
    onSelect(item);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (composing || event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && query) {
      event.preventDefault();
      setExpanded(true);
      if (!items.length) return;
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const start = selectedIndex ?? (direction === 1 ? -1 : 0);
      setHighlighted((start + direction + items.length) % items.length);
    } else if (event.key === "Enter" && open && items.length) {
      event.preventDefault();
      choose(items[selectedIndex ?? 0]);
    }
  };

  return (
    <div className="market-search" ref={searchRef}>
      <div className="market-search-field">
        <span className="market-search-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label="搜索标的"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && selectedIndex !== null ? `${listId}-${selectedIndex}` : undefined}
          placeholder="搜索代码或名称"
          maxLength={100}
          autoComplete="off"
          spellCheck={false}
          value={text}
          onChange={(event) => changeText(event.currentTarget.value)}
          onFocus={() => setExpanded(true)}
          onClick={() => setExpanded(true)}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => {
            setComposing(false);
            changeText(event.currentTarget.value);
          }}
        />
      </div>
      {open && (
        <div className="market-search-popup">
          <ul id={listId} ref={listRef} role="listbox" aria-label="标的搜索结果" aria-busy={!currentResult}>
            {items.map((item, index) => (
              <li
                key={item.symbol}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={selectedIndex === index}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setHighlighted(index)}
                onClick={() => choose(item)}
              >
                <span className="market-search-name" title={item.name ?? undefined}>{item.name ?? "—"}</span>
                <span className="market-symbol">{item.symbol}</span>
              </li>
            ))}
          </ul>
          {!items.length && (
            <p className={`market-search-status${currentResult?.error ? " is-error" : ""}`} role="status">
              {!currentResult ? "正在搜索…" : currentResult.error ?? "没有匹配的标的"}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
