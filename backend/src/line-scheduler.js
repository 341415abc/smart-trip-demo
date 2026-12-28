import { configured } from './line-subscriptions.js';
import { seal, unseal } from './line-private.js';
import { assessTrip } from './line-events.js';

const minute = 60_000;
const site = 'https://341415abc.github.io/smart-trip-demo/';
const display = ms => new Date(ms + 8 * 60 * minute).toISOString().slice(5,16).replace('T', ' ').replace('-', '/');
function nextCheck(trip, row, now) {
  const pre = trip.pre && now < row.departure_ms ? trip.pre : row.expires_ms;
  const incidents = trip.watchFrom == null ? row.expires_ms : Math.max(trip.watchFrom, now + 3 * minute);
  return Math.min(pre, incidents, row.expires_ms);
}

async function processOne(row, env, client, now, clock, review) {
  const db = env.DB;
  const trip = await unseal(env, row.id, row.payload);
  const save = async next => db.prepare(
    'UPDATE line_reminders SET payload=?,next_ms=?,lease_until=0,lease_id=NULL WHERE id=? AND lease_id=?'
  ).bind(await seal(env, row.id, trip), next, row.id, row.lease_id).run();

  // Persist the retry key and exact message before sending. A crash after LINE
  // accepted it can then be retried without a second delivery.
  if (trip.outbox && now >= trip.outbox.until) {
    if (trip.outbox.pre) trip.pre = null;
    delete trip.outbox;
  }
  if (trip.pre && now >= row.departure_ms) trip.pre = null;
  if (!trip.outbox) {
    const pre = trip.pre && now >= trip.pre;
    const watching = trip.watchFrom != null && now >= trip.watchFrom;
    if (!pre && !watching) return save(nextCheck(trip,row,now));
    const plan = await review(trip, env, new Date(now));
    const report = assessTrip(plan, trip.original.path, trip.seen);
    const changed = watching && report.newKeys.length > 0;
    if (!pre && !changed) return save(nextCheck(trip,row,now));
    if (!pre && !report.urgent && now - (trip.lastNotice || 0) < 10 * minute) return save(nextCheck(trip,row,now));
    const title = pre ? (changed ? '行前提醒 · 沿途有新狀況' : '行前提醒') : '突發事件提醒';
    const text = ['智慧出遊｜' + title, '預定 ' + display(row.departure_ms) + ' 出發（臺灣時間）',
      pre ? report.pretrip : report.incident, '', '查看最新路線與沿途影像（私人連結，請勿轉傳）',
      site + '#line=' + trip.open, '回覆「取消提醒」可停止所有通知。'].join('\n');
    trip.outbox = { key: crypto.randomUUID(), text, keys: report.keys, pre: Boolean(pre),
      until: Math.min(pre ? row.departure_ms : row.expires_ms, now + 5 * minute) };
    await db.prepare('UPDATE line_reminders SET payload=? WHERE id=? AND lease_id=?')
      .bind(await seal(env, row.id, trip), row.id, row.lease_id).run();
  }
  const out = trip.outbox;
  // Recheck after all slow route and source requests in case of cancellation.
  const at = +clock();
  if (at >= out.until || !await db.prepare(
    'SELECT id FROM line_reminders WHERE id=? AND lease_id=? AND expires_ms>? AND lease_until>?'
  ).bind(row.id, row.lease_id, at, at).first()) return;
  await client.push(env, trip.user, out.text, out.key);
  trip.seen = [...new Set([...trip.seen, ...out.keys])];
  if (out.pre) trip.pre = null;
  trip.lastNotice = now;
  delete trip.outbox;
  await save(nextCheck(trip, row, now));
}

export async function runReminders(env, client, clock, review) {
  const db = env.DB;
  if (!db) return;
  const now = +clock();
  await db.prepare('DELETE FROM line_reminders WHERE expires_ms<=? OR (owner_hash IS NULL AND bind_until<=?)')
    .bind(now, now).run();
  if (!configured(env)) return;
  const due = await db.prepare(
    'SELECT id FROM line_reminders WHERE owner_hash IS NOT NULL AND next_ms<=? AND lease_until<=? ORDER BY next_ms LIMIT 5'
  ).bind(now, now).all();
  for (const {id} of due.results) {
    const at = +clock();
    const row = await db.prepare('UPDATE line_reminders SET lease_id=?,lease_until=? WHERE id=? '
      + 'AND next_ms<=? AND expires_ms>? AND lease_until<=? AND owner_hash IS NOT NULL RETURNING *')
      .bind(crypto.randomUUID(), at + 90000, id, at, at, at).first();
    if (!row) continue;
    try {
      await processOne(row, env, client, at, clock, review);
    } catch {
      // No payloads, URLs, recipient identifiers or upstream errors in logs.
      await db.prepare('UPDATE line_reminders SET next_ms=?,lease_id=NULL,lease_until=0 WHERE id=? AND lease_id=?')
        .bind(at + minute, row.id, row.lease_id).run();
    }
  }
}
