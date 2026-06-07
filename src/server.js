import express from 'express';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import QRCode from 'qrcode';

import { Game, PHASE, EVENT_TYPE } from './game.js';
import { persistResults, persistence } from './persist.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const PORT = Number(process.env.PORT) || 8080;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'dev';
const TICK_MS = Number(process.env.TICK_MS) || 200;
const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.GOOGLE_CLOUD_PROJECT;
const DEV_MODE = ADMIN_TOKEN === 'dev';

// Fail fast rather than silently shipping a public, default-token admin panel.
if (IS_PROD && DEV_MODE) {
  console.error('FATAL: ADMIN_TOKEN must be set to a non-default value in production (it is unset or "dev").');
  process.exit(1);
}

const game = new Game();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8kb' }));

// ---------------------------------------------------------------------------
// Static clients
// ---------------------------------------------------------------------------
app.use(
  express.static(PUBLIC_DIR, {
    setHeaders: (res, filePath) => {
      // HTML must never be cached so a redeploy is picked up instantly.
      if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-store');
    },
  }),
);
app.get('/screen', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'screen.html')));
app.get('/host', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'host.html')));

// ---------------------------------------------------------------------------
// Player API (phones)
// ---------------------------------------------------------------------------

// Register a new player.
app.post('/join', (_req, res) => {
  const id = randomUUID();
  const ident = game.join(id);
  broadcast();
  res.json(ident);
});

// Rename a player (custom nickname).
app.post('/rename', (req, res) => {
  const { id, name } = req.body || {};
  if (!id || !name || !game.has(id)) {
    return res.status(400).json({ error: 'invalid id or name' });
  }
  // Sanitize to prevent XSS
  const cleanName = String(name)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim()
    .slice(0, 20);

  if (cleanName.length === 0) {
    return res.status(400).json({ error: 'name cannot be empty' });
  }

  const ident = game.rename(id, cleanName);
  broadcast();
  res.json(ident);
});

// Lightweight state poll.
app.get('/state', (req, res) => {
  const now = Date.now();
  const id = req.query.id;
  game.tick(now);
  if (id && game.has(id)) return res.json(game.playerView(id, now));
  res.json(game.playerView(null, now));
});

// Submit actions from players' phones
app.post('/action/foul', (req, res) => {
  const { id } = req.body || {};
  if (!id || !game.has(id)) {
    return res.status(400).json({ error: 'invalid player id' });
  }
  const state = game.resolveFoul(id, Date.now());
  broadcast();
  res.json(state);
});

// ---------------------------------------------------------------------------
// Duel resolution API
// ---------------------------------------------------------------------------
app.post('/duel/resolve', (req, res) => {
  const { winnerId, loserId } = req.body || {};
  if (!winnerId || !loserId) {
    return res.status(400).json({ error: 'winnerId and loserId required' });
  }
  const state = game.resolveDuel(winnerId, loserId, Date.now());
  if (!state) return res.status(400).json({ error: 'failed to resolve duel' });
  broadcast();
  res.json(state);
});

app.post('/duel/foul', (req, res) => {
  const { fouledId } = req.body || {};
  if (!fouledId) {
    return res.status(400).json({ error: 'fouledId required' });
  }
  const state = game.resolveFoul(fouledId, Date.now());
  if (!state) return res.status(400).json({ error: 'failed to resolve foul' });
  broadcast();
  res.json(state);
});

app.post('/duel/inside-grab', (req, res) => {
  const { winnerId } = req.body || {};
  if (!winnerId) {
    return res.status(400).json({ error: 'winnerId required' });
  }
  const state = game.resolveInsideArrows(winnerId, Date.now());
  if (!state) return res.status(400).json({ error: 'failed to resolve grab' });
  broadcast();
  res.json(state);
});

// ---------------------------------------------------------------------------
// Big-screen API (read-only SSE)
// ---------------------------------------------------------------------------
const sseClients = new Set();

app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  res.write(`data: ${JSON.stringify(game.publicState(Date.now()))}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

function broadcast() {
  if (sseClients.size === 0) return;
  const payload = `data: ${JSON.stringify(game.publicState(Date.now()))}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

// Authoritative loop: advance ticks and broadcast.
const tickTimer = setInterval(() => {
  game.tick(Date.now());
  broadcast();
}, TICK_MS);

// ---------------------------------------------------------------------------
// Host / admin API
// ---------------------------------------------------------------------------
function checkAdmin(req, res) {
  const token = req.get('x-admin-token') || req.body?.token;
  if (token !== ADMIN_TOKEN) {
    res.status(401).json({ error: 'bad admin token' });
    return false;
  }
  return true;
}

app.post('/admin/setup', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const initialCards = Number(req.body?.initialCards);
  const metronomeIntervalMs = Number(req.body?.metronomeIntervalMs);
  const state = game.setup({ initialCards, metronomeIntervalMs, now: Date.now() });
  broadcast();
  res.json(state);
});

app.post('/admin/next-turn', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const state = game.flipCard(Date.now());
  broadcast();
  res.json(state || game.publicState(Date.now()));
});

app.post('/admin/metronome', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { running, intervalMs } = req.body || {};
  const state = game.setMetronome({ running, intervalMs, now: Date.now() });
  broadcast();
  res.json(state);
});

app.post('/admin/set-event', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { event } = req.body || {};
  const state = game.setEvent(event, Date.now());
  broadcast();
  res.json(state);
});

app.post('/admin/adjust', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const { playerId, deltaCards, deltaDiscard } = req.body || {};
  if (!playerId) return res.status(400).json({ error: 'playerId required' });
  const state = game.adjustCards(playerId, deltaCards, deltaDiscard, Date.now());
  broadcast();
  res.json(state);
});

app.post('/admin/reset', (req, res) => {
  if (!checkAdmin(req, res)) return;
  const state = game.reset({ now: Date.now() });
  broadcast();
  res.json(state);
});

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

const qrCache = new Map();
app.get('/qr.svg', async (req, res) => {
  const data = String(req.query.data || '');
  if (!data || data.length > 512) return res.status(400).send('bad data');
  try {
    let svg = qrCache.get(data);
    if (!svg) {
      if (qrCache.size > 64) qrCache.clear();
      svg = await QRCode.toString(data, {
        type: 'svg',
        margin: 1,
        errorCorrectionLevel: 'M',
        color: { dark: '#0b0b14', light: '#ffffff' },
      });
      qrCache.set(data, svg);
    }
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(svg);
  } catch {
    res.status(500).send('qr error');
  }
});

app.get(['/livez', '/healthz'], (_req, res) => res.json({ ok: true, phase: game.phase, players: game.players.size }));

app.get('/config', (_req, res) =>
  res.json({
    phase: game.phase,
    persist: persistence.isEnabled(),
    initialCards: game.initialCards,
    metronomeIntervalMs: game.metronomeIntervalMs,
    devMode: DEV_MODE,
    adminToken: ADMIN_TOKEN,
  }),
);

// ---------------------------------------------------------------------------
const server = app.listen(PORT, () => {
  console.log(`🔥 Jungle Speed Companion on :${PORT} | phone:/ screen:/screen host:/host`);
  console.log(` admin token: ${ADMIN_TOKEN === 'dev' ? 'dev (set ADMIN_TOKEN in prod!)' : '(set)'}`);
});

server.keepAliveTimeout = 0;
server.headersTimeout = 60000;
server.requestTimeout = 0;

function shutdown(signal) {
  console.log(`\n${signal} received, shutting down…`);
  clearInterval(tickTimer);
  for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export { app, game, PHASE };
