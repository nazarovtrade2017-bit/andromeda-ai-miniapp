import crypto from 'node:crypto';
import { logEvent } from './events.js';
import { checkTradable, snapshot } from './schedule.js';
import { spPush } from './spApi.js';

/*
 * Pure request handlers: (ctx, input) -> { status, body }.
 * ctx = { db (pool), config, sinks }. Express only does the wiring (server.js),
 * so all business rules are testable without a running server.
 */

const RANK = { new: 0, registered: 1, deposited: 2 };
const TRACK_ACTIONS = new Set([
  'signal_decision', 'tab_view', 'language_change', 'faq_open', 'register_modal_step',
  'paywall_view', 'schedule_open',
]);

/*
 * Access tiers (the monetisation ladder):
 *   new         3 free signals, ONCE (lifetime) -> paywall: register
 *   registered  REG_FREE_LIMIT signals / day (set to 1) -> then ENERGY (bought by deposit) -> paywall
 *   energy      1 signal = 1 energy; 1 energy = $0.20; every full $100 deposited = 30 days unlimited (users.unlimited_until)
 * Status 'deposited' no longer grants anything by itself. Each tier counts its own attempts, so registering gives a fresh batch instead of eating into the old one.
 */
const tierOf = (user) => (user.status === 'new' ? 'new' : 'registered');
// Безлимита по статусу больше нет: только energy и unlimited_until (см. publicState).

/** Сколько начислить за пополнение на `sum` USD: пропорционально, 1 энергия = $0.20 (config.energyPerUsd). */
export function creditFor(config, sumRaw) {
  const sum = Number(String(sumRaw ?? '').replace(',', '.'));
  if (!Number.isFinite(sum) || sum < config.energyMinUsd) return null;
  const periods = Math.floor((sum + 1e-9) / config.unlimitedUsd);          // каждые полные $100 = период безлимита
  const rest = sum - periods * config.unlimitedUsd;
  const energy = Math.floor(rest * config.energyPerUsd + 1e-9);              // остаток — энергией
  return { sum, energy, unlimitedDays: periods * config.unlimitedDays };
}

/** Начисление на пользователя. Возвращает то, что начислено (для журнала). */
export async function applyCredit(ctx, user, credit) {
  if (credit.energy > 0) await ctx.db.execute('UPDATE users SET energy = energy + ? WHERE telegram_id = ?', [credit.energy, user.telegram_id]);
  let until = null;
  if (credit.unlimitedDays > 0) {
    const base = Math.max(Date.now(), Number(user.unlimited_until || 0));
    until = base + credit.unlimitedDays * 86400000;
    await ctx.db.execute('UPDATE users SET unlimited_until = ? WHERE telegram_id = ?', [until, user.telegram_id]);
  }
  return { energy: credit.energy, unlimitedDays: credit.unlimitedDays, until };
}
const limitOf = (config, tier) => (tier === 'registered' ? config.regFreeLimit : config.freeLimit);
const nowOf = (ctx) => (ctx.clock ? ctx.clock() : new Date());

export function dayKey(config, date = new Date()) {
  return date.toLocaleDateString('sv-SE', { timeZone: config.dayTz }); // YYYY-MM-DD in the configured timezone
}

// signal_uses is keyed by (telegram_id, day): the "registered" tier uses "<day>:reg", so no schema change is needed.
const usageKey = (ctx, tier) => dayKey(ctx.config, nowOf(ctx)) + (tier === 'registered' ? ':reg' : '');

async function upsertUser(ctx, tg) {
  const now = Date.now();
  const label = ctx.config.testUsers[String(tg.id)] ?? null;
  
  // MySQL синтаксис для UPSERT (INSERT ... ON DUPLICATE KEY UPDATE)
  await ctx.db.execute(
    `INSERT INTO users(telegram_id, username, first_name, label, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       username = VALUES(username),
       first_name = VALUES(first_name),
       label = COALESCE(VALUES(label), label),
       last_seen_at = VALUES(last_seen_at)`,
    [tg.id, tg.username ?? null, tg.first_name ?? null, label, now, now]
  );

  const [rows] = await ctx.db.execute('SELECT * FROM users WHERE telegram_id = ?', [tg.id]);
  return rows[0];
}

