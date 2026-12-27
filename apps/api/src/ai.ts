import { computeScorecard } from './scorecard.js';
import type { BallEvent, Match, Scorecard } from './types.js';

function getGeminiApiKey(): string | undefined {
  return process.env.GEMINI_API_KEY?.trim() || undefined;
}

function getGeminiModel(): string {
  return process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash';
}

async function callGemini(systemInstruction: string, userPrompt: string): Promise<string | null> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${getGeminiModel()}:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 180 },
      }),
    });
    clearTimeout(timeout);

    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * Generates a single-line commentary strictly from the ball data and current scorecard.
 * Always called asynchronously so it never blocks live WebSocket fan-out.
 */
export async function generateBallCommentary(
  ball: BallEvent,
  scorecard: Scorecard
): Promise<string> {
  const deterministic = buildDeterministicCommentary(ball, scorecard);
  if (!getGeminiApiKey()) return deterministic;

  const context = {
    over: `${ball.over}.${ball.ballInOver}`,
    batter: ball.batter,
    bowler: ball.bowler,
    runsBatter: ball.runsBatter,
    extras: ball.extras,
    extraType: ball.extraType,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType,
    score: `${scorecard.runs}/${scorecard.wickets}`,
    overs: scorecard.overs,
  };

  const aiLine = await callGemini(
    'You are a crisp cricket commentator. Write exactly ONE short exciting sentence describing the ball using ONLY the provided JSON data. Never invent stats or player history.',
    JSON.stringify(context)
  );

  return aiLine ?? deterministic;
}

function buildDeterministicCommentary(ball: BallEvent, sc: Scorecard): string {
  const scoreTag = `${sc.runs}/${sc.wickets} (${sc.overs})`;
  if (ball.isWicket) {
    return `WICKET! ${ball.dismissedBatter ?? ball.batter} is ${ball.wicketType ?? 'out'} off ${ball.bowler}. Score moves to ${scoreTag}.`;
  }
  if (ball.extraType === 'wide') {
    return `Wide ball from ${ball.bowler}, extra run gifted to the batting side. Score: ${scoreTag}.`;
  }
  if (ball.extraType === 'no_ball') {
    return `No-ball by ${ball.bowler}! ${ball.batter} scores ${ball.runsBatter} off the bat plus 1 extra. Score: ${scoreTag}.`;
  }
  if (ball.runsBatter === 6) {
    return `MASSIVE SIX! ${ball.batter} launches ${ball.bowler} over the ropes! Score: ${scoreTag}.`;
  }
  if (ball.runsBatter === 4) {
    return `FOUR! ${ball.batter} threads the gap off ${ball.bowler} to the boundary. Score: ${scoreTag}.`;
  }
  if (ball.runsBatter === 0) {
    return `Dot ball — tight line from ${ball.bowler} to ${ball.batter}. Score: ${scoreTag}.`;
  }
  return `${ball.runsBatter} run${ball.runsBatter === 1 ? '' : 's'} taken by ${ball.batter} off ${ball.bowler}. Score: ${scoreTag}.`;
}

/**
 * Generates 3 grounded highlights when an innings concludes (G2).
 */
export function generateInningsHighlights(
  battingTeam: string,
  scorecard: Scorecard
): string[] {
  const highlights: string[] = [
    `${battingTeam} finished on ${scorecard.runs}/${scorecard.wickets} in ${scorecard.overs} overs (RR ${scorecard.runRate}).`,
  ];
  if (scorecard.topScorer) {
    highlights.push(
      `Top scorer: ${scorecard.topScorer.name} with ${scorecard.topScorer.runs} off ${scorecard.topScorer.balls} balls.`
    );
  }
  if (scorecard.topBowler) {
    highlights.push(
      `Best bowler: ${scorecard.topBowler.name} took ${scorecard.topBowler.wickets} wicket(s) for ${scorecard.topBowler.runsConceded} runs in ${scorecard.topBowler.overs} overs.`
    );
  }
  while (highlights.length < 3) {
    highlights.push(`Total extras conceded: ${scorecard.extras.total}.`);
  }
  return highlights.slice(0, 3);
}

/**
 * Grounded Q&A ("Ask the match"). Never invents numbers and refuses questions
 * that cannot be answered strictly from stored match data.
 */
