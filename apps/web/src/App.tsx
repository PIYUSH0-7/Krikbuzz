import React, { useEffect, useRef, useState } from 'react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/+$/, '') ?? '';
const WS_URL = (import.meta.env.VITE_WS_URL as string | undefined)?.replace(/\/+$/, '') ?? '';

interface User {
  id: string;
  email: string;
  name: string;
  role: 'fan' | 'admin';
}

interface BallEvent {
  seq: number;
  innings: 1 | 2;
  over: number;
  ballInOver: number;
  isLegal: boolean;
  batter: string;
  bowler: string;
  runsBatter: number;
  extras: number;
  extraType: string | null;
  isWicket: boolean;
  wicketType: string | null;
  commentary: string | null;
}

interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: string;
  isOut: boolean;
  dismissal: string | null;
}

interface BowlerStats {
  name: string;
  overs: string;
  runsConceded: number;
  wickets: number;
  economy: string;
}

interface FallOfWicket {
  wicketNumber: number;
  score: number;
  over: string;
  batter: string;
  wicketType: string;
}

interface Scorecard {
  innings: 1 | 2;
  runs: number;
  wickets: number;
  overs: string;
  runRate: string;
  extras?: {
    total: number;
    wides: number;
    noBalls: number;
    byes: number;
    legByes: number;
  };
  batters?: BatterStats[];
  bowlers?: BowlerStats[];
  fallOfWickets?: FallOfWicket[];
  topScorer: { name: string; runs: number; balls: number } | null;
}

interface MatchSummary {
  id: string;
  title: string;
  battingTeam: string;
  bowlingTeam: string;
  currentInnings: 1 | 2;
  target: number | null;
  status: string;
  scorecard: Scorecard;
}

interface LeaderboardEntry {
  userId: string;
  name: string;
  points: number;
  predictionsCount: number;
  exactHits: number;
}

interface ChatMessage {
  id: string;
  userName: string;
  text: string;
  createdAt: string;
}

const MATCH_ID = 'demo';

function ballBadge(ball: BallEvent): { label: string; cls: string } {
  if (ball.isWicket) return { label: 'W', cls: 'badge-wicket' };
  if (ball.extraType === 'wide') return { label: 'WD', cls: 'badge-extra' };
  if (ball.extraType === 'no_ball') return { label: 'NB', cls: 'badge-extra' };
  if (ball.runsBatter === 6) return { label: '6', cls: 'badge-six' };
  if (ball.runsBatter === 4) return { label: '4', cls: 'badge-four' };
  return { label: String(ball.runsBatter + ball.extras), cls: '' };
}

