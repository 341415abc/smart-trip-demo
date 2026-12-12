import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { readSharedTdxFeeds } from './tdx-cache.js';

const TDX = 'https://tdx.transportdata.tw';
const CWA_FILES = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com';
const NCDR = 'https://alerts.ncdr.nat.gov.tw';
const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const TDX_SOURCE = '交通部 TDX／臺北市';
const TAIPEI_FEEDS = { traffic: TDX_SOURCE, incidents: TDX_SOURCE };
const ROAD_FEEDS = { freeway: '交通部高速公路局／TDX', highway: '交通部公路局／TDX' };
const CWA_SOURCE = '中央氣象署';
const FLOOD_SOURCE = '經濟部水利署／國家災害防救科技中心';
const ALERT_SOURCE = '中央氣象署、經濟部水利署';
const TAIPEI_DISTRICTS = ['松山區', '信義區', '大安區', '中山區', '中正區', '大同區', '萬華區', '文山區', '南港區', '內湖區', '士林區', '北投區'];
const OTHER_COUNTY = /(?:新北市|基隆市|桃園市|臺中市|臺南市|高雄市|宜蘭縣|新竹[市縣]|苗栗縣|彰化縣|南投縣|雲林縣|嘉義[市縣]|屏東縣|花蓮縣|臺東縣|澎湖縣|金門縣|連江縣)/;
const xmlParser = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, trimValues: true });
const contexts = new WeakMap();

function array(value) {
  if (Array.isArray(value)) return value;
  return value == null || value === '' ? [] : [value];
}

function string(value) {
  const content = value && typeof value === 'object' ? value['#text'] : value;
  return typeof content === 'string' ? content.trim() : '';
}