async function usedToday(ctx, telegramId, tier) {
  if (tier === 'new') {
    // New users get their free signals ONCE (lifetime), not per day: sum every day's usage of the "new" tier.
    const [rows] = await ctx.db.execute(
      "SELECT COALESCE(SUM(n), 0) AS n FROM signal_uses WHERE telegram_id = ? AND day NOT LIKE '%:reg'",
      [telegramId]
    );
    return Number(rows[0]?.n ?? 0);
  }
  const [rows] = await ctx.db.execute(
    'SELECT n FROM signal_uses WHERE telegram_id = ? AND day = ?',
    [telegramId, usageKey(ctx, tier)]
  );
  return rows[0]?.n ?? 0;
}

async function publicState(ctx, user) {
  const tier = tierOf(user);
  const unlimitedUntil = Number(user.unlimited_until || 0);
  const unlimited = unlimitedUntil > nowOf(ctx).getTime();
  const limit = limitOf(ctx.config, tier);
  const used = await usedToday(ctx, user.telegram_id, tier);
  const c = ctx.config;
  return {
    status: user.status,
    tier,
    registered: RANK[user.status] >= RANK.registered,
    unlimited,
    unlimitedUntil: unlimited ? unlimitedUntil : null,
    energy: Number(user.energy || 0),
    energyPerUsd: c.energyPerUsd,
    energyMinUsd: c.energyMinUsd,
    freeLimit: limit,
    freeLeft: Math.max(0, limit - used),
    traderId: user.trader_id,
    offer: {
      minDeposit: c.minDeposit, recDeposit: c.recDeposit, promoCode: c.promoCode, promoBonusPct: c.promoBonusPct,
      regFreeLimit: c.regFreeLimit, freeLimit: c.freeLimit,
    },
  };
}

/** GET /api/me    (?open=1 on the first call of a session -> logs app_open) */
export async function me(ctx, tg, { open = false } = {}) {
  const user = await upsertUser(ctx, tg);
    if (open) {
    const [[prev]] = await ctx.db.execute("SELECT COUNT(*) AS n FROM events WHERE telegram_id = ? AND type = 'app_open'", [tg.id]);
    await logEvent(ctx, { telegram_id: tg.id, type: 'app_open' });
    if (!prev.n) spPush(ctx, tg.id, ctx.config.spFlowOpen, 'open');
  }
  return { status: 200, body: await publicState(ctx, user) };
}

/** GET /api/assets - every asset with its open/closed state right now (schedule: see lib/schedule.js). */
export function assets(ctx) {
  return { status: 200, body: snapshot(nowOf(ctx)) };
}

/**
 * POST /api/signal - the server decides whether this attempt is allowed.
 * Order matters: (1) is the asset tradable right now, (2) is there a free attempt left, (3) spend it.
 * A closed market never costs the user an attempt.
 */
export async function signal(ctx, tg, body = {}) {
  const user = await upsertUser(ctx, tg);
  const state = await publicState(ctx, user);
  const details = { asset: String(body.asset ?? '').slice(0, 40), timeframe: String(body.timeframe ?? '').slice(0, 10) };

  const trade = checkTradable(body.asset, body.timeframe, nowOf(ctx));
  if (!trade.ok) {
    if (trade.reason === 'unknown_asset') return { status: 400, body: { error: 'unknown_asset', ...state } };
    await logEvent(ctx, { telegram_id: tg.id, type: 'signal_blocked_market', details: { ...details, reason: trade.reason } });
    const { ok, reason, ...extra } = trade;
    return { status: 409, body: { error: reason, ...extra, ...state } };
  }

  // Порядок списания: безлимит -> бесплатный сигнал -> энергия -> отказ (403, клиент показывает пейвол)
  let source = null;
  if (state.unlimited) {
    source = 'unlimited';
  } else if (state.freeLeft > 0) {
    await ctx.db.execute(
      `INSERT INTO signal_uses(telegram_id, day, n) VALUES (?, ?, 1)
       ON DUPLICATE KEY UPDATE n = n + 1`,
      [tg.id, usageKey(ctx, state.tier)]
    );
    source = 'free';
  } else if (state.energy > 0) {
    // атомарно: два быстрых нажатия не спишут одну единицу дважды и не уйдут в минус
    const [r] = await ctx.db.execute('UPDATE users SET energy = energy - 1 WHERE telegram_id = ? AND energy > 0', [tg.id]);
    if (r.affectedRows === 1) source = 'energy';
  }
  if (!source) {
    await logEvent(ctx, { telegram_id: tg.id, type: 'signal_blocked', details: { ...details, tier: state.tier } });
    return { status: 403, body: { error: 'limit', ...state } };
  }
  await logEvent(ctx, { telegram_id: tg.id, type: 'signal_request', details: { ...details, tier: state.tier, source } });
  if (state.tier === 'new' && source === 'free' && state.freeLeft === 1) {
    spPush(ctx, tg.id, ctx.config.spFlowSignals, 'signals');
  }
  const [freshRows] = await ctx.db.execute('SELECT * FROM users WHERE telegram_id = ?', [tg.id]);
  return { status: 200, body: { ok: true, ...(await publicState(ctx, freshRows[0] || user)) } };
}