export default function App() {
  const [tab, setTab] = useState<'feed' | 'scorecard' | 'predict' | 'chat' | 'ask'>('feed');
  const [connected, setConnected] = useState(false);
  const [alertsEnabled, setAlertsEnabled] = useState(
    () => typeof Notification !== 'undefined' && Notification.permission === 'granted'
  );
  const [wicketToast, setWicketToast] = useState<string | null>(null);
  const [match, setMatch] = useState<MatchSummary | null>(() => {
    try {
      const cached = localStorage.getItem('krikbuzz_cached_match');
      return cached ? JSON.parse(cached) : null;
    } catch {
      return null;
    }
  });
  const [balls, setBalls] = useState<BallEvent[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [highlights, setHighlights] = useState<string[] | null>(null);

  // Auth
  const [token, setToken] = useState<string>(() => localStorage.getItem('krikbuzz_token') ?? '');
  const [user, setUser] = useState<User | null>(() => {
    try {
      const raw = localStorage.getItem('krikbuzz_user');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authName, setAuthName] = useState('');
  const [authEmail, setAuthEmail] = useState('fan@krikbuzz.live');
  const [authPassword, setAuthPassword] = useState('FanPass123!');
  const [authError, setAuthError] = useState('');

  // Predictions
  const [predBucket, setPredBucket] = useState<'0-5' | '6-10' | '11+'>('6-10');
  const [predMsg, setPredMsg] = useState<{ ok?: string; err?: string }>({});

  // Chat
  const [chatText, setChatText] = useState('');
  const [chatError, setChatError] = useState('');

  // Ask AI
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [asking, setAsking] = useState(false);

  const lastSeqRef = useRef<number>(0);

  // Initial HTTP hydration
  useEffect(() => {
    async function load() {
      try {
        const [mRes, lRes, cRes] = await Promise.all([
          fetch(`${API_BASE}/api/matches`),
          fetch(`${API_BASE}/api/matches/${MATCH_ID}/leaderboard`),
          fetch(`${API_BASE}/api/matches/${MATCH_ID}/chat`),
        ]);
        if (mRes.ok) {
          const data = await mRes.json();
          const demo = data.matches.find((m: MatchSummary) => m.id === MATCH_ID) ?? data.matches[0];
          if (demo) {
            setMatch(demo);
            localStorage.setItem('krikbuzz_cached_match', JSON.stringify(demo));
          }
        }
        if (lRes.ok) {
          const data = await lRes.json();
          setLeaderboard(data.leaderboard ?? []);
        }
        if (cRes.ok) {
          const data = await cRes.json();
          setChat(data.messages ?? []);
        }
      } catch {
        // Offline fallback uses cached match
      }
    }
    load();
  }, []);

  // WebSocket live feed + reconnect replay
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout>;
    let attempt = 0;

    function connect() {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsBase = WS_URL || `${proto}//${window.location.host}/ws`;
      const url = `${wsBase}?matchId=${MATCH_ID}&since=${lastSeqRef.current}`;
      ws = new WebSocket(url);

      ws.onopen = () => {
        attempt = 0;
        setConnected(true);
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'ball') {
            if (msg.seq <= lastSeqRef.current) return;
            const isReplay = lastSeqRef.current === 0 && msg.scorecard == null;
            lastSeqRef.current = msg.seq;
            setBalls((prev) => [msg.ball, ...prev.filter((b) => b.seq !== msg.seq)].slice(0, 60));
            if (msg.scorecard) {
              setMatch((prev) => {
                if (!prev) return prev;
                const updated = { ...prev, scorecard: msg.scorecard };
                localStorage.setItem('krikbuzz_cached_match', JSON.stringify(updated));
                return updated;
              });
            }
            if (!isReplay && msg.ball?.isWicket) {
              const title = 'WICKET!';
              const body = `${msg.ball.batter} (${msg.ball.wicketType ?? 'out'}) off ${msg.ball.bowler}`;
              setWicketToast(`${title} ${body}`);
              setTimeout(() => setWicketToast(null), 4000);
              if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                new Notification(title, { body, tag: 'krikbuzz-wicket' });
              }
            }
          } else if (msg.type === 'commentary') {
            setBalls((prev) =>
              prev.map((b) => (b.seq === msg.seq ? { ...b, commentary: msg.text } : b))
            );
          } else if (msg.type === 'chat' && msg.message) {
            setChat((prev) => [...prev.slice(-49), msg.message]);
          } else if (msg.type === 'leaderboard' && Array.isArray(msg.leaderboard)) {
            setLeaderboard(msg.leaderboard);
          } else if (msg.type === 'innings_summary' && Array.isArray(msg.highlights)) {
            setHighlights(msg.highlights);
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        setConnected(false);
        if (!closed) {
          const delay = Math.min(8000, 500 * 2 ** attempt) + Math.random() * 400;
          attempt += 1;
          retryTimer = setTimeout(connect, delay);
        }
      };
    }

    connect();
    return () => {
      closed = true;
      clearTimeout(retryTimer);
      ws?.close();
    };
  }, []);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError('');
    const endpoint = authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
    const body =
      authMode === 'signup'
        ? { name: authName.trim(), email: authEmail, password: authPassword }
        : { email: authEmail, password: authPassword };
    const res = await fetch(`${API_BASE}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      setAuthError(data.error ?? (authMode === 'signup' ? 'Sign up failed' : 'Login failed'));
      return;
    }
    setToken(data.token);
    setUser(data.user);
    localStorage.setItem('krikbuzz_token', data.token);
    localStorage.setItem('krikbuzz_user', JSON.stringify(data.user));
  }

  function handleLogout() {
    setToken('');
    setUser(null);
    localStorage.removeItem('krikbuzz_token');
    localStorage.removeItem('krikbuzz_user');
  }

  async function handlePredict() {
    setPredMsg({});
    if (!token) {
      setPredMsg({ err: 'Please log in first to submit a prediction.' });
      return;
    }
    const nextOver = match ? Math.floor(Number(match.scorecard.overs.split('.')[0])) + 1 : 1;
    const res = await fetch(`${API_BASE}/api/matches/${MATCH_ID}/predictions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        innings: match?.currentInnings ?? 1,
        over: nextOver,
        bucket: predBucket,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setPredMsg({ err: data.error ?? 'Could not submit prediction' });
      return;
    }
    setPredMsg({ ok: `Locked in ${predBucket} runs for Over ${nextOver + 1}!` });
  }

  async function handleSendChat(e: React.FormEvent) {
    e.preventDefault();
    setChatError('');
    if (!token) {
      setChatError('Please log in to chat.');
      return;
    }
    if (!chatText.trim()) return;
    const res = await fetch(`${API_BASE}/api/matches/${MATCH_ID}/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text: chatText }),
    });
    const data = await res.json();
    if (!res.ok) {
      setChatError(data.error ?? 'Message blocked');
      return;
    }
    setChatText('');
  }

  async function handleAsk(qOverride?: string) {
    const q = (qOverride ?? question).trim();
    if (!q) return;
    setAsking(true);
    setAnswer('');
    try {
      const res = await fetch(`${API_BASE}/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q }),
      });
      const data = await res.json();
      setAnswer(data.answer ?? 'No answer available.');
    } finally {
      setAsking(false);
    }
  }

  async function handleAdminSimulate() {
    if (!token) return;
    await fetch(`${API_BASE}/api/matches/${MATCH_ID}/simulate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  function handleVoiceAsk() {
    const SpeechRec =
      (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
        .SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
    if (!SpeechRec) {
      setAnswer('Voice input is not supported in this browser.');
      return;
    }
    const rec = new SpeechRec() as {
      lang: string;
      onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
      start: () => void;
    };
    rec.lang = 'en-IN';
    rec.onresult = (e) => {
      const transcript = e.results[0][0].transcript;
      setQuestion(transcript);
      handleAsk(transcript);
    };
    rec.start();
  }

  async function handleEnableAlerts() {
    if (typeof Notification === 'undefined') return;
    const perm = await Notification.requestPermission();
    setAlertsEnabled(perm === 'granted');
  }

  // Derived "This Over" and Manhattan chart data from current innings balls
  const currentInningsBalls = balls
    .filter((b) => b.innings === (match?.currentInnings ?? 1))
    .slice()
    .sort((a, b) => a.seq - b.seq);
  const recentSix = currentInningsBalls.slice(-6);

  const overBuckets = new Map<number, { runs: number; wickets: number }>();
  for (const b of currentInningsBalls) {
    const entry = overBuckets.get(b.over) ?? { runs: 0, wickets: 0 };
    entry.runs += b.runsBatter + b.extras;
    if (b.isWicket) entry.wickets += 1;
    overBuckets.set(b.over, entry);
  }
  const manhattanOvers = Array.from(overBuckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([over, data]) => ({ over, ...data }));
  const maxOverRuns = Math.max(6, ...manhattanOvers.map((o) => o.runs));

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span>🏏 Krikbuzz Live</span>
          <span
            className={`status-pill ${connected ? 'status-live' : 'status-offline'}`}
            aria-live="polite"
          >
            {connected ? 'Live' : 'Reconnecting'}
          </span>
        </div>
        <div className="row">
          {typeof Notification !== 'undefined' && (
            <button
              className={`btn ${alertsEnabled ? 'btn-ghost' : ''}`}
              onClick={handleEnableAlerts}
              title="Toggle browser wicket alerts"
            >
              {alertsEnabled ? 'Alerts On' : 'Enable Alerts'}
            </button>
          )}
          {user ? (
            <>
              <span className="muted">
                {user.name} ({user.role})
              </span>
              {user.role === 'admin' && (
                <button className="btn" onClick={handleAdminSimulate}>
                  Bowl Ball
                </button>
              )}
              <button className="btn btn-ghost" onClick={handleLogout}>
                Log out
              </button>
            </>
          ) : (
            <span className="muted">Guest viewer</span>
          )}
        </div>
      </header>

      <section className="card scoreboard" aria-live="polite">
        <div className="muted">{match?.title ?? 'IND vs AUS — Live T5 Demo'}</div>
        <div className="score-main">
          {match ? `${match.battingTeam} ${match.scorecard.runs}/${match.scorecard.wickets}` : 'Loading...'}
        </div>
        <div className="score-meta">
          <span>Overs: {match?.scorecard.overs ?? '0.0'}</span>
          <span>RR: {match?.scorecard.runRate ?? '0.00'}</span>
          {match?.target ? <span>Target: {match.target}</span> : null}
          {match?.scorecard.topScorer ? (
            <span>
              Top: {match.scorecard.topScorer.name} ({match.scorecard.topScorer.runs})
            </span>
          ) : null}
        </div>
        {recentSix.length > 0 && (
          <div className="this-over" aria-label="Recent deliveries">
            <span className="muted" style={{ color: '#065f46', fontWeight: 600 }}>Recent:</span>
            {recentSix.map((b) => {
              const badge = ballBadge(b);
              return (
                <span key={b.seq} className={`over-dot ${badge.cls}`}>
                  {badge.label}
                </span>
              );
            })}
          </div>
        )}
        {manhattanOvers.length > 0 && (
          <div className="manhattan-wrap" aria-label="Runs per over chart">
            <div className="muted" style={{ color: '#065f46', fontWeight: 600, marginBottom: 4 }}>
              Manhattan Chart (runs / over)
            </div>
            <svg width="100%" height="62" viewBox={`0 0 ${Math.max(1, manhattanOvers.length) * 44} 62`}>
              {manhattanOvers.map((o, i) => {
                const barH = Math.max(4, Math.round((o.runs / maxOverRuns) * 34));
                const x = i * 44 + 8;
                const y = 44 - barH;
                return (
                  <g key={o.over}>
                    <rect x={x} y={y} width={28} height={barH} rx={4} fill="#059669" opacity="0.88" />
                    <text x={x + 14} y={58} textAnchor="middle" fontSize="10" fill="#065f46">
                      O{o.over + 1}
                    </text>
                    <text x={x + 14} y={Math.max(9, y - 3)} textAnchor="middle" fontSize="9" fill="#064e3b" fontWeight="700">
                      {o.runs}
                    </text>
                    {o.wickets > 0 && (
                      <circle cx={x + 24} cy={Math.max(5, y)} r={4} fill="#dc2626" />
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </section>

      {highlights && (
        <section className="card" aria-label="Innings summary">
          <strong style={{ color: '#34d399' }}>Innings Summary</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {highlights.map((h, i) => (
              <li key={i}>{h}</li>
            ))}
          </ul>
        </section>
      )}

      {!user && (
        <form className="card" onSubmit={handleAuthSubmit} aria-label="Authentication form">
          <div className="row" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
            <strong>{authMode === 'login' ? 'Log in' : 'Create fan account'}</strong>
            <div className="row">
              <button
                type="button"
                className={`chip ${authMode === 'login' ? 'tab active' : ''}`}
                onClick={() => {
                  setAuthMode('login');
                  setAuthError('');
                }}
              >
                Log in
              </button>
              <button
                type="button"
                className={`chip ${authMode === 'signup' ? 'tab active' : ''}`}
                onClick={() => {
                  setAuthMode('signup');
                  setAuthError('');
                }}
              >
                Sign up
              </button>
            </div>
          </div>
          {authError && <div className="error-banner">{authError}</div>}
          <div className="row">
            {authMode === 'signup' && (
              <input
                className="input"
                value={authName}
                onChange={(e) => setAuthName(e.target.value)}
                placeholder="Your name"
                aria-label="Name"
                required
              />
            )}
            <input
              className="input"
              value={authEmail}
              onChange={(e) => setAuthEmail(e.target.value)}
              placeholder="Email"
              aria-label="Email"
              required
            />
            <input
              className="input"
              type="password"
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
              placeholder="Password"
              aria-label="Password"
              required
            />
            <button className="btn" type="submit">
              {authMode === 'login' ? 'Login' : 'Sign up'}
            </button>
          </div>
        </form>
      )}

      <nav className="tabs" role="tablist" aria-label="Match sections">
        {(['feed', 'scorecard', 'predict', 'chat', 'ask'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            className={`tab ${tab === t ? 'active' : ''}`}
            onClick={() => setTab(t)}
          >
            {t === 'feed'
              ? 'Live Feed'
              : t === 'scorecard'
              ? 'Scorecard'
              : t === 'predict'
              ? 'Predict'
              : t === 'chat'
              ? 'Fan Chat'
              : 'Ask AI'}
          </button>
        ))}
      </nav>

      {tab === 'scorecard' && (
        <section className="card" aria-label="Full scorecard">
          <h3 style={{ marginTop: 0 }}>Batting</h3>
          {match?.scorecard.batters && match.scorecard.batters.length > 0 ? (
            <table className="score-table">
              <thead>
                <tr>
                  <th>Batter</th>
                  <th className="num">R</th>
                  <th className="num">B</th>
                  <th className="num">4s</th>
                  <th className="num">6s</th>
                  <th className="num">SR</th>
                </tr>
              </thead>
              <tbody>
                {match.scorecard.batters.map((b) => (
                  <tr key={b.name}>
                    <td>
                      <strong>{b.name}</strong>
                      <div className="muted" style={{ fontSize: '0.72rem' }}>
                        {b.isOut ? b.dismissal ?? 'out' : 'not out'}
                      </div>
                    </td>
                    <td className="num"><strong>{b.runs}</strong></td>
                    <td className="num">{b.balls}</td>
                    <td className="num">{b.fours}</td>
                    <td className="num">{b.sixes}</td>
                    <td className="num">{b.strikeRate}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">No batting stats yet.</p>
          )}

          {match?.scorecard.extras && (
            <p className="muted" style={{ marginBottom: 14 }}>
              <strong>Extras:</strong> {match.scorecard.extras.total} (wd {match.scorecard.extras.wides}, nb{' '}
              {match.scorecard.extras.noBalls}, b {match.scorecard.extras.byes}, lb {match.scorecard.extras.legByes})
            </p>
          )}

          <h3>Bowling</h3>
          {match?.scorecard.bowlers && match.scorecard.bowlers.length > 0 ? (
            <table className="score-table">
              <thead>
                <tr>
                  <th>Bowler</th>
                  <th className="num">O</th>
                  <th className="num">R</th>
                  <th className="num">W</th>
                  <th className="num">Econ</th>
                </tr>
              </thead>
              <tbody>
                {match.scorecard.bowlers.map((bw) => (
                  <tr key={bw.name}>
                    <td><strong>{bw.name}</strong></td>
                    <td className="num">{bw.overs}</td>
                    <td className="num">{bw.runsConceded}</td>
                    <td className="num"><strong>{bw.wickets}</strong></td>
                    <td className="num">{bw.economy}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="muted">No bowling stats yet.</p>
          )}

          {match?.scorecard.fallOfWickets && match.scorecard.fallOfWickets.length > 0 && (
            <>
              <h3>Fall of Wickets</h3>
              <p className="muted">
                {match.scorecard.fallOfWickets
                  .map((f) => `${f.wicketNumber}-${f.score} (${f.batter}, ${f.over})`)
                  .join(' · ')}
              </p>
            </>
          )}
        </section>
      )}

      {tab === 'feed' && (
        <section className="card" aria-label="Ball by ball feed">
          {balls.length === 0 ? (
            <p className="muted">Waiting for the next delivery…</p>
          ) : (
            balls.map((ball) => {
              const badge = ballBadge(ball);
              return (
                <div key={ball.seq} className="ball-item">
                  <div className={`ball-badge ${badge.cls}`}>{badge.label}</div>
                  <div>
                    <div>
                      <strong>
                        {ball.over}.{ball.ballInOver}
                      </strong>{' '}
                      {ball.bowler} to {ball.batter}{' '}
                      <span className="muted">#{ball.seq}</span>
                    </div>
                    <div className="muted">
                      {ball.commentary ?? 'Generating AI commentary…'}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </section>
      )}

      {tab === 'predict' && (
        <section className="card" aria-label="Over predictions and leaderboard">
          <h3 style={{ marginTop: 0 }}>Predict runs in the next over</h3>
          {predMsg.err && <div className="error-banner">{predMsg.err}</div>}
          {predMsg.ok && <div className="ok-banner">{predMsg.ok}</div>}
          <div className="row" style={{ marginBottom: 12 }}>
            {(['0-5', '6-10', '11+'] as const).map((b) => (
              <button
                key={b}
                className={`btn ${predBucket === b ? '' : 'btn-ghost'}`}
                onClick={() => setPredBucket(b)}
              >
                {b} runs
              </button>
            ))}
            <button className="btn" onClick={handlePredict}>
              Submit
            </button>
          </div>
          <h4>Live Leaderboard</h4>
          {leaderboard.length === 0 ? (
            <p className="muted">No scored predictions yet.</p>
          ) : (
            leaderboard.map((entry, idx) => (
              <div key={entry.userId} className="leaderboard-row">
                <span>
                  #{idx + 1} {entry.name}
                </span>
                <strong>{entry.points} pts</strong>
              </div>
            ))
          )}
        </section>
      )}

      {tab === 'chat' && (
        <section className="card" aria-label="Moderated fan chat">
          {chatError && <div className="error-banner">{chatError}</div>}
          <div className="chat-list">
            {chat.length === 0 ? (
              <p className="muted">No messages yet. Say hello!</p>
            ) : (
              chat.map((m) => (
                <div key={m.id} className="chat-msg">
                  <strong>{m.userName}:</strong> {m.text}
                </div>
              ))
            )}
          </div>
          <form className="row" onSubmit={handleSendChat}>
            <input
              className="input"
              value={chatText}
              onChange={(e) => setChatText(e.target.value)}
              placeholder="Send a message (max 5 per 10s)…"
              aria-label="Chat message"
            />
            <button className="btn" type="submit">
              Send
            </button>
          </form>
        </section>
      )}

      {tab === 'ask' && (
        <section className="card" aria-label="Ask the match AI">
          <h3 style={{ marginTop: 0 }}>Ask the match</h3>
          <div className="chips">
            {['Who is the top scorer?', 'What is the run rate?', 'Who is the top bowler?', 'Any extras?'].map(
              (q) => (
                <button key={q} className="chip" onClick={() => handleAsk(q)}>
                  {q}
                </button>
              )
            )}
          </div>
          <div className="row">
            <input
              className="input"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask strictly from live match data…"
              aria-label="Question"
            />
            <button className="btn btn-ghost" type="button" onClick={handleVoiceAsk} title="Voice input">
              🎤
            </button>
            <button className="btn" type="button" onClick={() => handleAsk()} disabled={asking}>
              {asking ? '…' : 'Ask'}
            </button>
          </div>
          {answer && (
            <div className="ok-banner" style={{ marginTop: 10 }}>
              {answer}
            </div>
          )}
        </section>
      )}

      {wicketToast && (
        <div className="wicket-toast" role="alert" aria-live="assertive">
          {wicketToast}
        </div>
      )}
    </div>
  );
}
