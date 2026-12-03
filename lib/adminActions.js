import { logEvent } from './events.js';
import { spPush } from './spApi.js';
import { creditFor, applyCredit } from './handlers.js';

const STATUSES = ['new', 'registered', 'deposited'];
const bad = (error) => ({ status: 400, body: { error } });

/* Ручные действия из админки. Все пишутся в events с source='manual'. */
export async function adminAction(ctx, b = {}) {
  const id = Number(b.telegram_id);
  if (!Number.isSafeInteger(id) || id <= 0) return bad('telegram_id');
  const [rows] = await ctx.db.execute('SELECT * FROM users WHERE telegram_id = ?', [id]);
  const user = rows[0];
  if (!user) return { status: 404, body: { error: 'no_user' } };

  const log = (type, details) => logEvent(ctx, { telegram_id: id, type, source: 'manual', details });
  const fresh = async () => {
    const [r] = await ctx.db.execute('SELECT status, trader_id, energy, unlimited_until FROM users WHERE telegram_id = ?', [id]);
    return { status: 200, body: { ok: true, user: r[0] } };
  };
  const extendUnlimited = async (days) => {
    const base = Math.max(Date.now(), Number(user.unlimited_until || 0));
    const until = base + days * 86400000;
    await ctx.db.execute('UPDATE users SET unlimited_until = ? WHERE telegram_id = ?', [until, id]);
    return until;
  };

  switch (b.action) {
    case 'set_status': {
      if (!STATUSES.includes(b.status)) return bad('status');
      if (b.status === user.status) return fresh();
      await ctx.db.execute('UPDATE users SET status = ? WHERE telegram_id = ?', [b.status, id]);
      await log('admin_set_status', { from: user.status, to: b.status });
      if (b.push && b.status === 'registered') spPush(ctx, id, ctx.config.spFlowTz6, 'tz6');
      if (b.push && b.status === 'deposited') spPush(ctx, id, ctx.config.spFlowTz11, 'tz11');
      return fresh();
    }
    case 'set_trader': {
      const t = String(b.trader_id ?? '').trim().slice(0, 40);
      await ctx.db.execute('UPDATE users SET trader_id = ? WHERE telegram_id = ?', [t || null, id]);
      await log('admin_set_trader', { trader_id: t || null, was: user.trader_id });
      return fresh();
    }
    case 'credit_usd': {                        // как настоящий постбек на сумму в USD (пропорционально)
      const credit = creditFor(ctx.config, b.usd);
      if (!credit) return bad('usd');
      const done = await applyCredit(ctx, user, credit);
      await log(done.unlimitedDays ? 'energy_unlimited' : 'energy_credit', { sum: credit.sum, energy: done.energy, days: done.unlimitedDays, until: done.until, manual: true });
      if (b.push && user.status !== 'deposited') {
        await ctx.db.execute("UPDATE users SET status = 'deposited' WHERE telegram_id = ?", [id]);
        spPush(ctx, id, ctx.config.spFlowTz11, 'tz11');
      }
      return fresh();
    }
    case 'add_energy': {                        // любое целое число, минус = списать
      const n = Number(b.amount);
      if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 10000) return bad('amount');
      await ctx.db.execute('UPDATE users SET energy = GREATEST(energy + ?, 0) WHERE telegram_id = ?', [n, id]);
      await log('energy_credit', { energy: n, manual: true });
      return fresh();
    }
    case 'add_unlimited': {
      const d = Number(b.days);
      if (!Number.isInteger(d) || d < 1 || d > 365) return bad('days');
      const until = await extendUnlimited(d);
      await log('energy_unlimited', { days: d, until, manual: true });
      return fresh();
    }
    case 'clear_unlimited': {
      await ctx.db.execute('UPDATE users SET unlimited_until = NULL WHERE telegram_id = ?', [id]);
      await log('energy_unlimited', { cleared: true, manual: true });
      return fresh();
    }
    default:
      return bad('unknown_action');
  }
}
