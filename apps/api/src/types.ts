export type UserRole = 'fan' | 'admin';

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: string;
}

export interface UserRecord extends User {
  passwordHash: string;
}

export type MatchStatus = 'live' | 'innings_break' | 'completed';

export interface Match {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  oversLimit: number;
  status: MatchStatus;
  currentInnings: 1 | 2;
  currentSeq: number;
  battingTeam: string;
  bowlingTeam: string;
  target: number | null;
  updatedAt: string;
}

export type ExtraType = 'wide' | 'no_ball' | 'bye' | 'leg_bye';

export interface BallEvent {
  id?: number;
  matchId: string;
  seq: number;
  innings: 1 | 2;
  over: number;
  ballInOver: number;
  isLegal: boolean;
  batter: string;
  bowler: string;
  runsBatter: number;
  extras: number;
  extraType: ExtraType | null;
  isWicket: boolean;
  wicketType: string | null;
  dismissedBatter: string | null;
  commentary: string | null;
  createdAt: string;
}

export interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: string;
  isOut: boolean;
  dismissal: string | null;
}

export interface BowlerStats {
  name: string;
  legalBalls: number;
  overs: string;
  runsConceded: number;
  wickets: number;
  economy: string;
}

export interface FallOfWicket {
  wicketNumber: number;
  score: number;
  over: string;
  batter: string;
  wicketType: string;
}

export interface Scorecard {
  innings: 1 | 2;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: string;
  extras: {
    total: number;
    wides: number;
    noBalls: number;
    byes: number;
    legByes: number;
  };
  batters: BatterStats[];
  bowlers: BowlerStats[];
  fallOfWickets: FallOfWicket[];
  topScorer: { name: string; runs: number; balls: number } | null;
  topBowler: { name: string; wickets: number; runsConceded: number; overs: string } | null;
  lastBallSeq: number;
}

export type PredictionBucket = '0-5' | '6-10' | '11+';

export interface Prediction {
  id: string;
  matchId: string;
  userId: string;
  innings: 1 | 2;
  over: number;
  bucket: PredictionBucket;
  pointsAwarded: number | null;
  createdAt: string;
}

export interface LeaderboardEntry {
  userId: string;
  name: string;
  points: number;
  predictionsCount: number;
  exactHits: number;
}

export interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  text: string;
  createdAt: string;
}
