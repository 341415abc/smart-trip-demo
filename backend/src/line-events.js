// Compare the subscribed route with fresh route-matched data, never with the user's GPS.
const minute = 60_000;
const warningNames = { rain: '大雨或豪雨特報', typhoon: '颱風警報', flood: '淹水警戒' };
const roadNames = { closure: '封路', flood: '道路淹水', accident: '交通事故' };
const active = (item, now) => (item.startsAt == null || Date.parse(item.startsAt) <= now)
  && (item.endsAt == null || Date.parse(item.endsAt) > now);
const fresh = (item, now) => {
  const age = now - Date.parse(item.observedAt);
  return age >= -2 * minute && age <= 15 * minute;
};
const short = text => String(text || '').replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim().slice(0, 24);
const samePath = (a, b) => a === b || (a?.length === b?.length && a?.every(([x, y], i) =>
  Math.abs(x - b[i][0]) < .00001 && Math.abs(y - b[i][1]) < .00001));

function risks(route, { sources = {}, checkedAt, mode }) {
  const now = Date.parse(checkedAt);
  const events = new Map();
  if (sources.incidents?.status === 'ok') {
    for (const item of route.incidents ?? []) {
      if (!Object.hasOwn(roadNames, item.type) || !active(item, now)) continue;
      const urgent = item.type !== 'accident';
      if (urgent && !item.mustAvoid) continue;
      const name = roadNames[item.type];
      const place = short(item.roadNames?.join('、') || item.title);
      events.set('road:' + item.type + ':' + item.id, { name, text: place + (place.includes(name) ? '' : name), urgent });
    }
  }
  if (sources.alerts?.status === 'ok') {
    for (const item of route.alerts ?? []) {
      if (!Object.hasOwn(warningNames, item.type) || !active(item, now) || !item.endsAt) continue;
      const source = sources.alerts.sources?.[item.type];
      if (source && source.status !== 'ok') continue;
      // CAP identifiers and issue timestamps can change on every bulletin.
      // Deduplicate by affected area and warning level for this trip.
      const areas = [...new Set((item.areas || []).map(short).filter(Boolean))].sort();
      const place = areas.length > 2 ? areas.slice(0, 2).join('、') + '等地' : areas.join('、') || '沿途';
      const level = item.type === 'typhoon' && item.title?.includes('陸上') ? '陸上'
        : item.title?.match(/超大豪雨|大豪雨|豪雨|大雨|[一二三]級|海上/)?.[0] || '';
      const name = item.type === 'rain' && level ? level + '特報' : warningNames[item.type];
      const key = ['weather', item.type, level, ...areas].join(':');
      events.set(key, { name, text: place + name, urgent: item.type !== 'rain' });
    }
  }
  if (mode !== 'walking' && sources.traffic?.status === 'ok' && route.congestionMeters > 0) {
    for (const item of route.traffic ?? []) {
      if (!fresh(item, now) || (!(item.level >= 4) && item.speed !== 0)) continue;
      const name = item.speed === 0 ? '零速觀測' : '嚴重壅塞';
      events.set('queue:' + item.id, { name, text: short(item.name || '沿途') + name, queue: true });
    }
  }
  return events;
}

function limitations(route, { sources = {}, mode, checkedAt }) {
  const gaps = [];
  function check(source, name) {
    if (source?.status === 'stale') gaps.push(name + '資料已過期');
    else if (!source || source.status === 'unavailable') gaps.push(name + '資料暫缺');
    else if (source.partial) gaps.push(name + '資料不完整');
  }
  check(sources.incidents, '道路事件');
  if (sources.alerts?.sources && Object.keys(sources.alerts.sources).length) {
    for (const [type, source] of Object.entries(sources.alerts.sources)) check(source, warningNames[type] || '氣象');
  } else check(sources.alerts, '氣象及水情');
  if (route.weatherCoverage === false) gaps.push('部分路段超出臺北市比對範圍');
  if (mode !== 'walking') {
    check(sources.traffic, '車流');
    if (sources.traffic?.status === 'empty' || (sources.traffic?.status === 'ok'
      && !route.traffic?.some(item => fresh(item, Date.parse(checkedAt))))) gaps.push('沿途未比對到車速');
  }
  return gaps.length ? gaps.join('、') + '。' : '';
}

function eta(route) {
  const seconds = route.estimatedDuration ?? route.duration;
  return Number.isFinite(seconds) && seconds > 0 ? '預估約 ' + Math.ceil(seconds / 60) + ' 分鐘' : '時間待確認';
}

