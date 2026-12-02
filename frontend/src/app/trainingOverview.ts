import type { TrainingAccountSession } from "./trainingAccountApi.ts";

export const trainingReturnGroups = [
  { value: "gain", label: "盈利", shortLabel: "盈", countKey: "wins" },
  { value: "flat", label: "持平", shortLabel: "平", countKey: "ties" },
  { value: "loss", label: "亏损", shortLabel: "亏", countKey: "losses" },
] as const;

type ReturnGroup = (typeof trainingReturnGroups)[number]["value"];
export type TrainingOutcomes = NonNullable<TrainingAccountSession["outcomes"]>;
export type TrainingReturnSample = { session: TrainingAccountSession; value: number };

export function trainingReturnGroup(value: number) {
  return value > 0 ? trainingReturnGroups[0] : value < 0 ? trainingReturnGroups[2] : trainingReturnGroups[1];
}

export function marketExcess(session: TrainingAccountSession) {
  const { return_percent, market_return } = session;
  return return_percent === null || market_return === null ? null : return_percent - market_return;
}

export function outcomeTotal({ wins, ties, losses }: TrainingOutcomes) {
  return wins + ties + losses;
}

export function sampleRate(count: number, total: number) {
  return total > 0 ? count / total * 100 : null;
}

function payoffRatio(profit: number, loss: number, { wins, losses }: TrainingOutcomes) {
  return wins > 0 && losses > 0 && loss > 0 ? (profit / wins) / (loss / losses) : null;
}

export function summarizeTrainingOverview(sessions: TrainingAccountSession[]) {
  const ended = sessions.filter((session) => session.status !== "active" && session.trained_days > 0);
  const returns: TrainingReturnSample[] = [];
  const sessionOutcomes: TrainingOutcomes = { wins: 0, ties: 0, losses: 0 };
  const roundOutcomes: TrainingOutcomes = { wins: 0, ties: 0, losses: 0 };
  const sessionsByReturn: Record<ReturnGroup, TrainingAccountSession[]> = { gain: [], flat: [], loss: [] };
  const benchmark = { wins: 0, total: 0 };
  let sessionProfit = 0;
  let sessionLoss = 0;
  let roundProfit = 0;
  let roundLoss = 0;
  let incompleteRoundPnl = false;

  for (const session of ended) {
    const { return_percent: value, outcomes, round_pnl: roundPnl } = session;
    if (value !== null) {
      returns.push({ session, value });
      const group = trainingReturnGroup(value);
      sessionsByReturn[group.value].push(session);
      sessionOutcomes[group.countKey]++;
      sessionProfit += Math.max(0, value);
      sessionLoss += Math.max(0, -value);
    }
    if (outcomes) {
      roundOutcomes.wins += outcomes.wins;
      roundOutcomes.ties += outcomes.ties;
      roundOutcomes.losses += outcomes.losses;
      if (roundPnl) {
        roundProfit += roundPnl.profit;
        roundLoss += roundPnl.loss;
      } else if (outcomes.wins || outcomes.losses) {
        incompleteRoundPnl = true;
      }
    }
    const excess = marketExcess(session);
    if (excess !== null) {
      benchmark.total++;
      if (excess > 0) benchmark.wins++;
    }
  }
  returns.sort((left, right) => left.value - right.value);
  const payoffRatios = {
    sessions: payoffRatio(sessionProfit, sessionLoss, sessionOutcomes),
    rounds: incompleteRoundPnl ? null : payoffRatio(roundProfit, roundLoss, roundOutcomes),
  };
  return { ended, returns, sessionOutcomes, roundOutcomes, sessionsByReturn, benchmark, payoffRatios };
}

export function trainingReturnPlot(returns: TrainingReturnSample[]) {
  const lowest = returns[0];
  const highest = returns.at(-1);
  if (!lowest || !highest) return null;
  const middle = Math.floor(returns.length / 2);
  const median = returns.length % 2 === 0 ? (returns[middle - 1].value + returns[middle].value) / 2 : returns[middle].value;
  const extent = Math.max(1, -lowest.value, highest.value);
  const tick = 10 ** Math.floor(Math.log10(extent));
  const limit = Math.ceil(extent / tick) * tick;
  return { lowest, highest, median, limit };
}