function number(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

function iso(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const defined = value.trim().replace(/^(\d{4})\/(\d{2})\/(\d{2})/, '$1-$2-$3').replace(' ', 'T');
  const zoned = /(?:Z|[+-]\d{2}:?\d{2}|GMT)$/i.test(defined) ? value : `${defined}+08:00`;
  const time = Date.parse(zoned);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function latest(values) {
  return values.reduce((previous, current) => current && (!previous || current > previous) ? current : previous, null);
}

function feed(source, updatedAt, items, status = items.length ? 'ok' : 'empty') {
  return { status, source, updatedAt, items };
}

function xml(text) {
  if (text.length > 1200000 || /<!\s*(?:DOCTYPE|ENTITY)\b/i.test(text) || XMLValidator.validate(text) !== true) {
    throw new Error('上游 XML 格式無效');
  }
  return xmlParser.parse(text);
}

function retryAfterSeconds(value) {
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, Math.ceil((timestamp - Date.now()) / 1000)) : null;
}

async function read(fetcher, url, init = {}) {
  // Workers accepts manual redirects. Treat a redirect like any other non-success response.
  const response = await fetcher(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    const error = new Error('上游服務回應 ' + response.status);
    error.upstreamStatus = response.status;
    if (response.status === 429) {
      error.retryAfterSeconds = Math.max(60, retryAfterSeconds(response.headers.get('Retry-After')) ?? 0);
    }
    throw error;
  }
  return response;
}

function tdxFailure(code, cause) {
  const failure = { code };
  const status = cause?.upstreamStatus;
  if (Number.isInteger(status) && status >= 100 && status <= 599) failure.upstreamStatus = status;
  if (status === 429 && Number.isSafeInteger(cause.retryAfterSeconds)) failure.retryAfterSeconds = cause.retryAfterSeconds;
  return Object.assign(new Error('TDX 查詢失敗'), { tdxFailure: failure });
}

function cacheContext(env, fetcher) {
  if (!contexts.has(fetcher)) contexts.set(fetcher, new WeakMap());
  const environments = contexts.get(fetcher);
  if (!environments.has(env)) environments.set(env, { feeds: new Map(), auth: null });
  return environments.get(env);
}

function cached(context, key, source, ttl, load) {
  const saved = context.feeds.get(key);
  if (saved && Date.now() < saved.expires) return saved.result;
  const entry = { expires: Infinity };
  entry.result = Promise.resolve().then(load).catch(error => unavailable(source, error)).then(result => {
    const retryMs = result.failure?.retryAfterSeconds * 1000 || 25000;
    entry.expires = Date.now() + (result.status === 'unavailable' ? retryMs : ttl);
    return result;
  });
  context.feeds.set(key, entry);
  return entry.result;
}

function unavailable(source, error) {
  return { ...feed(source, null, [], 'unavailable'), ...(error?.tdxFailure && { failure: error.tdxFailure }) };
}

async function accessToken(fetcher, env, context) {
  const clientId = env.TDX_CLIENT_ID?.trim();
  const clientSecret = env.TDX_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) throw tdxFailure('tdx_not_configured');
  if (context.auth && Date.now() < context.auth.expires) return context.auth.result;
  const entry = { expires: Infinity };
  entry.result = (async () => {
    const response = await read(fetcher, `${TDX}/auth/realms/TDXConnect/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
    });
    const data = await response.json();
    const token = string(data.access_token);
    if (!token) throw new Error('TDX 授權回應缺少憑證');
    const seconds = number(data.expires_in) ?? 300;
    entry.expires = Date.now() + Math.max(0, seconds - 30) * 1000;
    return token;
  })().catch(error => {
    entry.expires = Date.now() + (error.retryAfterSeconds * 1000 || 25000);
    throw tdxFailure('tdx_authorization_failed', error);
  });
  context.auth = entry;
  return entry.result;
}

async function tdxJson(fetcher, env, context, path) {
  const token = await accessToken(fetcher, env, context);
  const url = new URL(`${TDX}/api/basic/${path}`);
  url.searchParams.set('$format', 'JSON');
  if (path.startsWith('v2/Road/Traffic/Live/')) {
    url.searchParams.set('$select', 'SectionID,TravelSpeed,CongestionLevel,DataCollectTime');
  }
  try {
    const response = await read(fetcher, url, { headers: { Authorization: 'Bearer ' + token } });
    return await response.json();
  } catch (error) {
    throw tdxFailure('tdx_data_request_failed', error);
  }
}

async function normalizeFeed(fetchData, normalize, now) {
  const payload = await fetchData;
  try {
    return normalize(payload, now);
  } catch (error) {
    throw tdxFailure('tdx_data_format_unrecognized', error);
  }
}

function rows(payload, names) {
  if (Array.isArray(payload)) return payload;
  for (const name of names) if (Array.isArray(payload?.[name])) return payload[name];
  throw new Error('上游回應缺少資料清單');
}

export function normalizeTdxTraffic(payload, now, source = TDX_SOURCE) {
  const sourceRows = rows(payload, ['LiveTraffics', 'Items', 'value']);
  const byId = new Map();
  const timestamps = new Map();
  for (const value of sourceRows) {
    const id = Number.isSafeInteger(value?.SectionID) ? String(value.SectionID) : string(value?.SectionID);
    if (!id) continue;
    const collected = value.DataCollectTime ?? value.UpdateTime;
    if (!timestamps.has(collected)) timestamps.set(collected, iso(collected));
    const observedAt = timestamps.get(collected);
    const speed = number(value.TravelSpeed);
    const level = number(value.CongestionLevel);
    if (!observedAt || Date.parse(observedAt) > now.getTime() + 2 * MINUTE) continue;
    const item = { id, speed: speed != null && speed >= 0 && speed <= 200 ? speed : null, level: Number.isInteger(level) && level >= 1 && level <= 5 ? level : null, observedAt };
    if ((item.speed != null || item.level != null) && (!byId.has(id) || byId.get(id).observedAt < observedAt)) byId.set(id, item);
  }
  const updatedAt = latest([...byId.values()].map(item => item.observedAt)) ?? iso(payload.UpdateTime);
  const current = [...byId.values()].filter(item => now.getTime() - Date.parse(item.observedAt) <= 15 * MINUTE);
  if (sourceRows.length && !current.length) return feed(source, updatedAt, [], 'stale');
  return feed(source, updatedAt, current);
}

function coordinate(first, second) {
  const a = number(first);
  const b = number(second);
  if (a == null || b == null) return null;
  if (a >= 117 && a <= 124 && b >= 20 && b <= 28) return [a, b];
  if (b >= 117 && b <= 124 && a >= 20 && a <= 28) return [b, a];
  return null;
}

function geometryFromEvent(value) {
  const raw = string(value).replace(/^SRID=4326;\s*/i, '');
  const point = raw.match(/^(?:POINT\s*\()?\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*\)?$/i);
  if (point) {
    const coords = coordinate(point[1], point[2]);
    return coords ? { type: 'Point', coordinates: coords } : null;
  }
  const line = raw.match(/^LINESTRING\s*\(([^()]*)\)$/i);
  const lines = raw.match(/^MULTILINESTRING\s*\((.*)\)$/i);
  if (!line && !lines) return null;
  const parts = line ? [line[1]] : [...lines[1].matchAll(/\(([^()]*)\)/g)].map(match => match[1]);
  const paths = parts.map(part => part.split(',').map(pair => coordinate(...pair.trim().split(/\s+/))));
  if (!paths.length || paths.some(path => path.length < 2 || path.some(p => p === null))) return null;
  return line ? { type: 'LineString', coordinates: paths[0] } : { type: 'MultiLineString', coordinates: paths };
}

function eventPoint(value, geometry) {
  const location = value.Location;
  const found = [
    geometryFromEvent(value.Positions)?.coordinates,
    coordinate(location?.PositionLon, location?.PositionLat),
    coordinate(location?.Longitude, location?.Latitude),
    geometry?.type === 'Point' ? geometry.coordinates : null,
    geometry?.type === 'LineString' ? geometry.coordinates[0] : null,
    geometry?.type === 'MultiLineString' ? geometry.coordinates[0][0] : null,
  ].find(point => point && typeof point[0] === 'number');
  return found ?? [null, null];
}

export function normalizeTdxEvents(payload, now) {
  const reportRows = rows(payload, ['LiveEvents', 'Events', 'Items', 'value', 'Data']);
  const byId = new Map();
  for (const value of reportRows) {
    const id = string(value.EventID);
    const title = string(value.EventTitle);
    const startsAt = iso(value.Impact?.Duration?.DurationStartTime) ?? iso(value.EffectiveTime) ?? iso(value.PublishTime);
    const endsAt = iso(value.Impact?.Duration?.DurationEndTime) ?? iso(value.ExpireTime);
    const latestReport = iso(value.LastUpdateTime) ?? iso(value.PublishTime) ?? startsAt;
    if (!id || !title || (endsAt && Date.parse(endsAt) <= now.getTime())) continue;
    const previous = byId.get(id)?.updatedAt;
    if (previous && (!latestReport || previous > latestReport)) continue;
    const subType = number(value.EventSubType);
    const eventType = number(value.EventType);
    const totalClosure = subType === 402 || number(value.Impact?.Severity) === 2 || array(value.Impact?.Regulations).some(rule => number(rule) === 1);
    let type = 'other';
    if (subType === 605 || subType === 804) type = 'flood';
    else if (totalClosure) type = 'closure';
    else if (eventType === 1) type = 'accident';
    else if (eventType === 2) type = 'construction';
    const geometry = geometryFromEvent(value.Geometry);
    const [lng, lat] = eventPoint(value, geometry);
    const roadNames = [...new Set([
      ...array(value.Location?.CityRoad?.Roadways).map(roadway => string(roadway.Road)),
      ...array(value.Location?.Intersection?.Roads).map(string),
      string(value.Location?.Address?.Road),
    ].filter(Boolean))];
    const mustAvoid = (type === 'flood' || totalClosure) && (geometry != null || lat != null);
    byId.set(id, {
      id, type, title, description: string(value.Description) || string(value.Impact?.Description), lat, lng,
      ...(geometry && { geometry }), ...(roadNames.length && { roadNames }), mustAvoid, startsAt, endsAt, source: TDX_SOURCE, updatedAt: latestReport,
    });
  }
  return feed(TDX_SOURCE, iso(payload.UpdateTime) ?? latest([...byId.values()].map(item => item.updatedAt)), [...byId.values()]);
}

function alertURL(value, fallback) {
  try {
    const url = new URL(string(value));
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* The publisher link is available if the alert omitted its URL. */ }
  return fallback;
}

function areaNames(area) {
  const name = string(area.areaDesc).replace(/台/g, '臺');
  if (!name || (!name.includes('臺北市') && OTHER_COUNTY.test(name))) return [];
  const districts = TAIPEI_DISTRICTS.filter(district => name.includes(district));
  // A mountain, plain, or partial-area notice should not silently become a district-wide notice.
  if (/(?:山區|平地|沿海|局部|部分)/.test(name)) return name.includes('臺北市') || districts.length ? [name] : [];
  if (districts.length) return districts;
  if (/^(全?(?:臺灣|全國)(?:地區|陸地)?)$/.test(name)) return ['臺北市'];
  if (name === '臺北市' || name === '臺北市全區' || name === '臺北市全境') return ['臺北市'];
  if (name.includes('臺北市')) return [name];
  const isTaipei = array(area.geocode).some(pair => /^63(?:0{3,6})?$/.test(string(pair.value)));
  return isTaipei ? ['臺北市'] : [];
}

function capCoordinate(value) {
  const coordinates = value.split(',');
  if (coordinates.length !== 2) return null;
  const [lat, lng] = coordinates.map(number);
  return lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lng, lat] : null;
}

function alertPolygon(value) {
  const positions = string(value).split(/\s+/).map(capCoordinate);
  if (positions.length < 3 || positions.some(p => p === null)) return null;
  if (positions[0][0] !== positions.at(-1)[0] || positions[0][1] !== positions.at(-1)[1]) positions.push(positions[0]);
  return positions.length >= 4 ? [positions] : null;
}

function alertCircle(value) {
  const [pair, radius] = string(value).split(/\s+/);
  const position = capCoordinate(pair);
  const km = number(radius);
  if (!position || km == null || km <= 0) return null;
  const [lng, lat] = position;
  const degree = Math.PI / 180;
  const ring = Array.from({ length: 36 }, (_, index) => {
    const angle = index / 36 * 2 * Math.PI;
    return [lng + Math.cos(angle) * km / (111.32 * Math.cos(lat * degree)), lat + Math.sin(angle) * km / 111.32];
  });
  return [[...ring, ring[0]]];
}

function mayAffectTaipei(polygon) {
  let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [lng, lat] of polygon[0]) {
    minLng = Math.min(minLng, lng);
    maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
  }
  return minLng <= 121.68 && maxLng >= 121.44 && minLat <= 25.22 && maxLat >= 24.95;
}

export function normalizeCapAlert(content, { type, source, fallback, now }) {
  const { alert } = xml(content);
  const id = string(alert?.identifier);
  const updatedAt = iso(alert?.sent);
  if (!id || !updatedAt) throw new Error('警示缺少事件識別或發布時間');
  if (string(alert.status) !== 'Actual' || string(alert.scope) !== 'Public' || !['Alert', 'Update'].includes(string(alert.msgType))) return feed(source, updatedAt, []);
  const items = [];
  for (const info of array(alert.info)) {
    if (string(info.language) && !/^zh(?:[-_]|$)/i.test(string(info.language))) continue;
    const startsAt = iso(info.onset) ?? iso(info.effective) ?? updatedAt;
    const endsAt = iso(info.expires);
    if (!endsAt || Date.parse(endsAt) <= now.getTime() || startsAt >= endsAt || string(info.urgency) === 'Past') continue;
    const names = new Set();
    const shapes = [];
    for (const area of array(info.area)) {
      for (const name of areaNames(area)) names.add(name);
      const polygons = [...array(area.polygon).map(alertPolygon), ...array(area.circle).map(alertCircle)];
      shapes.push(...polygons.filter(polygon => polygon && mayAffectTaipei(polygon)));
    }
    if (!names.size && !shapes.length) continue;
    if (names.size > 1 && [...names].some(name => TAIPEI_DISTRICTS.includes(name))) names.delete('臺北市');
    const geometry = shapes.length > 1 ? { type: 'MultiPolygon', coordinates: shapes } : shapes.length ? { type: 'Polygon', coordinates: shapes[0] } : null;
    items.push({
      id: `${id}:${items.length}`, type, source,
      title: string(info.headline) || string(info.event), description: string(info.description),
      areas: [...names], ...(geometry && { geometry }), startsAt, endsAt, updatedAt, url: alertURL(info.web, fallback),
    });
  }
  return feed(source, updatedAt, items);
}

async function cwaAlert(fetcher, dataset, type, page, now) {
  const response = await read(fetcher, `${CWA_FILES}/Warning/${dataset}.cap`);
  return normalizeCapAlert(await response.text(), { type, source: CWA_SOURCE, fallback: page, now });
}

function floodDetailsUrl(item) {
  const href = array(item.link).find(link => link?.['@_rel'] === 'alternate')?.['@_href'];
  try {
    const url = new URL(href);
    if (url.origin === NCDR && !url.username && !url.password && /^\/Capstorage\/.+\.cap$/i.test(url.pathname)) return url.href;
  } catch { /* A malformed link is counted as an unavailable alert below. */ }
  return null;
}

async function floodAlerts(fetcher, now) {
  const sourceUrl = `${NCDR}/web/developer/alerts-rss`;
  const response = await read(fetcher, `${NCDR}/webapi/RssAtomFeeds.ashx`);
  const current = xml(await response.text()).feed;
  const updatedAt = iso(current?.updated);
  if (!updatedAt) throw new Error('官方生效中示警缺少更新時間');
  if (now.getTime() - Date.parse(updatedAt) > 20 * MINUTE) return feed(FLOOD_SOURCE, updatedAt, [], 'stale');
  const entries = array(current.entry).filter(item => array(item.category).some(category => category?.['@_term'] === '淹水')
    && string(item.author?.name).includes('水利署') && string(item.msgType) !== 'Cancel');
  const results = await Promise.allSettled(entries.slice(0, 16).map(async item => {
    const url = floodDetailsUrl(item);
    if (!url) throw new Error('警示缺少有效來源連結');
    const details = await read(fetcher, url);
    return normalizeCapAlert(await details.text(), { type: 'flood', source: FLOOD_SOURCE, fallback: sourceUrl, now });
  }));
  const items = results.flatMap(result => result.status === 'fulfilled' ? result.value.items : []);
  const partial = entries.length > results.length || results.some(result => result.status === 'rejected');
  return { ...feed(FLOOD_SOURCE, updatedAt, items, items.length ? 'ok' : partial ? 'unavailable' : 'empty'), partial };
}

export function normalizeCwaForecast(payload, now, modified) {
  const root = payload.cwaopendata ?? payload;
  const group = root.Dataset?.Locations ?? root.records?.Locations;
  const districts = array(group).flatMap(item => array(item.Location));
  if (!districts.length) throw new Error('氣象預報缺少行政區資料');
  const updatedAt = iso(root.Sent ?? root.sent) ?? iso(modified);
  const nowMs = now.getTime();
  if (updatedAt && nowMs - Date.parse(updatedAt) > 14 * 60 * MINUTE) return feed(CWA_SOURCE, updatedAt, [], 'stale');
  const items = [];
  for (const location of districts) {
    const district = string(location.LocationName);
    if (!TAIPEI_DISTRICTS.includes(district)) continue;
    const rain = array(location.WeatherElement).find(element => /^(?:3小時降雨機率|PoP3h)$/.test(string(element.ElementName)));
    for (const time of array(rain?.Time)) {
      const startsAt = iso(time.StartTime);
      const endsAt = iso(time.EndTime);
      const values = array(time.ElementValue);
      const probability = number(values[0]?.ProbabilityOfPrecipitation ?? values[0]?.value);
      if (!startsAt || !endsAt || startsAt >= endsAt || Date.parse(endsAt) <= nowMs || Date.parse(startsAt) > nowMs + DAY || probability == null || probability < 0 || probability > 100) continue;
      items.push({ district, startsAt, endsAt, probability });
    }
  }
  return feed(CWA_SOURCE, updatedAt, items);
}

async function cwaForecast(fetcher, env, now) {
  const dataset = 'F-D0047-061';
  try {
    const response = await read(fetcher, `${CWA_FILES}/Forecast/${dataset}.json`);
    return normalizeCwaForecast(await response.json(), now, response.headers.get('Last-Modified'));
  } catch (error) {
    if (!env.CWA_API_KEY) throw error;
    const official = new URL(`https://opendata.cwa.gov.tw/api/v1/rest/datastore/${dataset}`);
    official.searchParams.set('Authorization', env.CWA_API_KEY);
    official.searchParams.set('format', 'JSON');
    const response = await read(fetcher, official);
    return normalizeCwaForecast(await response.json(), now, response.headers.get('Last-Modified'));
  }
}

function tdxGroup(env, context, service, sources, loads) {
  const loadGroup = async load => Object.fromEntries(await Promise.all(Object.entries(loads)
    .map(async ([name, fetchFeed]) => [name, await load(name, sources[name], fetchFeed)])));
  if (typeof env.DB?.prepare === 'function' && env.TDX_CLIENT_ID?.trim() && env.TDX_CLIENT_SECRET?.trim()) {
    return readSharedTdxFeeds(env.DB, service, sources, () => loadGroup((_, source, fetchFeed) =>
      fetchFeed().catch(error => unavailable(source, error))));
  }
  return loadGroup((name, source, fetchFeed) => cached(context, 'tdx-' + name, source, 2 * MINUTE, fetchFeed));
}

function tdxFeeds(fetcher, env, context, now) {
  return tdxGroup(env, context, 'tdx-taipei-feeds-v1', TAIPEI_FEEDS, {
    traffic: () => normalizeFeed(tdxJson(fetcher, env, context, 'v2/Road/Traffic/Live/City/Taipei'), normalizeTdxTraffic, now),
    incidents: () => normalizeFeed(tdxJson(fetcher, env, context, 'v1/Traffic/RoadEvent/LiveEvent/City/Taipei'), normalizeTdxEvents, now),
  });
}

function compactTraffic(result) {
  const items = result.items.map(({ id, speed, level, observedAt }) => [id, speed, level, Date.parse(observedAt)]);
  return { ...result, items };
}

export async function getRegionalTraffic(env, { fetcher = fetch, now = new Date() } = {}) {
  const context = cacheContext(env, fetcher);
  const road = (network, source) => normalizeFeed(
    tdxJson(fetcher, env, context, 'v2/Road/Traffic/Live/' + network),
    payload => compactTraffic(normalizeTdxTraffic(payload, now, source)), now,
  );
  // Separate leases let a Taipei-only trip reuse its original snapshot without fetching the national networks.
  const [{ traffic }, roads] = await Promise.all([
    tdxFeeds(fetcher, env, context, now),
    tdxGroup(env, context, 'tdx-road-feeds-v1', ROAD_FEEDS, {
      freeway: () => road('Freeway', ROAD_FEEDS.freeway),
      highway: () => road('Highway', ROAD_FEEDS.highway),
    }),
  ]);
  const networks = { taipei: compactTraffic(traffic), ...roads };
  const cutoff = now.getTime() - 15 * MINUTE;
  for (const [key, result] of Object.entries(networks)) {
    const items = result.status === 'ok' ? result.items.filter(row => row[3] >= cutoff) : [];
    const status = result.status === 'ok' && !items.length ? 'stale' : result.status;
    networks[key] = { ...result, items, status };
  }
  return { networks };
}

export async function getFeeds(env, { fetcher = fetch, now = new Date() } = {}) {
  const context = cacheContext(env, fetcher);
  const group = (key, source, duration, load) => cached(context, key, source, duration, load);
  const [{ traffic: currentTraffic, incidents: currentIncidents }, rain, typhoon, flood, forecast] = await Promise.all([
    tdxFeeds(fetcher, env, context, now),
    group('cwa-rain', CWA_SOURCE, 4 * MINUTE, () => cwaAlert(fetcher, 'W-C0033-003', 'rain', 'https://www.cwa.gov.tw/V8/C/P/Warning/W26.html', now)),
    group('cwa-typhoon', CWA_SOURCE, 4 * MINUTE, () => cwaAlert(fetcher, 'W-C0034-001', 'typhoon', 'https://www.cwa.gov.tw/V8/C/P/Warning/FIFOWS.html', now)),
    group('ncdr-flood', FLOOD_SOURCE, 2 * MINUTE, () => floodAlerts(fetcher, now)),
    group('cwa-forecast', CWA_SOURCE, 12 * MINUTE, () => cwaForecast(fetcher, env, now)),
  ]);
  const categories = { rain, typhoon, flood };
  const sources = Object.fromEntries(Object.entries(categories).map(([type, result]) => [type, { status: result.status, source: result.source, updatedAt: result.updatedAt, ...(result.partial && { partial: true }) }]));
  const officialAlerts = Object.values(categories);
  const items = officialAlerts.flatMap(result => result.items).filter(item => Date.parse(item.endsAt) > now.getTime());
  const status = items.length ? 'ok' : officialAlerts.some(result => result.status === 'unavailable') ? 'unavailable' : officialAlerts.some(result => result.status === 'stale') ? 'stale' : 'empty';
  const alerts = { ...feed(ALERT_SOURCE, latest(officialAlerts.map(result => result.updatedAt)), items, status), sources };
  const observations = currentTraffic.items.filter(item => now.getTime() - Date.parse(item.observedAt) <= 15 * MINUTE);
  const traffic = { ...currentTraffic, items: observations, status: observations.length || currentTraffic.status !== 'ok' ? currentTraffic.status : 'stale' };
  const reports = currentIncidents.items.filter(item => !item.endsAt || Date.parse(item.endsAt) > now.getTime());
  const incidents = { ...currentIncidents, items: reports, status: reports.length || currentIncidents.status !== 'ok' ? currentIncidents.status : 'empty' };
  return { traffic, incidents, alerts, forecast };
}