function advice(plan, path, route, events) {
  if (!events.size) return '';
  const fallback = route.blocked
    ? '請勿進入管制路段，尚未找到可確認的替代路線。'
    : '目前沒有可確認較佳的繞路方案，請再查沿途狀況。';
  if (plan.recommendedIndex == null) return fallback;
  const selected = plan.routes?.[plan.recommendedIndex];
  const candidates = [selected, ...(plan.routes || []).filter(item => item !== selected)
    .sort((a,b) => (a.estimatedDuration ?? a.duration) - (b.estimatedDuration ?? b.duration))];
  for (const candidate of candidates) {
    if (!candidate?.path?.length || candidate.blocked || candidate.weatherCoverage === false || samePath(path, candidate.path)) continue;
    const advice = compareCandidate(plan, route, events, candidate);
    if (advice) return advice;
  }
  return fallback;
}

function compareCandidate(plan, route, events, candidate) {
  const other = risks(candidate, plan);
  const remaining = new Set([...other.values()].map(item => item.name));
  const removed = [...events].filter(([key, item]) => !other.has(key) && !item.queue && !remaining.has(item.name));
  // Traffic on unobserved stretches is unknown. Compare only measured lengths
  // with at least the original share or distance of graded observations.
  const shorterQueue = [...events.values()].some(item => item.queue)
    && Number.isFinite(candidate.congestionMeters) && candidate.congestionMeters < route.congestionMeters
    && candidate.levelCoverage > 0 && (candidate.levelCoverage >= route.levelCoverage
      || Math.round(candidate.levelCoverage * candidate.distance) >= Math.round(route.levelCoverage * route.distance));
  if (!removed.length && !shorterQueue) return '';
  if ([...other].some(([key, item]) => !events.has(key) && !item.queue)) return '';
  if (!removed.length && (candidate.estimatedDuration ?? candidate.duration) > (route.estimatedDuration ?? route.duration) + 180) return '';
  const avoided = [...new Set(removed.map(([, item]) => item.name))].join('、');
  const road = candidate.steps?.find(step => step.type !== 'depart' && step.type !== 'arrive' && step.name)?.name;
  const benefit = avoided ? '未比對到原線的' + avoided : '觀測到的嚴重壅塞路段較短';
  const caution = other.size ? '仍有其他沿途風險。' : '';
  return '建議查看替代路線' + (road ? '（經' + short(road) + '）' : '') + '，' + benefit + '，' + eta(candidate) + '。' + caution;
}

export function assessTrip(plan, originalPath, previousKeys = []) {
  const route = plan.original ?? plan.routes?.find(r => samePath(r.path, originalPath));
  const unavailable = { keys: [], newKeys: [], pretrip: '無法核對原路線，請重新規劃。', incident: '', urgent: false };
  if (!route || !Number.isFinite(Date.parse(plan.checkedAt))) return unavailable;
  const events = risks(route, plan);
  const keys = [...events.keys()].sort();
  const seen = new Set(previousKeys);
  const newKeys = keys.filter(key => !seen.has(key));
  const note = limitations(route, plan);
  const suggestion = advice(plan, originalPath, route, events);
  const checked = new Date(Date.parse(plan.checkedAt) + 8 * 60 * minute).toISOString().slice(11, 16);
  const closure = keys.some(key => key.startsWith('road:') && events.get(key).urgent);
  const summary = closure ? '原路線有管制或淹水通報。' : '原路線' + eta(route) + '。';
  const rain = plan.sources?.forecast?.status === 'ok' && Number.isFinite(route.rainProbability)
    ? '沿途行政區預報最高降雨機率 ' + route.rainProbability + '%。' : '';
  function report(selected) {
    const priority = event => event.urgent ? 0 : event.queue ? 2 : 1;
    const items = selected.map(key => events.get(key)).sort((a, b) => priority(a) - priority(b));
    const details = [...new Set(items.map(item => item.text))];
    return details.slice(0, 3).join('、') + (details.length > 3 ? '等 ' + details.length + ' 項' : '') + '。';
  }
  const source = checked + ' 比對 TDX、氣象署及水利署資料，請以現場管制為準。';
  const message = lines => lines.filter(Boolean).join('\n');
  const pretrip = message([summary + rain, keys.length ? report(keys) : '可用資料中未比對到沿途重大事件。', suggestion, note, source]);
  const incident = newKeys.length ? message(['原路線新增通報或觀測', report(newKeys), summary, suggestion, note, source]) : '';
  return { keys, newKeys, pretrip, incident, urgent: newKeys.some(key => events.get(key).urgent) };
}
