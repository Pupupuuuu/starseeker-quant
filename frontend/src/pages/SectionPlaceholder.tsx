import type { AppSection } from "../app/sections";

type SectionPlaceholderProps = {
  section: AppSection;
};

export default function SectionPlaceholder({ section }: SectionPlaceholderProps) {
  return (
    <section className="page-shell" aria-labelledby="page-title">
      <div className="page-heading">
        <div className="eyebrow">STARSEEKER QUANT <span>/</span> LOCAL APP</div>
        <h1 id="page-title">{section.label}</h1>
        <p>{section.description}</p>
      </div>

      <div className="placeholder-card">
        <div className="placeholder-symbol" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>
        <div className="placeholder-copy">
          <div className="placeholder-title">页面占位</div>
          <p>当前只有分类导航和页面框架，内容将在后续讨论后逐步加入。</p>
        </div>
        <span className="placeholder-tag">待设计</span>
      </div>

      <div className="canvas-note">
        <span className="note-line" />
        <span>本阶段不接入行情数据、数据库或业务操作</span>
      </div>
    </section>
  );
}