/** POST /api/track  - whitelisted UI actions only. */
export async function track(ctx, tg, body = {}) {
  await upsertUser(ctx, tg);
  if (!TRACK_ACTIONS.has(body.action)) return { status: 400, body: { error: 'unknown_action' } };
  await logEvent(ctx, { telegram_id: tg.id, type: body.action, details: body.details ?? null });
  return { status: 200, body: { ok: true } };
}

async function issueClick(ctx, tg) {
  const clickId = crypto.randomBytes(8).toString('hex');
  await ctx.db.execute('INSERT INTO clicks(click_id, telegram_id, created_at) VALUES (?, ?, ?)', [clickId, tg.id, Date.now()]);
  return clickId;
}

const simLink = (ctx, clickId) => `${ctx.config.publicUrl}/partner-sim.html?click_id=${clickId}`;

/** POST /api/register/start - issues a click_id bound to this Telegram user and returns the partner link. */
export async function registerStart(ctx, tg) {
  const user = await upsertUser(ctx, tg);
  const clickId = await issueClick(ctx, tg);

  const template = ctx.config.partnerLinkTemplate || `${ctx.config.publicUrl}/partner-sim.html?click_id={click_id}`;
  const url = template.replaceAll('{click_id}', clickId);
  await logEvent(ctx, { telegram_id: tg.id, type: 'register_start', details: { click_id: clickId } });
  if (user.status === 'new') spPush(ctx, tg.id, ctx.config.spFlowRegStart, 'regstart');
  return { status: 200, body: { url, clickId, status: user.status } };
}

/**
 * POST /api/deposit/start - "Top up" button. Reuses the user's latest click_id (so the deposit postback is
 * attributed to the same person) and records the intent, which is the step between "registered" and "deposited".
 */
export async function depositStart(ctx, tg) {
  const user = await upsertUser(ctx, tg);
  if (RANK[user.status] < RANK.registered) return { status: 409, body: { error: 'not_registered', status: user.status } };

  const [rows] = await ctx.db.execute(
    'SELECT click_id FROM clicks WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 1',
    [tg.id]
  );
  const clickId = rows[0]?.click_id ?? (await issueClick(ctx, tg));
  const template = ctx.config.depositLinkTemplate || ctx.config.partnerLinkTemplate;
  const url = template ? template.replaceAll('{click_id}', clickId) : simLink(ctx, clickId);
  await logEvent(ctx, { telegram_id: tg.id, type: 'deposit_click', details: { click_id: clickId } });
  return { status: 200, body: { url, clickId, status: user.status } };
}

/** GET /admin/demo-reset (ENABLE_DEMO_TOOLS=1) - back to a fresh "new" user, so the funnel can be shown again. */
export async function demoReset(ctx, telegramId) {
  const id = Number(telegramId);
  if (!Number.isInteger(id)) return { status: 400, body: 'telegram_id required' };
  const [r] = await ctx.db.execute("UPDATE users SET status = 'new', trader_id = NULL, energy = 0, unlimited_until = NULL WHERE telegram_id = ?", [id]);
  await ctx.db.execute('DELETE FROM signal_uses WHERE telegram_id = ?', [id]);
  await ctx.db.execute('DELETE FROM clicks WHERE telegram_id = ?', [id]);
  await logEvent(ctx, { telegram_id: id, type: 'demo_reset' });
  return { status: 200, body: r.affectedRows ? 'reset ok' : 'no such user' };
}

function safeEq(a, b) {
  const A = Buffer.from(String(a ?? ''));
  const B = Buffer.from(String(b ?? ''));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
}

/**
 * GET /postback - called server-to-server by the partner (or by our simulator).
 * Expected query: secret, event, click_id, trader_id, sum, dt, country, src
 * Rules: fail closed without secret; log raw payload; idempotent; never downgrade status.
 */
