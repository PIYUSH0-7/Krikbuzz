import { computeScorecard } from './scorecard.js';
import {
  getAllMatchBalls,
  getMatchById,
  insertBallWithNextSeq,
  resetMatchBallsForLoop,
  updateMatchState,
} from './repositories.js';
import type { BallEvent, ExtraType, Scorecard } from './types.js';

const TEAM_LINEUPS: Record<string, { batters: string[]; bowlers: string[] }> = {
  IND: {
    batters: ['R. Sharma', 'V. Kohli', 'S. Gill', 'S. Yadav', 'H. Pandya', 'R. Jadeja', 'K.L. Rahul'],
    bowlers: ['J. Bumrah', 'M. Shami', 'M. Siraj', 'K. Yadav', 'H. Pandya'],
  },
  AUS: {
    batters: ['T. Head', 'M. Marsh', 'S. Smith', 'G. Maxwell', 'M. Stoinis', 'J. Inglis', 'P. Cummins'],
    bowlers: ['M. Starc', 'P. Cummins', 'J. Hazlewood', 'A. Zampa', 'M. Stoinis'],
  },
};

export interface SimulatedBallResult {
  ball: BallEvent;
  scorecard: Scorecard;
  inningsEnded: boolean;
  matchReset: boolean;
}

type BallListener = (result: SimulatedBallResult) => void;

const listeners = new Set<BallListener>();
const simulatorTimers = new Map<string, NodeJS.Timeout>();

export function onBallSimulated(listener: BallListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emitBall(result: SimulatedBallResult): void {
  for (const listener of listeners) {
    try {
      listener(result);
    } catch (err) {
      console.error('Ball listener error:', err);
    }
  }
}

function pickOutcome(): {
  runsBatter: number;
  extras: number;
  extraType: ExtraType | null;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
} {
  const r = Math.random();
  if (r < 0.24) return { runsBatter: 0, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.56) return { runsBatter: 1, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.70) return { runsBatter: 2, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.82) return { runsBatter: 4, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.89) return { runsBatter: 6, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.93) return { runsBatter: 0, extras: 1, extraType: 'wide', isLegal: false, isWicket: false, wicketType: null };
  if (r < 0.95) return { runsBatter: 1, extras: 1, extraType: 'no_ball', isLegal: false, isWicket: false, wicketType: null };
  const wicketTypes = ['caught', 'bowled', 'lbw', 'run out'];
  const wicketType = wicketTypes[Math.floor(Math.random() * wicketTypes.length)];
  return { runsBatter: 0, extras: 0, extraType: null, isLegal: true, isWicket: true, wicketType };
}

export function simulateNextBall(matchId: string): SimulatedBallResult {
  let match = getMatchById(matchId);
  if (!match) {
    throw new Error(`Match "${matchId}" not found`);
  }

  let matchReset = false;
  if (match.status === 'completed') {
    resetMatchBallsForLoop(matchId, match.teamA, match.teamB);
    match = getMatchById(matchId)!;
    matchReset = true;
  }

  const allBalls = getAllMatchBalls(matchId);
  const currentSc = computeScorecard(allBalls, match.currentInnings);

  const over = Math.floor(currentSc.legalBalls / 6);
  const ballInOver = (currentSc.legalBalls % 6) + 1;

  const batLineup = TEAM_LINEUPS[match.battingTeam]?.batters ?? TEAM_LINEUPS.IND.batters;
  const bowlLineup = TEAM_LINEUPS[match.bowlingTeam]?.bowlers ?? TEAM_LINEUPS.AUS.bowlers;

  const batterIndex = Math.min(currentSc.wickets + (currentSc.legalBalls % 2), batLineup.length - 1);
  const bowlerIndex = over % bowlLineup.length;

  const batter = batLineup[batterIndex];
  const bowler = bowlLineup[bowlerIndex];
  const outcome = pickOutcome();

  const ball = insertBallWithNextSeq({
    matchId,
    innings: match.currentInnings,
    over,
    ballInOver,
    isLegal: outcome.isLegal,
    batter,
    bowler,
    runsBatter: outcome.runsBatter,
    extras: outcome.extras,
    extraType: outcome.extraType,
    isWicket: outcome.isWicket,
    wicketType: outcome.wicketType,
    dismissedBatter: outcome.isWicket ? batter : null,
    commentary: null,
  });

  const updatedBalls = [...allBalls, ball];
  const updatedSc = computeScorecard(updatedBalls, match.currentInnings);

  const maxLegalBalls = match.oversLimit * 6;
  const allOut = updatedSc.wickets >= batLineup.length - 1;
  const targetChased =
    match.currentInnings === 2 && match.target !== null && updatedSc.runs >= match.target;
  const inningsEnded = updatedSc.legalBalls >= maxLegalBalls || allOut || targetChased;

  if (inningsEnded) {
    if (match.currentInnings === 1) {
      updateMatchState(matchId, {
        currentInnings: 2,
        battingTeam: match.teamB,
        bowlingTeam: match.teamA,
        target: updatedSc.runs + 1,
        status: 'live',
      });
    } else {
      updateMatchState(matchId, { status: 'completed' });
    }
  }

  const result: SimulatedBallResult = {
    ball,
    scorecard: updatedSc,
    inningsEnded,
    matchReset,
  };

  emitBall(result);
  return result;
}

export function startMatchSimulator(matchId: string, intervalMs = 2500): void {
  if (simulatorTimers.has(matchId)) return;

  const timer = setInterval(() => {
    try {
      simulateNextBall(matchId);
    } catch (err) {
      console.error(`Simulator error for match "${matchId}":`, err);
    }
  }, Math.max(500, intervalMs));

  simulatorTimers.set(matchId, timer);
  console.log(`Ball simulator started for "${matchId}" (${intervalMs}ms interval).`);
}

export function stopMatchSimulator(matchId: string): void {
  const timer = simulatorTimers.get(matchId);
  if (timer) {
    clearInterval(timer);
    simulatorTimers.delete(matchId);
  }
}