export async function answerMatchQuestion(
  match: Match,
  balls: BallEvent[],
  question: string
): Promise<{ answer: string; grounded: boolean }> {
  const currentScorecard = computeScorecard(balls, match.currentInnings);
  const firstInningsScorecard = computeScorecard(balls, 1);

  const matchData = {
    match: {
      id: match.id,
      title: match.title,
      battingTeam: match.battingTeam,
      bowlingTeam: match.bowlingTeam,
      currentInnings: match.currentInnings,
      status: match.status,
      target: match.target,
    },
    currentScorecard,
    firstInningsScorecard: match.currentInnings === 2 ? firstInningsScorecard : undefined,
    recentBalls: balls.slice(-6),
  };

  if (getGeminiApiKey()) {
    const aiAnswer = await callGemini(
      [
        'You are Krikbuzz Live stats assistant.',
        'Answer the user question ONLY using the MATCH_DATA JSON below.',
        'Do NOT invent numbers, players, weather, history, or predictions.',
        'If the question cannot be answered strictly from MATCH_DATA, reply: "I cannot answer that from the current match data."',
      ].join(' '),
      `MATCH_DATA:\n${JSON.stringify(matchData)}\n\nQUESTION: ${question}`
    );

    if (aiAnswer) {
      const refused = aiAnswer.toLowerCase().includes('cannot answer that from the current match data');
      return { answer: aiAnswer, grounded: !refused };
    }
  }

  return answerDeterministically(match, balls, currentScorecard, question);
}

function answerDeterministically(
  match: Match,
  balls: BallEvent[],
  sc: Scorecard,
  rawQuestion: string
): { answer: string; grounded: boolean } {
  const q = rawQuestion.toLowerCase();

  if (balls.length === 0) {
    return {
      answer: 'I cannot answer that yet because no balls have been bowled in this match.',
      grounded: false,
    };
  }

  if (q.includes('top scorer') || q.includes('highest scorer') || q.includes('most runs')) {
    if (!sc.topScorer) {
      return { answer: 'No batter has scored runs yet.', grounded: true };
    }
    return {
      answer: `${sc.topScorer.name} is the top scorer with ${sc.topScorer.runs} runs off ${sc.topScorer.balls} balls.`,
      grounded: true,
    };
  }

  if (q.includes('top bowler') || q.includes('most wickets') || q.includes('best bowler')) {
    if (!sc.topBowler) {
      return { answer: 'No bowling data is available yet.', grounded: true };
    }
    return {
      answer: `${sc.topBowler.name} leads the bowling with ${sc.topBowler.wickets} wicket(s) for ${sc.topBowler.runsConceded} runs in ${sc.topBowler.overs} overs.`,
      grounded: true,
    };
  }

  if (q.includes('run rate') || /\brr\b/.test(q)) {
    return {
      answer: `${match.battingTeam}'s current run rate is ${sc.runRate} (${sc.runs}/${sc.wickets} in ${sc.overs} overs).`,
      grounded: true,
    };
  }

  if (q.includes('extra') || q.includes('wide') || q.includes('no ball')) {
    return {
      answer: `Total extras: ${sc.extras.total} (wides: ${sc.extras.wides}, no-balls: ${sc.extras.noBalls}, byes: ${sc.extras.byes}, leg byes: ${sc.extras.legByes}).`,
      grounded: true,
    };
  }

  if (q.includes('wicket')) {
    return {
      answer: `${match.battingTeam} has lost ${sc.wickets} wicket(s) in ${sc.overs} overs.`,
      grounded: true,
    };
  }

  if (q.includes('target')) {
    if (match.target === null) {
      return {
        answer: 'There is no target set yet — this is the first innings.',
        grounded: true,
      };
    }
    return {
      answer: `The target is ${match.target} runs. ${match.battingTeam} is on ${sc.runs}/${sc.wickets} (${sc.overs} overs).`,
      grounded: true,
    };
  }

  if (q.includes('score') || q.includes('over')) {
    return {
      answer: `${match.battingTeam} is ${sc.runs}/${sc.wickets} after ${sc.overs} overs (run rate ${sc.runRate}).`,
      grounded: true,
    };
  }

  if (q.includes('last ball') || q.includes('latest ball') || q.includes('recent')) {
    const last = balls[balls.length - 1];
    return {
      answer: `Last ball (${last.over}.${last.ballInOver}): ${last.bowler} to ${last.batter} — ${
        last.isWicket
          ? `WICKET (${last.wicketType ?? 'out'})`
          : `${last.runsBatter + last.extras} run(s)`
      }.`,
      grounded: true,
    };
  }

  return {
    answer: 'I cannot answer that from the current match data.',
    grounded: false,
  };
}
