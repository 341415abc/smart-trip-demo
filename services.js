'use strict';
function checkTripSignal(signal) {
  if (signal?.aborted) throw signal.reason || new DOMException('操作已取消', 'AbortError');
}

const backendApi = (() => {
  const configured = document.querySelector('meta[name="smart-trip-api"]').content.trim();
  const origin = configured === 'same-origin' ? location.origin : configured.replace(/\/$/, '');
  // Older mobile browsers implement AbortController but not AbortSignal.any().
  async function json(path, options, signal, ms) {
    checkTripSignal(signal);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, ms);
    try {
      const response = await fetch(origin + '/api/v1/' + path, { ...options, signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        const error = new Error(data?.error?.message || '目前無法使用臺北市後端服務。');
        error.code = data?.error?.code;
        error.fallback = data?.error?.fallback;
        throw error;
      }
      return data;
    } catch (error) {
      checkTripSignal(signal);
      if (controller.signal.aborted) throw new DOMException('請求逾時', 'TimeoutError');
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
    }
  }
  function post(path, body, signal) {
    return json(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, signal, 25000);
  }
  const get = resource => json(resource, {}, null, 15000);
  return { enabled: Boolean(origin), post, get };
})();
const liveServices = (() => {
  const geocoder = 'https://photon.komoot.io/api/';
  const router = 'https://routing.openstreetmap.de';
  const searchService = { label: '地點搜尋', nextRequest: 0, cache: new Map() };
  const routeService = { label: '路線查詢', nextRequest: 0, cache: new Map() };

  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      }, ms);
      function cancel() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  async function requestJSON(url, service, signal) {
    checkTripSignal(signal);
    while (service.nextRequest > performance.now()) {
      await wait(service.nextRequest - performance.now(), signal);
      checkTripSignal(signal);
    }
    // Both FOSSGIS transportation profiles share the same request rate.
    service.nextRequest = performance.now() + 1050;

    const controller = new AbortController();
    const relayAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', relayAbort, { once: true });
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (response.status === 429) {
        throw new Error(`${service.label}目前請求較多，請稍後再試。`);
      }
      if (!response.ok && response.status !== 400) {
        throw new Error(`${service.label}服務暫時無法使用，請稍後再試。`);
      }
      try {
        const data = await response.json();
        return { data, ok: response.ok };
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        throw new Error(`${service.label}服務的回應格式有誤，請稍後再試。`);
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (controller.signal.aborted) {
        throw new Error(`${service.label}逾時，請稍後再試。`);
      }
      if (error.name === 'TypeError') {
        throw new Error(`無法連線至${service.label}服務，請檢查網路後再試。`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', relayAbort);
    }
  }

  function setCache(cache, key, value) {
    if (!cache.has(key) && cache.size >= 24) {
      cache.delete(cache.keys().next().value);
    }
    cache.set(key, value);
    return value;
  }

  function isCoordinatePair(pair) {
    return Array.isArray(pair) && pair.length >= 2
      && Number.isFinite(pair[0]) && Math.abs(pair[0]) <= 180
      && Number.isFinite(pair[1]) && Math.abs(pair[1]) <= 90;
  }

  const normalizeAddressPart = value => String(value ?? '').normalize('NFKC').replaceAll('臺', '台').replace(/[\s號]/g, '').replaceAll('之', '-');

  async function search(query, signal) {
    const text = query.trim().normalize('NFKC').replace(/\s+/g, ' ');
    checkTripSignal(signal);
    if (!text) return [];
    const key = text.toLocaleLowerCase();
    const cache = searchService.cache;
    if (cache.has(key)) return cache.get(key);

    // Photon matches Taiwanese street names and house numbers as separate terms.
    const addressMatch = text.match(/^(?:(?<city>[\p{Script=Han}]{2,3}?[縣市])\s*)?(?:(?<district>[\p{Script=Han}]{1,4}?[區鄉鎮市])\s*)?(?<street>.+?(?:大道|路|街|巷|弄)(?:[一二三四五六七八九十\d]+段)?(?:\s*\d+[巷弄])*)\s*(?<number>\d+(?:[-之]\d+)?)\s*號(?:.*)$/u)?.groups;
    const lookup = addressMatch ? [addressMatch.street, addressMatch.number, addressMatch.city].filter(Boolean).join(' ').replaceAll('臺', '台') : text;
    const url = new URL(geocoder);
    url.search = new URLSearchParams({
      q: lookup, lang: 'default', countrycode: 'TW', lat: '25.035', lon: '121.52',
      zoom: '8', location_bias_scale: '0.2', limit: '6',
    });
    const { data, ok } = await requestJSON(url, searchService, signal);
    if (!ok || !Array.isArray(data?.features)) {
      throw new Error('地點搜尋服務未能處理此查詢，請改用完整景點名稱或地址。');
    }
    const places = [];
    const ids = new Set();
    const labels = new Set();
    for (const feature of data.features) {
      const geometry = feature?.geometry;
      if (geometry?.type !== 'Point' || !isCoordinatePair(geometry.coordinates)) continue;
      const [lng, lat] = geometry.coordinates;
      const properties = feature.properties ?? {};
      const streetAddress = [properties.street, properties.housenumber].filter(Boolean).join(' ');
      const name = properties.name || streetAddress || properties.city || properties.district;
      if (!name) continue;
      const address = [...new Set([
        properties.state, properties.county, properties.city, properties.district,
        properties.locality, streetAddress,
      ].filter(value => value && value !== name))].join(' · ') || properties.country || '台灣';
      const id = properties.osm_type && properties.osm_id
        ? `${properties.osm_type}${properties.osm_id}`
        : `${lng},${lat},${name}`;
      const label = normalizeAddressPart(`${name}|${address}`);
      if (ids.has(id) || labels.has(label)) continue;
      ids.add(id);
      labels.add(label);
      const isSame = (a, b) => Boolean(a && b) && normalizeAddressPart(a) === normalizeAddressPart(b);
      const score = addressMatch
        ? 4 * Number(isSame(properties.street, addressMatch.street))
          + 8 * Number(isSame(properties.housenumber, addressMatch.number))
          + 2 * Number([properties.state, properties.city, properties.county].some(city => isSame(city, addressMatch.city)))
          + Number(isSame(properties.district, addressMatch.district))
        : 0;
      places.push({ place: { id, name, address, lat, lng }, score });
    }
    return setCache(cache, key, places.sort((a, b) => b.score - a.score).map(match => match.place));
  }

  async function route(points, mode, signal) {
    checkTripSignal(signal);
    if (points.length < 2) throw new Error('請至少選擇出發地和目的地。');
    if (mode !== 'driving' && mode !== 'walking') throw new Error('請選擇開車或步行。');
    if (points.some(point => !isCoordinatePair([point?.lng, point?.lat]))) {
      throw new Error('行程包含定位不完整的地點，請重新選取。');
    }
    const coords = points.map(({ lng, lat }) => `${lng.toFixed(6)},${lat.toFixed(6)}`).join(';');
    const profile = mode === 'walking' ? 'routed-foot' : 'routed-car';
    const key = `${profile}/${coords}`;
    const cache = routeService.cache;
    if (cache.has(key)) return cache.get(key);

    const url = new URL(`${router}/${profile}/route/v1/driving/${coords}`);
    url.search = new URLSearchParams({
      geometries: 'geojson', overview: 'full', steps: 'true', generate_hints: 'false',
      alternatives: points.length === 2 ? '2' : 'false',
      radiuses: points.map(() => mode === 'walking' ? '500' : '800').join(';'),
    });
    const [{ data, ok }, instructions] = await Promise.all([
      requestJSON(url, routeService, signal),
      import('./route-steps.js').catch(() => null),
    ]);
    checkTripSignal(signal);
    if (data?.code === 'NoRoute') return setCache(cache, key, []);
    if (data?.code === 'NoSegment') {
      const unmatched = new Set();
      for (const match of String(data.message ?? '').matchAll(/coordinates?\s+(\d+)/gi)) {
        unmatched.add(Number(match[1]));
      }
      const point = unmatched.size === 1 ? points[[...unmatched][0]] : null;
      const location = point?.name ? `「${point.name}」附近` : '其中一個地點附近';
      throw new Error(`${location}找不到可通行道路。請改選附近的道路或出入口。`);
    }
    if (!ok || data?.code !== 'Ok' || !Array.isArray(data.routes)) {
      throw new Error('路線查詢服務未能規劃此行程，請確認選取的地點後再試。');
    }
    const waypoints = (Array.isArray(data.waypoints) ? data.waypoints : []).map(waypoint => {
      if (!isCoordinatePair(waypoint?.location)) return null;
      const [lng, lat] = waypoint.location;
      return { lat, lng, distance: waypoint.distance, name: waypoint.name };
    });
    const validRoutes = data.routes.filter(item =>
      Number.isFinite(item?.distance) && Number.isFinite(item.duration)
      && item.geometry?.type === 'LineString' && Array.isArray(item.geometry.coordinates)
      && item.geometry.coordinates.length >= 2 && item.geometry.coordinates.every(isCoordinatePair)
      && Array.isArray(item.legs) && item.legs.length === points.length - 1
      && item.legs.every(leg => Number.isFinite(leg?.distance) && Number.isFinite(leg.duration)));
    if (data.routes.length && !validRoutes.length) throw new Error('路線查詢服務的回應資料不完整，請稍後再試。');
    return setCache(cache, key, validRoutes.map(item => ({
      distance: item.distance,
      duration: item.duration,
      path: item.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
      legs: item.legs.map(({ distance, duration }) => ({ distance, duration })),
      steps: instructions?.routeSteps(item) ?? [],
      waypoints,
    })));
  }

  return { search, route };
})();
const liveTraffic = (() => {
  const providers = { freeway: '國道', highway: '省道', taipei: '臺北市' };
  const maxSampleAge = 15 * 60_000;
  let catalogRequest;
  let pending;

  function loadCatalog() {
    if (!catalogRequest) catalogRequest = fetch('./route-traffic.json', { signal: AbortSignal.timeout(12000) })
      .then(response => {
        if (!response.ok) throw new Error('無法載入路段圖資。');
        return response.json();
      }).catch(error => { catalogRequest = undefined; throw error; });
    return catalogRequest;
  }

  function unpackPath(encoded) {
    const result = [];
    let offset = 0;
    let lat = 0;
    let lng = 0;
    function readDelta() {
      let result = 0;
      let shift = 0;
      let chunk;
      do {
        chunk = encoded.charCodeAt(offset++) - 63;
        result |= (chunk & 31) << shift;
        shift += 5;
      } while (chunk >= 32 && offset < encoded.length);
      return result & 1 ? ~(result >> 1) : result >> 1;
    }
    while (offset < encoded.length) {
      lat += readDelta();
      lng += readDelta();
      result.push([lat / 100000, lng / 100000]);
    }
    return result;
  }

  function regionalTraffic() {
    // Share only in-flight requests. The Worker handles freshness, throttling and shared caching.
    pending ??= backendApi.get('traffic?network=regional').finally(() => { pending = undefined; });
    return pending;
  }

  function sectionsFor(network, catalog, now) {
    const sections = [];
    for (const [id, speed, level, timestamp] of network.items) {
      if (!Number.isFinite(timestamp) || now - timestamp > maxSampleAge || timestamp > now + 120_000) continue;
      if (!Object.hasOwn(catalog, id)) continue;
      const [name, direction, encodedPaths] = catalog[id];
      sections.push({
        id, name, direction, speed, level,
        observedAt: new Date(timestamp).toISOString(), paths: encodedPaths.map(unpackPath),
      });
    }
    return sections;
  }

  function issue(network) {
    if (network?.status === 'stale') return '量測資料已過期，請稍後更新。';
    if (network?.failure?.upstreamStatus === 429) return 'TDX 查詢頻率受限，請稍後再試。';
    if (network?.failure?.code === 'tdx_refresh_pending') return '正在更新路況資料，請稍後再試。';
    return '暫時無法取得即時路況。';
  }

  async function load(includeTaipei) {
    const [catalog, response] = await Promise.all([loadCatalog(), regionalTraffic()]);
    const now = Date.now();
    const data = { feeds: [], errors: [] };
    for (const [key, name] of Object.entries(providers)) {
      if (key === 'taipei' && !includeTaipei) continue;
      const network = response.networks?.[key];
      if (!network || !['ok', 'empty'].includes(network.status) || !Array.isArray(network.items)) {
        data.errors.push({ name, message: name + issue(network) });
        continue;
      }
      const sections = sectionsFor(network, catalog[key], now);
      if (network.items.length && !sections.length) {
        data.errors.push({ name, message: name + '缺少可對應路段的最新觀測。' });
        continue;
      }
      data.feeds.push({ name, source: network.source, issuedAt: network.updatedAt, sections });
    }
    return data;
  }

  return { load };
})();
const liveRain = (() => {
  const warningFeed = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Warning/W-C0033-001.json';
  const districtWarningFeed = 'https://cwaopendata.s3.ap-northeast-1.amazonaws.com/Warning/W-C0033-003.cap';
  const countyBoundaryFeed = 'https://dwgis1.ncdr.nat.gov.tw/server/rest/services/MAP0751/Coastline2025/MapServer/33/query';
  const districtBoundaryFeed = 'https://dwgis1.ncdr.nat.gov.tw/server/rest/services/MAP0751/Coastline2025/MapServer/34/query';
  const source = '中央氣象署 W-C0033-001';
  const dataLifetime = 24 * 60 * 60 * 1000;
  const refreshInterval = 60 * 1000;
  const rainPhenomenon = /超大豪雨|大豪雨|豪雨|豪[（(]大[）)]雨|大雨/;
  const countyFeatures = new Map();
  const districtFeatures = new Map();
  let cachedSnapshot;
  let pending;

  function asArray(value) {
    return value == null || value === '' ? [] : Array.isArray(value) ? value : [value];
  }

  function normalizedArea(value) {
    return String(value ?? '').trim().replaceAll('台', '臺').replace(/\s/g, '');
  }

  function timeValue(value) {
    if (typeof value !== 'string') return NaN;
    const text = value.trim().replace(' ', 'T');
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(text)) return NaN;
    return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}+08:00`);
  }

  async function readData(url, format = 'json', timeout = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error('資料來源暫時無法使用。');
      return await response[format]();
    } finally {
      clearTimeout(timer);
    }
  }

  function countyAlerts(documentData, now) {
    const feed = documentData?.cwaopendata;
    const locations = feed?.dataset?.location;
    const distinctCounties = new Set(asArray(locations).map(item => normalizedArea(item?.locationName)));
    const issuedAt = timeValue(feed?.sent);
    if (!Array.isArray(locations) || distinctCounties.size !== 22 || distinctCounties.has('')
      || feed.status !== 'Actual' || (feed.scope && feed.scope !== 'Public') || !Number.isFinite(issuedAt)) {
      throw new Error('中央氣象署警特報資料不完整，目前無法確認。');
    }
    if (now - issuedAt > dataLifetime || issuedAt - now > 10 * 60 * 1000) {
      throw new Error('中央氣象署警特報資料時間異常或已超過 24 小時，目前無法確認。');
    }

    const alerts = new Map();
    for (const location of locations) {
      const county = normalizedArea(location.locationName);
      if (location.hazardConditions === undefined) {
        throw new Error('中央氣象署警特報缺少縣市資料，目前無法確認。');
      }
      for (const hazardGroup of asArray(location.hazardConditions?.hazards)) {
        if (!hazardGroup || typeof hazardGroup !== 'object' || !Object.keys(hazardGroup).length) continue;
        const summary = hazardGroup.info ?? {};
        const detailHazards = asArray(hazardGroup.hazard);
        const details = detailHazards.length ? detailHazards : [hazardGroup];
        for (const hazard of details) {
          const info = hazard?.info ?? {};
          const phenomenon = info.phenomena || summary.phenomena;
          if (typeof phenomenon !== 'string' || !phenomenon.trim()) {
            throw new Error('中央氣象署警特報缺少天氣現象，目前無法確認。');
          }
          const rain = phenomenon.match(rainPhenomenon);
          if (!rain || /解除/.test(phenomenon)) continue;
          const window = hazard?.validTime ?? hazardGroup.validTime ?? {};
          const from = timeValue(window.startTime);
          const to = timeValue(window.endTime);
          if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
            throw new Error('中央氣象署的降雨特報缺少有效時間，目前無法確認。');
          }
          if (now < from || now >= to) continue;
          const affected = asArray((info.affectedAreas ?? summary.affectedAreas)?.location)
            .map(item => normalizedArea(item?.locationName)).filter(Boolean);
          const areas = [...new Set(affected)];
          const explicitlyWhole = areas.length === 1 && (
            areas[0] === county || areas[0] === `${county}全區` || ['全區', '全縣', '全市'].includes(areas[0])
          );
          const area = explicitlyWhole || !areas.length ? county : `${county} · ${areas.join('、')}`;
          const name = `${rain[0]}${info.significance || summary.significance || '特報'}`;
          const id = `${location.geocode || county}/${name}/${from}/${area}`;
          alerts.set(id, {
            id, name, area, county, explicitlyWhole, feature: null, coverage: 'county',
            description: areas.length ? `氣象署公告影響範圍為${areas.join('、')}。`
              : '氣象署列有縣市特報，這筆資料未提供細部影響範圍。',
            from: new Date(from).toISOString(), to: new Date(to).toISOString(),
          });
        }
      }
    }
    return { issuedAt: new Date(issuedAt).toISOString(), alerts: [...alerts.values()] };
  }

  async function loadCountyFeatures(alerts) {
    const targets = [...new Set(alerts.map(alert => alert.county)
      .filter(county => !countyFeatures.has(county)))];
    if (!targets.length) return;
    const names = [...new Set(targets.flatMap(county => [county, county.replaceAll('臺', '台')]))];
    const values = names.map(name => `'${name.replaceAll("'", "''")}'`).join(',');
    const url = new URL(countyBoundaryFeed);
    url.search = new URLSearchParams({
      f: 'geojson', where: `CITYNAME2 IN (${values}) OR CITYNAME IN (${values})`,
      outFields: 'CITYNAME2,CITYNAME', outSR: '4326', maxAllowableOffset: '0.0005',
    });
    try {
      const data = await readData(url, 'json', 4000);
      for (const feature of asArray(data?.features)) {
        if (!['Polygon', 'MultiPolygon'].includes(feature?.geometry?.type)) continue;
        const county = normalizedArea(feature.properties?.CITYNAME2 ?? feature.properties?.CITYNAME);
        if (targets.includes(county)) {
          countyFeatures.set(county, feature);
        }
      }
    } catch {
      // A missing boundary does not prevent showing the official warning text.
    }
  }

  function xmlChildren(node, name) {
    return Array.from(node?.children ?? []).filter(child => child.localName.toLowerCase() === name);
  }

  function xmlText(node, name) {
    return xmlChildren(node, name)[0]?.textContent.trim() ?? '';
  }

  function capFeature(area, name) {
    const polygons = [];
    for (const polygon of xmlChildren(area, 'polygon')) {
      const points = polygon.textContent.trim().split(/\s+/).map(pair => {
        const [lat, lng] = pair.split(',').map(Number);
        return [lng, lat];
      });
      if (points.length < 3 || points.some(([lng, lat]) => !Number.isFinite(lng)
        || !Number.isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 90)) continue;
      const first = points[0];
      const last = points.at(-1);
      if (first[0] !== last[0] || first[1] !== last[1]) points.push(first);
      if (points.length >= 4) polygons.push([points]);
    }
    if (!polygons.length) return null;
    const geometry = polygons.length === 1 ? { type: 'Polygon', coordinates: polygons[0] }
      : { type: 'MultiPolygon', coordinates: polygons };
    return { type: 'Feature', geometry, properties: { name } };
  }

  async function loadDistrictFeatures(alerts) {
    const codes = [...new Set(alerts.filter(item => item.code && !item.feature)
      .map(item => item.code).filter(code => !districtFeatures.has(code)))];
    if (!codes.length) return;
    const requests = [];
    for (let index = 0; index < codes.length; index += 80) {
      const values = codes.slice(index, index + 80).map(code => `'${code}'`).join(',');
      const url = new URL(districtBoundaryFeed);
      url.search = new URLSearchParams({
        f: 'geojson', where: `nTown IN (${values})`,
        outFields: 'nTown,CITYNAME,TOWNNAME,COMPNAME2', outSR: '4326', maxAllowableOffset: '0.0005',
      });
      requests.push(readData(url, 'json', 4000));
    }
    for (const result of await Promise.allSettled(requests)) {
      if (result.status !== 'fulfilled') continue;
      for (const feature of asArray(result.value?.features)) {
        const code = String(feature?.properties?.nTown ?? '');
        if (codes.includes(code) && ['Polygon', 'MultiPolygon'].includes(feature.geometry?.type)) {
          districtFeatures.set(code, feature);
        }
      }
    }
  }

  function districtAlerts(raw, counties, now) {
    const doc = new DOMParser().parseFromString(raw, 'application/xml');
    const root = doc.documentElement;
    if (root?.localName !== 'alert' || xmlText(root, 'status') !== 'Actual'
      || xmlText(root, 'scope') !== 'Public' || !['Alert', 'Update'].includes(xmlText(root, 'msgtype'))) return [];
    const sent = timeValue(xmlText(root, 'sent'));
    if (!Number.isFinite(sent) || now - sent > dataLifetime || sent - now > 10 * 60 * 1000) return [];

    const areas = new Map();
    for (const info of xmlChildren(root, 'info')) {
      const language = xmlText(info, 'language');
      const name = xmlText(info, 'headline');
      if ((language && !language.toLowerCase().startsWith('zh')) || !rainPhenomenon.test(name) || /解除/.test(name)) continue;
      const from = timeValue(xmlText(info, 'effective') || xmlText(info, 'onset') || xmlText(root, 'sent'));
      const to = timeValue(xmlText(info, 'expires'));
      if (!Number.isFinite(from) || !Number.isFinite(to) || now < from || now >= to) continue;
      for (const region of xmlChildren(info, 'area')) {
        const area = normalizedArea(xmlText(region, 'areadesc'));
        const county = counties.find(item => area.startsWith(item));
        const feature = capFeature(region, area);
        if (!county || (area === county && !feature)) continue;
        const geocode = xmlChildren(region, 'geocode').find(item => /^Taiwan_Geocode_(103|113)$/.test(xmlText(item, 'valuename')));
        const value = xmlText(geocode, 'value');
        const id = `${xmlText(root, 'identifier')}/${area}/${from}`;
        areas.set(id, {
          id, name, area, county, coverage: 'district', feature,
          description: xmlText(info, 'description'),
          from: new Date(from).toISOString(), to: new Date(to).toISOString(),
          code: /^\d{7}$/.test(value) ? value : null,
        });
      }
    }
    return [...areas.values()];
  }

  async function loadDistrictAlerts(alerts, now) {
    const counties = [...new Set(alerts.filter(alert => !alert.explicitlyWhole).map(alert => alert.county))];
    if (!counties.length) return [];
    let details;
    try {
      const raw = await readData(districtWarningFeed, 'text', 4000);
      details = districtAlerts(raw, counties, now);
    } catch {
      return [];
    }
    await loadDistrictFeatures(details);
    return details.map(({ code, ...alert }) => {
      if (alert.feature) return { ...alert, geometrySource: '中央氣象署豪大雨特報 CAP' };
      const boundary = districtFeatures.get(code);
      const properties = boundary?.properties;
      const verifiedName = [properties?.COMPNAME2, `${properties?.CITYNAME ?? ''}${properties?.TOWNNAME ?? ''}`]
        .some(value => normalizedArea(value) === alert.area);
      return {
        ...alert, feature: verifiedName ? boundary : null,
        geometrySource: verifiedName ? '國家災害防救科技中心鄉鎮市區界線' : null,
      };
    });
  }

  async function fetchSnapshot() {
    let data;
    try {
      data = await readData(warningFeed);
    } catch {
      throw new Error('暫時無法取得中央氣象署警特報，請稍後重試。');
    }
    const now = Date.now();
    const { issuedAt, alerts } = countyAlerts(data, now);
    const [districts] = await Promise.all([loadDistrictAlerts(alerts, now), loadCountyFeatures(alerts)]);
    return {
      source: districts.length ? `${source}、W-C0033-003` : source,
      issuedAt, checkedAt: new Date(now).toISOString(),
      coverage: districts.length ? 'district' : 'county',
      alerts: [
        ...districts,
        ...alerts.map(({ explicitlyWhole, ...alert }) => {
          const feature = explicitlyWhole ? countyFeatures.get(alert.county) ?? null : null;
          return {
            ...alert, feature,
            geometrySource: feature ? '國家災害防救科技中心縣市界線' : null,
          };
        }),
      ].map(alert => ({
        ...alert,
        // County boundaries can narrow the text context, but do not delineate a partial warning.
        referenceFeature: alert.feature ? null : countyFeatures.get(alert.county) ?? null,
      })),
    };
  }

  async function load({ force = false } = {}) {
    const now = Date.now();
    if (force || !cachedSnapshot || now - timeValue(cachedSnapshot.checkedAt) >= refreshInterval) {
      if (!pending) {
        pending = fetchSnapshot().then(snapshot => {
          cachedSnapshot = snapshot;
        }).catch(error => {
          cachedSnapshot = null;
          throw error;
        }).finally(() => {
          pending = null;
        });
      }
      await pending;
    }
    return {
      ...cachedSnapshot,
      alerts: cachedSnapshot.alerts.filter(alert => timeValue(alert.to) > Date.now()),
    };
  }

  return { load };
})();
