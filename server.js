import express from 'express';
import crypto from 'node:crypto';
import { loadConfig } from './lib/config.js';
import { openDb } from './lib/db.js';
import { makeAuth } from './lib/auth.js';
import * as h from './lib/handlers.js';
import { renderAdmin } from './lib/admin.js';
import { spStatus } from './lib/sp.js';
import { spFindContact, contactIdOf, spPush } from './lib/spApi.js';
import { adminAction } from './lib/adminActions.js';

const config = loadConfig();

// Инициализация пула подключений к MySQL и автоматическое создание таблиц через openDb
const pool = openDb(config);

const ctx = { db: pool, config, sinks: [] };
// Later: ctx.sinks.push(googleSheetsSink, telegramNotifySink);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));

// --- Middleware для логирования всех входящих запросов ---
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    // path only: query strings can contain secrets (secret=..., key=...)
    console.log(`[HTTP] ${req.method} ${req.path} -> ${res.statusCode} (${duration}ms)`);
  });
  next();
});

const send = (res, r) => res.status(r.status).send(r.body);
const sendJson = (res, r) => res.status(r.status).json(r.body);

// --- Partner postback (server-to-server, protected by shared secret) ---
app.get('/postback', async (req, res) => {
  try {
    const { secret: _s, ...safeQuery } = req.query;   // never log the shared secret
    console.log('Incoming postback query:', safeQuery);
    const result = await h.postback(ctx, req.query, req.ip);
    send(res, result);
  } catch (err) {
    console.error('Postback error:', err);
    res.status(500).send(err.message);
  }
});

// --- Mini App API (every route requires valid Telegram initData) ---
const api = express.Router();
api.use(makeAuth(config));
api.get('/me', async (req, res) => sendJson(res, await h.me(ctx, req.tgUser, { open: req.query.open === '1' })));
api.post('/signal', async (req, res) => sendJson(res, await h.signal(ctx, req.tgUser, req.body)));
api.post('/track', async (req, res) => sendJson(res, await h.track(ctx, req.tgUser, req.body)));
api.post('/register/start', async (req, res) => sendJson(res, await h.registerStart(ctx, req.tgUser)));
api.post('/deposit/start', async (req, res) => sendJson(res, await h.depositStart(ctx, req.tgUser)));
api.get('/assets', (_req, res) => sendJson(res, h.assets(ctx)));
app.use('/api', api);

app.get('/sp/status', async (req, res) => {
  try {
    const r = await spStatus(ctx, req.query);
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error('sp/status error:', err);
    res.status(500).json({ error: 'server' });
  }
});
app.get('/sp/ping', async (req, res) => {
  try {
    if (!ctx.config.spKey || req.query.key !== ctx.config.spKey) return res.status(403).json({ error: 'forbidden' });
    const c = await spFindContact(ctx, Number(req.query.tg));
    res.json({ found: c ? 1 : 0, contact_id: contactIdOf(c) });
  } catch (err) {
    console.error('sp/ping error:', err);
    res.status(500).json({ error: String(err.message || err).slice(0, 200) });
  }
});
app.get('/sp/push', async (req, res) => {
  if (!ctx.config.spKey || req.query.key !== ctx.config.spKey) return res.status(403).json({ error: 'forbidden' });
  const flows = { tz6: config.spFlowTz6, tz11: config.spFlowTz11, signals: config.spFlowSignals, open: config.spFlowOpen, regstart: config.spFlowRegStart };
  const name = String(req.query.flow || '');
  const tg = Number(req.query.tg);
  if (!flows[name] || !Number.isSafeInteger(tg) || tg <= 0) return res.status(400).json({ error: 'bad flow or tg' });
  await spPush(ctx, tg, flows[name], name);
  res.json({ ok: 1, flow: name });
});

// --- Admin view (protected by ADMIN_KEY) ---
app.get('/admin', async (req, res) => {
  const given = Buffer.from(String(req.query.key ?? ''));
  const want = Buffer.from(config.adminKey);
  if (!want.length || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.sendStatus(403);
  
  // Передаем req.query в renderAdmin, чтобы работали вкладки и параметры
  const adminHtml = await renderAdmin(ctx.db, req.query);
  res.type('html').send(adminHtml);
});

// --- Admin actions (ручное управление пользователями; тот же ADMIN_KEY, ключ в заголовке x-admin-key) ---
app.post('/admin/api/action', async (req, res) => {
  const given = Buffer.from(String(req.get('x-admin-key') ?? ''));
  const want = Buffer.from(config.adminKey);
  if (!want.length || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.sendStatus(403);
  try {
    sendJson(res, await adminAction(ctx, req.body));
  } catch (err) {
    console.error('admin action error:', err);
    res.status(500).json({ error: 'server' });
  }
});

// --- Demo helper (only when ENABLE_DEMO_TOOLS=1): put a user back to "new" to replay the funnel on stage ---
if (config.enableDemoTools) {
  app.get('/admin/demo-reset', async (req, res) => {
    const given = Buffer.from(String(req.query.key ?? ''));
    const want = Buffer.from(config.adminKey);
    if (!want.length || given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.sendStatus(403);
    send(res, await h.demoReset(ctx, req.query.telegram_id));
  });
}

// --- Partner simulator (only when ENABLE_SIM=1) ---
if (config.enableSim) {
  app.get('/sim/fire', async (req, res) => {
    const { event, click_id, trader_id, sum, country } = req.query;
    const r = await h.postback(ctx, { event, click_id, trader_id, sum, country, dt: new Date().toISOString(), src: 'sim', secret: config.postbackSecret }, req.ip);
    send(res, r);
  });
}

app.use(express.static('public'));
app.get('/healthz', (_req, res) => res.send('ok'));

// Обязательно берем порт из окружения Railway (process.env.PORT)
const PORT = Number(process.env.PORT) || config.port || 8080;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on 0.0.0.0:${PORT}  devBypass=${config.devBypass}  sim=${config.enableSim}`);
  if (!config.botToken && !config.devBypass) console.warn('WARNING: BOT_TOKEN is empty - all /api calls will return 401');
  if (!config.postbackSecret) console.warn('WARNING: POSTBACK_SECRET is empty - /postback rejects everything');
});
process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT EXCEPTION:', err);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('UNHANDLED REJECTION:', reason);
});