export async function postback(ctx, query, ip = null) {
  if (!safeEq(query.secret, ctx.config.postbackSecret)) {
    if (!ctx.quiet) console.warn('[postback] rejected: bad secret from', ip);
    return { status: 403, body: 'forbidden' };
  }

  const { secret, ...clean } = query;
  const [rawResult] = await ctx.db.execute(
    'INSERT INTO postbacks_raw(ts, ip, query) VALUES (?, ?, ?)',
    [Date.now(), ip, JSON.stringify(clean).slice(0, 2000)]
  );
  const rawId = rawResult.insertId;

  const setNote = async (note) => {
    await ctx.db.execute('UPDATE postbacks_raw SET note = ? WHERE id = ?', [note, rawId]);
  };

  const event = String(clean.event ?? '').toLowerCase().replace(/[^a-z_]/g, '').slice(0, 30);
  const source = ['real', 'sim'].includes(clean.src) ? clean.src : 'unknown';
  if (!event) {
    await setNote('no_event');
    return { status: 200, body: 'ignored' };
  }

  const dedupKey = [event, clean.trader_id, clean.dt, clean.sum, clean.click_id].join('|');
  
  // В MySQL используем INSERT IGNORE для идемпотентности
  const [dedupResult] = await ctx.db.execute(
    'INSERT IGNORE INTO postback_dedup(dedup_key, ts) VALUES (?, ?)',
    [dedupKey, Date.now()]
  );
  
  if (dedupResult.affectedRows === 0) {
    await setNote('duplicate');
    return { status: 200, body: 'duplicate' };
  }

  let click = null;
  if (clean.click_id) {
    const [clicksRows] = await ctx.db.execute('SELECT telegram_id FROM clicks WHERE click_id = ?', [String(clean.click_id)]);
    click = clicksRows[0];
  }

  // Fallback: the partner may omit/garble click_id on later events (deposits), but trader_id is stable.
  if (!click && clean.trader_id) {
    const [byTrader] = await ctx.db.execute('SELECT telegram_id FROM users WHERE trader_id = ?', [String(clean.trader_id).slice(0, 40)]);
    click = byTrader[0];
  }

  if (!click) {
    await setNote('unmatched');
    await logEvent(ctx, { type: `postback_${event}_unmatched`, source, details: { trader_id: clean.trader_id ?? null } });
    return { status: 200, body: 'unmatched' };
  }

  const tgId = click.telegram_id;
  const [userRows] = await ctx.db.execute('SELECT * FROM users WHERE telegram_id = ?', [tgId]);
  const user = userRows[0];
  
  const target = event === 'reg' ? 'registered' : event === 'ftd' ? 'deposited' : null;
  const traderId = clean.trader_id ? String(clean.trader_id).slice(0, 40) : null;

  if (target && RANK[target] > RANK[user.status]) {
    await ctx.db.execute('UPDATE users SET status = ?, trader_id = COALESCE(?, trader_id) WHERE telegram_id = ?', [target, traderId, tgId]);
  } else if (traderId && !user.trader_id) {
    await ctx.db.execute('UPDATE users SET trader_id = ? WHERE telegram_id = ?', [traderId, tgId]);
  }

  const typeMap = { reg: 'postback_registration', ftd: 'postback_ftd', dep: 'postback_deposit' };
  await logEvent(ctx, {
    telegram_id: tgId,
    type: typeMap[event] ?? `postback_${event}`,
    source,
    details: { trader_id: traderId, sum: clean.sum ?? null, country: clean.country ?? null },
  });
  
  if (ctx.config.energyEvents.includes(event)) {
    const credit = creditFor(ctx.config, clean.sum);
    if (!credit) {
      // сумма меньше минимума или не число — ничего не начисляем, но оставляем след в журнале
      await logEvent(ctx, { telegram_id: tgId, type: 'energy_unmatched', source, details: { sum: clean.sum ?? null, event } });
    } else {
      const done = await applyCredit(ctx, user, credit);
      await logEvent(ctx, { telegram_id: tgId, type: done.unlimitedDays ? 'energy_unlimited' : 'energy_credit', source,
        details: { sum: credit.sum, energy: done.energy, days: done.unlimitedDays, until: done.until, event } });
    }
  }
    if (event === 'ftd' && target && RANK[target] > RANK[user.status]) {
    spPush(ctx, tgId, ctx.config.spFlowTz11, 'tz11');
  }
    if (event === 'reg' && target && RANK[target] > RANK[user.status]) {
    spPush(ctx, tgId, ctx.config.spFlowTz6, 'tz6');
  }
  await setNote('ok');
  return { status: 200, body: 'ok' };
}
