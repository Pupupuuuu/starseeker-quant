import assert from "node:assert/strict";
import { test } from "node:test";
import type { TrainingAccountSession } from "../src/app/trainingAccountApi.ts";
import { outcomeTotal, sampleRate, summarizeTrainingOverview, trainingReturnPlot } from "../src/app/trainingOverview.ts";

function session(id: string, overrides: Partial<TrainingAccountSession> = {}): TrainingAccountSession {
  return {
    id, revision: 0, period: "month", status: "completed", trained_days: 21,
    initial_cash: 100000, final_equity: null, pnl: null, return_percent: null,
    market_return: null, max_drawdown: null, outcomes: null, trend: null, order_count: 0,
    short_trades: { count: 0, average_return: null }, long_trades: { count: 0, average_return: null },
    identity: null, ...overrides,
  };
}

test("整局、平仓轮次和跑赢标的分别按各自样本统计", () => {
  const summary = summarizeTrainingOverview([
    session("win", { return_percent: 12, market_return: 10,
      outcomes: { wins: 1, ties: 1, losses: 0 }, round_pnl: { profit: 900, loss: 0 } }),
    session("loss", { status: "ended_early", return_percent: -15, market_return: -12,
      outcomes: { wins: 2, ties: 0, losses: 4 }, round_pnl: { profit: 600, loss: 1200 } }),
    session("tie", { return_percent: 0, market_return: 0 }),
    session("no-benchmark", { return_percent: 20 }),
    session("no-return", { market_return: 1 }),
    session("active", { status: "active", return_percent: 40, market_return: 0, outcomes: { wins: 3, ties: 0, losses: 0 } }),
    session("unopened", { trained_days: 0, return_percent: 0 }),
  ]);

  assert.deepEqual(summary.sessionOutcomes, { wins: 2, ties: 1, losses: 1 });
  assert.deepEqual(summary.roundOutcomes, { wins: 3, ties: 1, losses: 4 });
  assert.deepEqual(summary.benchmark, { wins: 1, total: 3 });
  assert.equal(sampleRate(summary.sessionOutcomes.wins, outcomeTotal(summary.sessionOutcomes)), 50);
  assert.equal(sampleRate(summary.roundOutcomes.wins, outcomeTotal(summary.roundOutcomes)), 37.5);
  assert.deepEqual(summary.payoffRatios, { sessions: 16 / 15, rounds: 5 / 3 });
  assert.deepEqual(summary.sessionsByReturn.gain.map(({ id }) => id), ["win", "no-benchmark"]);
  assert.deepEqual(summary.returns.map(({ session: { id } }) => id), ["loss", "tie", "win", "no-benchmark"]);

  const plot = trainingReturnPlot(summary.returns);
  assert.equal(plot?.lowest.session.id, "loss");
  assert.equal(plot?.highest.session.id, "no-benchmark");
  assert.equal(plot?.median, 6);
});

test("没有样本时显示缺失，零收益单局仍可绘制且保留结算样本", () => {
  const empty = summarizeTrainingOverview([]);
  assert.equal(sampleRate(empty.benchmark.wins, empty.benchmark.total), null);
  assert.equal(trainingReturnPlot(empty.returns), null);
  assert.deepEqual(empty.payoffRatios, { sessions: null, rounds: null });

  const tied = summarizeTrainingOverview([session("tie", { return_percent: 0 })]);
  assert.equal(sampleRate(tied.sessionOutcomes.wins, outcomeTotal(tied.sessionOutcomes)), 0);
  assert.equal(sampleRate(tied.roundOutcomes.wins, outcomeTotal(tied.roundOutcomes)), null);
  const plot = trainingReturnPlot(tied.returns);
  assert.equal(plot?.lowest.session.id, "tie");
  assert.equal(plot?.highest.session.id, "tie");
  assert.equal(plot?.median, 0);
  assert.equal(plot?.limit, 1);
});

test("只有盈利样本或部分场次缺少轮次盈亏时显示缺失", () => {
  const win = session("win", { return_percent: 12,
    outcomes: { wins: 2, ties: 0, losses: 0 }, round_pnl: { profit: 600, loss: 0 } });
  assert.deepEqual(summarizeTrainingOverview([win]).payoffRatios, { sessions: null, rounds: null });

  const winWithLoss = session("win-with-loss", { return_percent: 12,
    outcomes: { wins: 2, ties: 0, losses: 1 }, round_pnl: { profit: 600, loss: 150 } });
  const legacy = session("legacy", { return_percent: -6, outcomes: { wins: 0, ties: 0, losses: 1 } });
  assert.deepEqual(summarizeTrainingOverview([winWithLoss, legacy]).payoffRatios, { sessions: 2, rounds: null });
});
