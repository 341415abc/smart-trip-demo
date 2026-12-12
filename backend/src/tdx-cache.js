const refreshMs = 120000;
const staleMs = refreshMs + 300000;
const leaseMs = 22000;
const failureMs = 25000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const acquireSql = 'INSERT INTO upstream_locks(service, last_started_ms) VALUES (?, ?) '
  + 'ON CONFLICT(service) DO UPDATE SET last_started_ms=excluded.last_started_ms '
  + 'WHERE upstream_locks.last_started_ms <= ? RETURNING last_started_ms';

const snapshotSql = 'INSERT INTO tdx_feed_cache(service, snapshot, refresh_after_ms) '
  + 'SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM upstream_locks WHERE service = ? AND last_started_ms = ?) '
  + 'ON CONFLICT(service) DO UPDATE SET snapshot=excluded.snapshot, refresh_after_ms=excluded.refresh_after_ms';

function readSnapshot(db, service) {
  return db.prepare('SELECT snapshot, refresh_after_ms FROM tdx_feed_cache WHERE service = ?').bind(service).first();
}

function failure(code) {
  return { code };
}

function missing(source, problem, updatedAt = null) {
  return { status: 'unavailable', source, updatedAt, items: [], failure: problem };
}

function publicSnapshot(row) {
  if (!row) return null;
  try {
    return JSON.parse(row.snapshot);
  } catch {
    return null;
  }
}

function present(state, source, now, problem) {
  const current = state?.data;
  const age = now - (state?.fetchedAt ?? 0);
  const issue = state?.failure ?? problem;
  if (current && age < refreshMs && !issue) return current;
  if (current && age <= staleMs && (current.items.length || current.status === 'stale')) {
    return { ...current, status: 'stale', ...(issue && { failure: issue }) };
  }
  return missing(source, issue ?? failure('tdx_snapshot_expired'), current?.updatedAt);
}

function group(snapshot, sources, now, problem) {
  return Object.fromEntries(Object.entries(sources).map(([name, source]) =>
    [name, present(snapshot?.[name], source, now, problem)]));
}

function updateSnapshot(results, previous, now) {
  return Object.fromEntries(Object.entries(results).map(([name, result]) => {
    if (result.status !== 'unavailable') return [name, { data: result, fetchedAt: now }];
    const old = previous?.[name];
    const lastKnown = old?.data && now - old.fetchedAt <= staleMs ? { data: old.data, fetchedAt: old.fetchedAt } : {};
    return [name, { ...lastKnown, failure: result.failure ?? failure('tdx_data_request_failed') }];
  }));
}

function retryAt(results, now) {
  const feeds = Object.values(results);
  const cooldown = Math.max(...feeds.map(result => result.failure?.retryAfterSeconds ?? 0));
  if (cooldown > 0) return Math.min(Number.MAX_SAFE_INTEGER, now + cooldown * 1000);
  return now + (feeds.some(result => result.status !== 'unavailable') ? refreshMs : failureMs);
}

export async function readSharedTdxFeeds(db, service, sources, load) {
  let previous;
  try {
    let row = await readSnapshot(db, service);
    previous = publicSnapshot(row);
    let now = Date.now();
    if (previous && row.refresh_after_ms > now) return group(previous, sources, now);

    const lease = now + leaseMs;
    const acquired = await db.prepare(acquireSql).bind(service, lease, now).first();
    if (!acquired) {
      // Existing data can be shown as stale while a different Worker refreshes it.
      if (previous) return group(previous, sources, now, failure('tdx_refresh_pending'));
      for (let attempt = 0; attempt < 6; attempt++) {
        await pause(500);
        row = await readSnapshot(db, service);
        previous = publicSnapshot(row);
        if (previous) return group(previous, sources, Date.now());
      }
      return group(null, sources, Date.now(), failure('tdx_refresh_pending'));
    }

    // Read again so a prior refresh that finished between the read and lease is reused.
    row = await readSnapshot(db, service);
    previous = publicSnapshot(row);
    now = Date.now();
    if (previous && row.refresh_after_ms > now) {
      await release(db, service, lease, row.refresh_after_ms);
      return group(previous, sources, now);
    }

    const results = await load();
    const completedAt = Date.now();
    const snapshot = updateSnapshot(results, previous, completedAt);
    const nextRefreshAt = retryAt(results, completedAt);
    try {
      // A late writer must not replace the snapshot if its lease was already taken over.
      await db.prepare(snapshotSql).bind(service, JSON.stringify(snapshot), nextRefreshAt, service, lease).run();
    } finally {
      await release(db, service, lease, nextRefreshAt);
    }
    return group(snapshot, sources, completedAt);
  } catch {
    return group(previous, sources, Date.now(), failure('tdx_cache_unavailable'));
  }
}

async function release(db, service, lease, until) {
  await db.prepare('UPDATE upstream_locks SET last_started_ms = ? WHERE service = ? AND last_started_ms = ?')
    .bind(until, service, lease).run();
}
