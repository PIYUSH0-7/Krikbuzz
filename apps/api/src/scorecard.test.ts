import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateRunRate, computeScorecard, formatOvers } from './scorecard.js';
import type { BallEvent } from './types.js';

function makeBall(overrides: Partial<BallEvent> & { seq: number }): BallEvent {
  return {
    matchId: 'demo',
    innings: 1,
    over: 0,
    ballInOver: 1,
    isLegal: true,
    batter: 'V. Kohli',
    bowler: 'J. Bumrah',
    runsBatter: 0,
    extras: 0,
    extraType: null,
    isWicket: false,
    wicketType: null,
    dismissedBatter: null,
    commentary: null,
    createdAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

describe('scorecard utilities', () => {
  it('formats overs using legal balls only', () => {
    assert.equal(formatOvers(0), '0.0');
    assert.equal(formatOvers(5), '0.5');
    assert.equal(formatOvers(6), '1.0');
    assert.equal(formatOvers(14), '2.2');
  });

  it('calculates run rate safely when zero legal balls bowled', () => {
    assert.equal(calculateRunRate(0, 0), '0.00');
    assert.equal(calculateRunRate(5, 0), '0.00');
    assert.equal(calculateRunRate(12, 6), '12.00');
    assert.equal(calculateRunRate(10, 3), '20.00');
  });

  it('computes runs, wickets, overs, extras, and run rate accurately with wides and no-balls', () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, runsBatter: 4, ballInOver: 1 }),
      makeBall({ seq: 2, isLegal: false, extras: 1, extraType: 'wide', ballInOver: 1 }),
      makeBall({ seq: 3, isLegal: false, runsBatter: 1, extras: 1, extraType: 'no_ball', ballInOver: 1 }),
      makeBall({ seq: 4, runsBatter: 6, ballInOver: 2, batter: 'R. Sharma' }),
      makeBall({ seq: 5, isWicket: true, wicketType: 'caught', dismissedBatter: 'R. Sharma', batter: 'R. Sharma', ballInOver: 3 }),
      makeBall({ seq: 6, extras: 1, extraType: 'leg_bye', ballInOver: 4, batter: 'S. Gill' }),
    ];

    const sc = computeScorecard(balls, 1);

    assert.equal(sc.runs, 14);
    assert.equal(sc.wickets, 1);
    assert.equal(sc.legalBalls, 4);
    assert.equal(sc.overs, '0.4');
    assert.equal(sc.runRate, '21.00');
    assert.equal(sc.extras.total, 3);
    assert.equal(sc.extras.wides, 1);
    assert.equal(sc.extras.noBalls, 1);
    assert.equal(sc.extras.legByes, 1);
    assert.equal(sc.topScorer?.name, 'R. Sharma');
    assert.equal(sc.topScorer?.runs, 6);
    assert.equal(sc.topBowler?.wickets, 1);
    assert.equal(sc.topBowler?.runsConceded, 13); // excludes 1 leg bye
    assert.equal(sc.fallOfWickets.length, 1);
    assert.equal(sc.fallOfWickets[0].score, 13);
    assert.equal(sc.lastBallSeq, 6);
  });

  it('ignores balls from the other innings', () => {
    const balls: BallEvent[] = [
      makeBall({ seq: 1, innings: 1, runsBatter: 4 }),
      makeBall({ seq: 2, innings: 2, runsBatter: 6 }),
    ];
    const sc1 = computeScorecard(balls, 1);
    const sc2 = computeScorecard(balls, 2);
    assert.equal(sc1.runs, 4);
    assert.equal(sc2.runs, 6);
  });
});
