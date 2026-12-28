import { RequestError, getDeparture, readJson } from './input.js';
import { digest, random, seal, unseal } from './line-private.js';
import { assessTrip } from './line-events.js';

const minute = 60_000;
const iso = ms => new Date(ms).toISOString();
const points = stops => stops.map(({ lat, lng }) => ({ lat, lng }));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const invalid = () => new RequestError('行程已變更或規劃結果過期，請重新規劃後再設定提醒。', 422, 'line_plan_invalid');
const expired = { status: 'expired' };
export const configured = env => Boolean(env.DB && env.LINE_CHANNEL_ID && env.LINE_CHANNEL_SECRET && env.LINE_DATA_KEY);
const account = env => env.LINE_BOT_ID || '';
const isToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value);
const clockText = ms => new Date(ms + 8 * 60 * minute).toISOString().slice(11,16);

// The website can subscribe only to a route returned by our planner. No database
// record of stops or route geometry is created until the user opts in.
export async function planTicket(plan, env, scheduled) {
  const routes = await Promise.all(plan.routes.map(async route => {
    if (route.blocked) return null;
    const seen = assessTrip({ ...plan, original: route }, route.path).keys;
    return { hash: await digest(JSON.stringify(route.path)), distance: route.distance, duration: route.duration,
      estimate: route.estimatedDuration ?? route.duration, seen };
  }));
  return seal(env, 'plan-v1', { stops: points(plan.stops), routes, mode: plan.mode, scheduled,
    created: Date.parse(plan.checkedAt), at: Date.parse(plan.departureAt) });
}

async function create(body, env, now) {
  const { leadMinutes: lead, incidents, path, routeIndex, mode } = body;
  if (![0,10,15,30,60].includes(lead) || typeof incidents !== 'boolean' || (!lead && !incidents))
    throw new RequestError('請選擇一種以上的提醒。');
  let plan;
  try { plan = await unseal(env, 'plan-v1', body.planToken); } catch { throw invalid(); }
  const choice = Number.isInteger(routeIndex) && plan.routes[routeIndex];
  if (!choice || now - plan.created > 20 * minute || plan.created > now + minute || mode !== plan.mode ||
      !Array.isArray(body.stops) || body.stops.some(s => !s) || !same(points(body.stops), plan.stops) ||
      !Array.isArray(path) || await digest(JSON.stringify(path)) !== choice.hash) throw invalid();
  const scheduled = Boolean(body.departureAt);
  if (scheduled !== plan.scheduled || (scheduled && Math.abs(Date.parse(body.departureAt) - plan.at) > minute)) throw invalid();
  const at = Date.parse(getDeparture(body.departureAt, new Date(now)));
  if (lead && at - lead * minute < now + 30000) throw new RequestError('提醒時間已過，請調整提前時間。', 422);
  const pre = lead ? at - lead * minute : null;
  const watchFrom = incidents ? at - 60 * minute : null;
  const expires = Math.ceil(at + Math.min(180 * minute, choice.estimate * 1000 + 15 * minute));
  const bindBy = Math.min(now + 10 * minute, incidents ? expires : at);
  const id = random(), manageToken = random();
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = [...crypto.getRandomValues(new Uint8Array(12))].map(n => chars[n % chars.length]).join('');
  const trip = { stops: plan.stops, mode, original: { path, distance: choice.distance, duration: choice.duration },
    seen: choice.seen, pre, watchFrom };
  const next = Math.max(now, Math.min(pre ?? expires, watchFrom ?? expires));
  const row = await env.DB.prepare(
    'INSERT INTO line_reminders (id, manage_hash, bind_hash, bind_until, payload, created_ms, departure_ms, expires_ms, next_ms) '
    + 'SELECT ?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM line_reminders WHERE owner_hash IS NULL AND bind_until > ?) < 100 RETURNING id'
  ).bind(id, await digest(manageToken), await digest(code), bindBy, await seal(env, id, trip), now, at, expires, next, now).first();
  if (!row) throw new RequestError('等待綁定的行程較多，請稍後再試。', 429);
  return { id, manageToken, code, botId: account(env), bindBy: iso(bindBy), expiresAt: iso(expires) };
}

export async function lineEndpoint(action, request, env, now) {
  if (action === 'status' && request.method === 'GET') {
    if (configured(env)) await env.DB.prepare('SELECT id,bind_hash,payload,next_ms,lease_id FROM line_reminders WHERE id=?').bind('').first();
    return { ready: configured(env), botId: account(env) };
  }
  if (request.method !== 'POST' || !['reminders','open','cancel','check'].includes(action))
    throw new RequestError('無此功能。', 404, 'not_found');
  if (!configured(env)) throw new RequestError('LINE 提醒尚未開放。', 503);
  const body = await readJson(request, action === 'reminders' ? 450000 : 2048);
  if (action === 'reminders') return create(body, env, now);
  if (action === 'open') {
    const row = isToken(body.token) && await env.DB.prepare(
      'SELECT id,payload,departure_ms FROM line_reminders WHERE open_hash=? AND owner_hash IS NOT NULL AND expires_ms>?'
    ).bind(await digest(body.token), now).first();
    if (!row) throw new RequestError('行程已取消或連結已過期。', 404);
    const trip = await unseal(env, row.id, row.payload);
    return { stops: trip.stops, mode: trip.mode, departureAt: iso(row.departure_ms) };
  }
  if (!isToken(body.id) || !isToken(body.manageToken)) return expired;
  const hash = await digest(body.manageToken);
  if (action === 'cancel') {
    const removed = await env.DB.prepare('DELETE FROM line_reminders WHERE id=? AND manage_hash=? RETURNING id')
      .bind(body.id, hash).first();
    return removed ? { status: 'cancelled' } : expired;
  }
  const row = await env.DB.prepare('SELECT expires_ms,owner_hash,bind_until,payload FROM line_reminders WHERE id=? AND manage_hash=?')
    .bind(body.id, hash).first();
  if (!row || row.expires_ms <= now || (!row.owner_hash && row.bind_until <= now)) return expired;
  if (!row.owner_hash) return { status: 'pending', expiresAt: iso(row.expires_ms) };
  const trip = await unseal(env, body.id, row.payload);
  const confirmation = trip.confirmation ?? (trip.confirmBy > now ? 'sending' : 'unknown');
  return { status: 'active', confirmation, expiresAt: iso(row.expires_ms) };
}

