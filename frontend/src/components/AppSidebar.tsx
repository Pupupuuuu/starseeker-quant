import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { SectionId } from "../app/sections";
import { appSections } from "../app/sections";
import AppAccountMenu from "./AppAccountMenu";

type AppSidebarProps = {
  activeSectionId: SectionId;
  hidden: boolean;
  onSelect: (sectionId: SectionId) => void;
  onToggle: () => void;
  onMarketLibraryChange: () => void;
};

export default function AppSidebar({ activeSectionId, hidden, onSelect, onToggle, onMarketLibraryChange }: AppSidebarProps) {
  const [revealed, setRevealed] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number>(undefined);
  const contentId = useId();
  const concealed = hidden && !revealed;
  const toggleLabel = hidden ? "恢复侧栏" : "隐藏侧栏";
  const SidebarIcon = hidden ? PanelLeftOpen : PanelLeftClose;

  const toggleSidebar = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    if (content.current?.contains(document.activeElement)) toggle.current?.focus({ preventScroll: true });
    setRevealed(false);
    onToggle();
  }, [onToggle]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.key.toLowerCase() !== "b"
        || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (!event.repeat) toggleSidebar();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [toggleSidebar]);

  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  return (
    <aside
      className={`sidebar${concealed ? " is-concealed" : ""}`}
      onPointerEnter={() => window.clearTimeout(hideTimer.current)}
      onPointerLeave={() => {
        if (!hidden || !revealed) return;
        // 给指针留出穿过侧栏与账户菜单间隙的时间。
        hideTimer.current = window.setTimeout(() => {
          if (content.current?.contains(document.activeElement)) toggle.current?.focus();
          setRevealed(false);
        }, 150);
      }}
      onKeyDown={(event) => {
        if (event.code === "Space" && event.target instanceof HTMLButtonElement) event.stopPropagation();
      }}
    >
      <div className="brand">
        <button
          ref={toggle}
          type="button"
          className={concealed ? "sidebar-reveal-edge" : "brand-mark"}
          aria-label={toggleLabel}
          title={concealed ? undefined : `${toggleLabel}（Ctrl+B）`}
          aria-expanded={!concealed}
          aria-controls={contentId}
          aria-keyshortcuts="Control+B"
          onPointerMove={(event) => {
            // 快捷键收起时，停在左沿的指针需要再次移动才会浮出侧栏。
            if (concealed && event.pointerType !== "touch" && event.buttons === 0) setRevealed(true);
          }}
          onClick={toggleSidebar}
        >
          {!concealed && <SidebarIcon size={22} strokeWidth={1.8} aria-hidden="true" />}
        </button>
        <div className="brand-copy">
          <div className="brand-name">觅星量化</div>
          <div className="brand-caption">STARSEEKER QUANT</div>
        </div>
      </div>

      <div className="sidebar-content" id={contentId} ref={content} hidden={concealed}>
        <div className="sidebar-divider" />
        <div className="nav-heading">工作区</div>
        <nav className="primary-nav" aria-label="主导航">
          {appSections.map((section) => (
            <button
              key={section.id}
              type="button"
              className={`nav-item${activeSectionId === section.id ? " is-active" : ""}`}
              aria-current={activeSectionId === section.id ? "page" : undefined}
              onClick={() => onSelect(section.id)}
            >
              <span>{section.label}</span>
            </button>
          ))}
        </nav>
        <AppAccountMenu
          sidebarToggle={toggle}
          sidebarConcealed={concealed}
          onMarketLibraryChange={onMarketLibraryChange}
          onPanelOpen={hidden ? () => {
            window.clearTimeout(hideTimer.current);
            setRevealed(false);
          } : undefined}
        />
      </div>
    </aside>
  );
}
