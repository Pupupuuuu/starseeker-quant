import { formatChange, formatNumber } from "../../app/marketFormat";
import {
  outcomeTotal, sampleRate, trainingReturnGroup, trainingReturnGroups, trainingReturnPlot,
  type TrainingOutcomes, type TrainingReturnSample,
} from "../../app/trainingOverview";

type ResultGroup = (typeof trainingReturnGroups)[number]["value"];

function WinRateRow({ label, description, outcomes, payoff, unit, selected, onSelect }: {
  label: string;
  description: string;
  outcomes: TrainingOutcomes;
  payoff: { label: string; description: string; value: number | null };
  unit: "局" | "轮";
  selected?: string;
  onSelect?: (group: ResultGroup) => void;
}) {
  const total = outcomeTotal(outcomes);
  const rate = sampleRate(outcomes.wins, total);

  return (
    <div className="training-account-win-row" role="group" aria-label={label}>
      <div className="training-account-win-heading">
        <div>
          <span title={description}>{label}</span>
          <strong>{rate === null ? "—" : `${formatNumber(rate)}%`}</strong>
        </div>
        <div title={payoff.description}>
          <span>{payoff.label}</span>
          <strong>{formatNumber(payoff.value)}</strong>
        </div>
        <small>{formatNumber(total, 0)} {unit}样本</small>
      </div>
      <div className="training-account-win-track" aria-hidden="true">
        {trainingReturnGroups.map(({ value, countKey }) => outcomes[countKey] > 0
          ? <span key={value} data-return={value} style={{ flexGrow: outcomes[countKey] }} /> : null)}
      </div>
      <div className="training-account-win-labels">
        {trainingReturnGroups.map(({ value, label: result, shortLabel, countKey }) => {
          const count = formatNumber(outcomes[countKey], 0);
          const content = <><span className="training-account-win-key" data-return={value} aria-hidden="true" />
            {shortLabel} {count} {unit}</>;
          return onSelect ? (
            <button type="button" key={value} aria-label={`${result} ${count} ${unit}`}
              aria-pressed={selected === value} onClick={() => onSelect(value)}>{content}</button>
          ) : <span key={value} aria-label={`${result} ${count} ${unit}`}>{content}</span>;
        })}
      </div>
    </div>
  );
}

export function TrainingWinRates({ sessions, rounds, payoffRatios, selected, onSelect }: {
  sessions: TrainingOutcomes;
  rounds: TrainingOutcomes;
  payoffRatios: { sessions: number | null; rounds: number | null };
  selected: string;
  onSelect: (group: ResultGroup) => void;
}) {
  return (
    <section className="training-account-card" aria-label="胜率与盈亏平">
      <div className="training-account-card-heading"><h2>胜率与盈亏平</h2></div>
      <div className="training-account-win-rates">
        <WinRateRow label="整局胜率" description="盈利局数除以有结算收益的局数，包含持平局。"
          outcomes={sessions} unit="局" selected={selected} onSelect={onSelect}
          payoff={{ label: "整局盈亏比", description: "盈利局平均收益率 ÷ 亏损局平均收益率的绝对值。", value: payoffRatios.sessions }} />
        <WinRateRow label="平仓轮次胜率" description="一次建仓至清仓计一轮，盈利轮数除以已清仓轮数，包含持平轮次。"
          outcomes={rounds} unit="轮"
          payoff={{ label: "轮次盈亏比", description: "合并已清仓轮次，平均净盈利金额 ÷ 平均净亏损金额的绝对值。", value: payoffRatios.rounds }} />
      </div>
    </section>
  );
}

function ResultButton({ sample, label, onOpenReplay }: {
  sample: TrainingReturnSample;
  label: string;
  onOpenReplay: (sessionId: string) => void;
}) {
  const text = formatChange(sample.value, "%");
  return (
    <button className="training-account-return-extreme" type="button" aria-label={`查看${label}收益率场次复盘 · ${text}`}
      title={`查看${label}收益率场次复盘`} onClick={() => onOpenReplay(sample.session.id)}
      data-return={trainingReturnGroup(sample.value).value}>{text}</button>
  );
}

export function TrainingReturnChart({ returns, onOpenReplay }: {
  returns: TrainingReturnSample[];
  onOpenReplay: (sessionId: string) => void;
}) {
  const plot = trainingReturnPlot(returns);

  return (
    <section className="training-account-card" aria-label="单局收益分布">
      <div className="training-account-card-heading">
        <h2>单局收益分布</h2>
        <span className="training-account-secondary">{formatNumber(returns.length, 0)} 局有收益数据</span>
      </div>
      {plot ? <div className="training-account-return-chart">
        <dl className="training-account-return-range">
          <div><dt>最低</dt><dd><ResultButton sample={plot.lowest} label="最低" onOpenReplay={onOpenReplay} /></dd></div>
          <div><dt>中位数</dt><dd>{formatChange(plot.median, "%")}</dd></div>
          <div><dt>最高</dt><dd><ResultButton sample={plot.highest} label="最高" onOpenReplay={onOpenReplay} /></dd></div>
        </dl>
        <div className="training-account-return-scale">
          <div className="training-account-return-plot" role="group" aria-label="单局收益点图，每点一局">
            <div className="training-account-return-zero" aria-hidden="true" />
            {returns.map(({ session, value }, index) => {
              const text = formatChange(value, "%");
              const name = session.identity?.name || session.identity?.symbol || "盲测场次";
              const detail = [name, session.start_date, text].filter(Boolean).join(" · ");
              return (
                <button className="training-account-return-dot" type="button" key={session.id}
                  data-return={trainingReturnGroup(value).value}
                  style={{ left: `${(value / plot.limit + 1) * 50}%`, top: `${25 + index % 3 * 25}%` }}
                  title={detail} aria-label={`查看复盘 · ${detail}`} onClick={() => onOpenReplay(session.id)} />
              );
            })}
          </div>
          <div className="training-account-return-axis" aria-hidden="true">
            <span>−{formatNumber(plot.limit, 0)}%</span>
            <span>0%</span>
            <span>+{formatNumber(plot.limit, 0)}%</span>
          </div>
        </div>
      </div> : <p className="training-account-inline-empty">当前暂无单局收益数据。</p>}
    </section>
  );
}
