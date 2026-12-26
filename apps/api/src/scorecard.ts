import type {
  BallEvent,
  BatterStats,
  BowlerStats,
  FallOfWicket,
  Scorecard,
} from './types.js';

export function formatOvers(legalBalls: number): string {
  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInCurrentOver = legalBalls % 6;
  return `${completedOvers}.${ballsInCurrentOver}`;
}

export function calculateRunRate(runs: number, legalBalls: number): string {
  if (legalBalls <= 0) return '0.00';
  return (runs / (legalBalls / 6)).toFixed(2);
}

/**
 * Pure, deterministic scorecard calculator derived strictly from persisted balls.
 * Never mutates input arrays and handles wides/no-balls (non-legal deliveries) accurately.
 */
export function computeScorecard(balls: BallEvent[], innings: 1 | 2): Scorecard {
  const inningsBalls = balls
    .filter((b) => b.innings === innings)
    .sort((a, b) => a.seq - b.seq);

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let lastBallSeq = 0;

  const extras = {
    total: 0,
    wides: 0,
    noBalls: 0,
    byes: 0,
    legByes: 0,
  };

  const batterMap = new Map<
    string,
    { runs: number; balls: number; fours: number; sixes: number; isOut: boolean; dismissal: string | null }
  >();
  const bowlerMap = new Map<
    string,
    { legalBalls: number; runsConceded: number; wickets: number }
  >();
  const fallOfWickets: FallOfWicket[] = [];

  const ensureBatter = (name: string) => {
    let entry = batterMap.get(name);
    if (!entry) {
      entry = { runs: 0, balls: 0, fours: 0, sixes: 0, isOut: false, dismissal: null };
      batterMap.set(name, entry);
    }
    return entry;
  };

  const ensureBowler = (name: string) => {
    let entry = bowlerMap.get(name);
    if (!entry) {
      entry = { legalBalls: 0, runsConceded: 0, wickets: 0 };
      bowlerMap.set(name, entry);
    }
    return entry;
  };

  for (const ball of inningsBalls) {
    lastBallSeq = Math.max(lastBallSeq, ball.seq);
    const totalBallRuns = ball.runsBatter + ball.extras;
    runs += totalBallRuns;

    if (ball.isLegal) {
      legalBalls += 1;
    }

    // Extras breakdown
    if (ball.extras > 0) {
      extras.total += ball.extras;
      if (ball.extraType === 'wide') extras.wides += ball.extras;
      else if (ball.extraType === 'no_ball') extras.noBalls += ball.extras;
      else if (ball.extraType === 'bye') extras.byes += ball.extras;
      else if (ball.extraType === 'leg_bye') extras.legByes += ball.extras;
    }

    // Batter stats (wides do not count as balls faced)
    const batter = ensureBatter(ball.batter);
    if (ball.extraType !== 'wide') {
      batter.balls += 1;
    }
    batter.runs += ball.runsBatter;
    if (ball.runsBatter === 4) batter.fours += 1;
    if (ball.runsBatter === 6) batter.sixes += 1;

    // Bowler stats (byes and leg byes are not charged to the bowler)
    const bowler = ensureBowler(ball.bowler);
    if (ball.isLegal) {
      bowler.legalBalls += 1;
    }
    const bowlerConceded =
      ball.extraType === 'bye' || ball.extraType === 'leg_bye'
        ? ball.runsBatter
        : totalBallRuns;
    bowler.runsConceded += bowlerConceded;

    // Wickets
    if (ball.isWicket) {
      wickets += 1;
      const outName = ball.dismissedBatter ?? ball.batter;
      const outBatter = ensureBatter(outName);
      outBatter.isOut = true;
      outBatter.dismissal = ball.wicketType ?? 'out';

      // Run-outs are not credited to the bowler
      if ((ball.wicketType ?? '').toLowerCase() !== 'run out') {
        bowler.wickets += 1;
      }

      fallOfWickets.push({
        wicketNumber: wickets,
        score: runs,
        over: formatOvers(legalBalls),
        batter: outName,
        wicketType: ball.wicketType ?? 'out',
      });
    }
  }

  const batters: BatterStats[] = Array.from(batterMap.entries()).map(([name, s]) => ({
    name,
    runs: s.runs,
    balls: s.balls,
    fours: s.fours,
    sixes: s.sixes,
    strikeRate: s.balls > 0 ? ((s.runs / s.balls) * 100).toFixed(1) : '0.0',
    isOut: s.isOut,
    dismissal: s.dismissal,
  }));

  const bowlers: BowlerStats[] = Array.from(bowlerMap.entries()).map(([name, s]) => ({
    name,
    legalBalls: s.legalBalls,
    overs: formatOvers(s.legalBalls),
    runsConceded: s.runsConceded,
    wickets: s.wickets,
    economy: calculateRunRate(s.runsConceded, s.legalBalls),
  }));

  const topBatter =
    batters.length > 0
      ? [...batters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0]
      : null;

  const topBowlerEntry =
    bowlers.length > 0
      ? [...bowlers].sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0]
      : null;

  return {
    innings,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calculateRunRate(runs, legalBalls),
    extras,
    batters,
    bowlers,
    fallOfWickets,
    topScorer: topBatter
      ? { name: topBatter.name, runs: topBatter.runs, balls: topBatter.balls }
      : null,
    topBowler: topBowlerEntry
      ? {
          name: topBowlerEntry.name,
          wickets: topBowlerEntry.wickets,
          runsConceded: topBowlerEntry.runsConceded,
          overs: topBowlerEntry.overs,
        }
      : null,
    lastBallSeq,
  };
}