async function listReminders(env, owner, now) {
  const { results } = await env.DB.prepare(
    'SELECT id,payload,departure_ms,expires_ms FROM line_reminders WHERE owner_hash=? AND expires_ms>? ORDER BY departure_ms LIMIT 4'
  ).bind(owner, now).all();
  if (!results.length) return '智慧出遊｜目前沒有已綁定且有效的提醒。請在網站規劃路線，點「LINE 行程提醒」取得新綁定碼。';
  const lines = ['智慧出遊｜已綁定 ' + results.length + ' 筆提醒（臺灣時間）'];
  const display = ms => new Date(ms + 8 * 60 * minute).toISOString().slice(5,16).replace('T',' ').replace('-','/');
  for (const row of results) {
    const trip = await unseal(env, row.id, row.payload);
    lines.push(display(row.departure_ms) + ' 出發');
    if (trip.pre && row.departure_ms > now) {
      lines.push(trip.pre > now ? '行前通知 ' + display(trip.pre) : '行前通知時間已到。');
    }
    if (trip.watchFrom != null) lines.push('突發事件提醒至 ' + display(row.expires_ms));
    else if (!trip.pre || row.departure_ms <= now) lines.push('本次行前通知時間已過。');
  }
  lines.push('傳「取消提醒」可取消全部提醒。');
  return lines.join('\n');
}

export async function handleLine(event, env, now, client) {
  if (!configured(env)) return;
  if (event.type !== 'unfollow' && (event.type !== 'message' || event.message?.type !== 'text')) return;
  const text = String(event.message?.text || '').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  const user = event.source.userId;
  const owner = await digest('line-user:' + user);
  const reply = value => client.reply(env, event.replyToken, value);
  if (event.type === 'message' && text === '我的提醒') return reply(await listReminders(env, owner, now));
  if (event.type === 'unfollow' || text === '取消提醒') {
    await env.DB.prepare('DELETE FROM line_reminders WHERE owner_hash=?').bind(owner).run();
    if (event.type !== 'unfollow') await reply('已取消這個 LINE 帳號的所有智慧出遊提醒。');
    return;
  }
  if (!/^[綁绑]定/.test(text)) return;
  const code = text.slice(2).replace(/^\s*:?/, '').replace(/\s/g, '').toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{12}$/.test(code)) {
    return reply('綁定碼格式不完整。請從智慧出遊複製「綁定」和後面的 12 碼，一起傳到這裡。');
  }
  const hash = await digest(code);
  const row = await env.DB.prepare(
    'SELECT * FROM line_reminders WHERE bind_hash=? AND owner_hash IS NULL AND bind_until>? AND expires_ms>?'
  ).bind(hash, now, now).first();
  if (!row) {
    if (!event.deliveryContext?.isRedelivery) await reply('綁定碼無效、已使用或已過期。傳「我的提醒」查詢，若沒有有效的提醒，請回網站重新建立。');
    return;
  }
  const trip = await unseal(env, row.id, row.payload);
  trip.user = user;
  trip.open = random();
  // Keep the scheduler from rewriting the encrypted payload while we record
  // the reply outcome. A terminated request releases this short lease by time.
  trip.confirmBy = now + 20000;
  // A racing second message cannot take over a previously bound trip.
  const bound = await env.DB.prepare(
    'UPDATE line_reminders SET bind_hash=NULL,owner_hash=?,open_hash=?,payload=?,lease_until=? WHERE id=? AND bind_hash=? '
    + 'AND owner_hash IS NULL AND (SELECT COUNT(*) FROM line_reminders WHERE owner_hash=? AND expires_ms>?) < 4 RETURNING id'
  ).bind(owner, await digest(trip.open), await seal(env, row.id, trip), trip.confirmBy, row.id, hash, owner, now).first();
  if (!bound) return reply('未能綁定。請確認綁定碼是否已使用，每人同時最多可有 4 筆提醒。');
  const notes = ['智慧出遊已綁定本次行程。'];
  if (trip.pre) notes.push(trip.pre > now ? '預計 ' + clockText(trip.pre) + ' 行前通知。' :
    row.departure_ms > now ? '即將補發行前通知。' : '已超過出發時間，略過行前通知。');
  if (trip.watchFrom) notes.push('突發事件將比對原路線至 ' + clockText(row.expires_ms) + '。');
  notes.push('時間均為臺灣時間。傳「我的提醒」可查詢，傳「取消提醒」可取消全部提醒。');
  trip.confirmation = await reply(notes.join('\n'));
  const until = trip.confirmBy;
  delete trip.confirmBy;
  await env.DB.prepare(
    'UPDATE line_reminders SET payload=?,lease_until=0 WHERE id=? AND owner_hash=? AND lease_until=? AND lease_id IS NULL'
  ).bind(await seal(env, row.id, trip), row.id, owner, until).run();
}
