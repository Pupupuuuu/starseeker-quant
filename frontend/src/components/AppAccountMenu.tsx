import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import DataImportContent from "./DataImportContent";
import MarketCacheContent from "./MarketCacheContent";
import MarketLibraryContent from "./MarketLibraryContent";
import { useDataImportContext } from "./useDataImport";
import "../styles/app-account.css";

const accountItems = [
  { id: "profile", label: "用户资料" },
  { id: "data", label: "数据配置" },
  { id: "settings", label: "设置" },
] as const;

type AccountItem = (typeof accountItems)[number];

const dataConfigTabs = [
  { id: "data", label: "数据配置", title: "CSV 目录导入" },
  { id: "library", label: "行情数据库", title: "行情数据库" },
  { id: "cache", label: "缓存配置", title: "缓存配置" },
] as const;

function DataConfiguration({ onMarketLibraryChange }: { onMarketLibraryChange: () => void }) {
  const { observe } = useDataImportContext();
  const [tab, setTab] = useState<(typeof dataConfigTabs)[number]>(dataConfigTabs[0]);
  const panelId = useId();
  useEffect(observe, [observe]);

  return (
    <div className="app-account-config">
      <nav aria-label="数据配置功能">
        {dataConfigTabs.map((item) => (
          <button key={item.id} type="button" aria-pressed={tab.id === item.id} aria-controls={panelId}
            onClick={() => setTab(item)}>{item.label}</button>
        ))}
      </nav>
      <section id={panelId} className="app-account-config-content" aria-labelledby={`${panelId}-title`}
        tabIndex={0}>
        <h3 id={`${panelId}-title`}>{tab.title}</h3>
        {tab.id === "data" && <DataImportContent />}
        {tab.id === "library" && <MarketLibraryContent onActiveChange={onMarketLibraryChange} />}
        {tab.id === "cache" && <MarketCacheContent />}
      </section>
    </div>
  );
}

function AccountPanel({ item, onClose, onMarketLibraryChange }: {
  item: AccountItem;
  onClose: () => void;
  onMarketLibraryChange: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const close = () => {
    dialog.current?.close();
    onClose();
  };

  return createPortal(
    <dialog ref={dialog} className={`app-account-dialog${item.id === "data" ? " app-account-dialog-wide" : ""}`}
      aria-labelledby={titleId} data-wheel-scope="local"
      onCancel={(event) => { event.preventDefault(); close(); }}>
      <header>
        <h2 id={titleId}>{item.label}</h2>
        <button type="button" className="detail-tool-button" aria-label={`关闭${item.label}`} onClick={close}>×</button>
      </header>
      {item.id === "data" ? <DataConfiguration onMarketLibraryChange={onMarketLibraryChange} /> : (
        <div className="app-account-dialog-body">
          {item.id === "profile" && <dl><dt>显示名称</dt><dd>本地用户</dd></dl>}
          {item.id === "settings" && <p className="app-account-empty">暂无可调整的应用设置。</p>}
        </div>
      )}
    </dialog>,
    document.body,
  );
}

export default function AppAccountMenu({ sidebarToggle, sidebarConcealed, onPanelOpen, onMarketLibraryChange }: {
  sidebarToggle: RefObject<HTMLButtonElement | null>;
  sidebarConcealed: boolean;
  onPanelOpen?: () => void;
  onMarketLibraryChange: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [panel, setPanel] = useState<AccountItem | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();

  useLayoutEffect(() => {
    if (expanded) menu.current?.querySelector("button")?.focus();
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setExpanded(false);
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    return () => document.removeEventListener("pointerdown", dismissOutside, true);
  }, [expanded]);

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.code === "Space") event.stopPropagation();
    if (!expanded) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      trigger.current?.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(menu.current?.querySelectorAll("button") ?? []);
    const index = buttons.findIndex((button) => button === event.target);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : event.key === "ArrowDown" ? (index + 1) % buttons.length : (index <= 0 ? buttons.length - 1 : index - 1);
    event.preventDefault();
    event.stopPropagation();
    buttons[next]?.focus();
  };

  return (
    <div ref={root} className="app-account" onKeyDown={handleKeys} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false);
    }}>
      <button type="button" ref={trigger} className="app-account-trigger" aria-haspopup="menu"
        aria-expanded={expanded} aria-controls={expanded ? menuId : undefined}
        onClick={() => setExpanded(!expanded)}>
        账户
      </button>
      {expanded && (
        <div ref={menu} id={menuId} className="app-account-menu" role="menu" aria-label="账户">
          {accountItems.map((item) => (
            <button type="button" key={item.id} role="menuitem" tabIndex={-1} onClick={() => {
              setExpanded(false);
              setPanel(item);
              onPanelOpen?.();
            }}>{item.label}</button>
          ))}
        </div>
      )}
      {panel && <AccountPanel item={panel} onMarketLibraryChange={onMarketLibraryChange} onClose={() => {
        setPanel(null);
        (sidebarConcealed ? sidebarToggle : trigger).current?.focus();
      }} />}
    </div>
  );
}
