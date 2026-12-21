const liveRouteOverlays = (() => {
  const types = ['traffic', 'camera', 'rain'];
  const titles = { traffic: '即時路況', camera: '道路影像', rain: '天氣警示' };
  const updateTime = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dateText = value => Number.isFinite(new Date(value).getTime()) && value ? updateTime.format(new Date(value)) : '時間未提供';
  const levels = { 1: ['順暢', '#138044'], 2: ['車流較多', '#edb900'], 3: ['壅塞', '#dc640e'], 4: ['嚴重壅塞', '#c02d39'], 5: ['極度壅塞', '#83143a'] };
  const scaleLat = 111320;
  const scaleLng = 102000;
  const cellSize = 750;
  const cameraRange = 600;
  const maxCameras = 12;
  const layers = {};
  const display = {};
  const data = {};
  const toggles = Object.fromEntries(types.map(kind => [kind, $(`map-${kind}-layer`)]));
  const areaEnabled = { traffic: false, camera: false, rain: false };
  const areaRequests = {};
  const areaStatus = {};
  const areaTimers = {};
  const cameraMarkers = new Map();
  let map;
  let areaRenderer;
  let currentPath;
  let corridor;
  let trafficMatcher;
  let cameraLoad;
  let generation = 0;
  let backendOverlay = false;

  const interpolate = (from, to, ratio) => [from[0] + (to[0] - from[0]) * ratio, from[1] + (to[1] - from[1]) * ratio];
  const project = ([lat, lng]) => [(lng - 121) * scaleLng, (lat - 24) * scaleLat];

  function routeIndex(path) {
    const points = path.map(project);
    const cells = new Map();
    const samples = [path[0]];
    const bounds = points.reduce((box, [x, y]) => ({
      left: Math.min(box.left, x), right: Math.max(box.right, x), bottom: Math.min(box.bottom, y), top: Math.max(box.top, y),
    }), { left: Infinity, right: -Infinity, bottom: Infinity, top: -Infinity });
    let progress = 0;
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1];
      const [endX, endY] = points[i];
      const dx = endX - x;
      const dy = endY - y;
      const length = Math.hypot(dx, dy);
      if (!length) continue;
      const segment = { x, y, dx, dy, length, progress };
      const steps = Math.ceil(length / 250);
      for (let step = 1; step <= steps; step++) samples.push(interpolate(path[i - 1], path[i], step / steps));
      const left = Math.floor(Math.min(x, endX) / cellSize);
      const right = Math.floor(Math.max(x, endX) / cellSize);
      const bottom = Math.floor(Math.min(y, endY) / cellSize);
      const top = Math.floor(Math.max(y, endY) / cellSize);
      for (let a = left; a <= right; a++) for (let b = bottom; b <= top; b++) {
        const key = `${a},${b}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(segment);
      }
      progress += length;
    }
    return { cells, samples, bounds };
  }

  function nearest(point, maxDistance) {
    const [x, y] = project(point);
    const { left, right, bottom, top } = corridor.bounds;
    if (x < left - maxDistance || x > right + maxDistance || y < bottom - maxDistance || y > top + maxDistance) return null;
    const xCell = Math.floor(x / cellSize);
    const yCell = Math.floor(y / cellSize);
    let best;
    for (let a = xCell - 1; a <= xCell + 1; a++) for (let b = yCell - 1; b <= yCell + 1; b++) {
      const segments = corridor.cells.get(`${a},${b}`);
      if (!segments) continue;
      for (const segment of segments) {
        const { dx, dy, length } = segment;
        const ratio = Math.max(0, Math.min(1, ((x - segment.x) * dx + (y - segment.y) * dy) / (length * length)));
        const distance = Math.hypot(x - segment.x - ratio * dx, y - segment.y - ratio * dy);
        if (distance <= maxDistance && (!best || distance < best.distance)) best = { distance, progress: segment.progress + ratio * length };
      }
    }
    return best;
  }

  function getTrafficMatcher() {
    if (!trafficMatcher) {
      const path = currentPath;
      trafficMatcher = import('./route-traffic-match.mjs?v=nav1')
        .then(({ createTrafficMatcher }) => createTrafficMatcher(path))
        .catch(() => {
          if (currentPath === path) trafficMatcher = undefined;
          throw new Error('無法載入路況比對程式，請重新整理後再試。');
        });
    }
    return trafficMatcher;
  }

  function ringContains(ring, x, y) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [aX, aY] = ring[i];
      const [bX, bY] = ring[j];
      if ((aY > y) !== (bY > y) && x < (bX - aX) * (y - aY) / (bY - aY) + aX) inside = !inside;
    }
    return inside;
  }

  function meetsArea(feature) {
    const geometry = feature?.geometry;
    if (!geometry) return false;
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
    return polygons.some(polygon => {
      const [outer, ...holes] = polygon;
      if (!outer?.length) return false;
      let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
      for (const [lng, lat] of outer) {
        west = Math.min(west, lng); east = Math.max(east, lng);
        south = Math.min(south, lat); north = Math.max(north, lat);
      }
      return corridor.samples.some(([lat, lng]) => lng >= west && lng <= east && lat >= south && lat <= north
        && ringContains(outer, lng, lat) && !holes.some(ring => ringContains(ring, lng, lat)));
    });
  }

  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  function popup(title, details) {
    const box = element('div');
    box.className = 'route-data-popup';
    box.append(element('strong', title), ...details.filter(Boolean).map(value => element('p', value)));
    return box;
  }

  function readCameraCatalog(catalog) {
    const cameras = [];
    for (const [key, id, name, lat, lng, prefix, suffix] of catalog.cameras) {
      const source = catalog.sources[key];
      const address = catalog.streamPrefixes[prefix] + suffix;
      if (!source || !Number.isFinite(lat) || !Number.isFinite(lng) || !URL.canParse(address)) continue;
      const url = new URL(address);
      if (url.protocol !== 'https:' || !url.hostname.endsWith('.gov.tw')) continue;
      cameras.push({ id, name, lat, lng, url: url.href, linkOnly: source.linkOnly === true, source });
    }
    return cameras;
  }

  function cameraPoints(cameras) {
    const matches = [];
    for (const camera of cameras) {
      const distance = nearest([camera.lat, camera.lng], cameraRange);
      if (!distance) continue;
      matches.push({ ...camera, ...distance });
    }
    matches.sort((a, b) => a.distance - b.distance);
    return { matches: matches.slice(0, maxCameras).sort((a, b) => a.progress - b.progress), total: matches.length };
  }

  function loadCameras() {
    if (!cameraLoad) cameraLoad = fetch('./route-cameras.json', { signal: AbortSignal.timeout(12000) })
      .then(response => {
        if (!response.ok) throw new Error('無法載入官方 CCTV 點位名錄。');
        return response.json();
      }).then(readCameraCatalog).catch(error => { cameraLoad = undefined; throw error; });
    return cameraLoad;
  }

  function listRows(kind, rows) {
    const list = $(`route-${kind}-list`);
    list.replaceChildren(...rows);
    list.hidden = rows.length === 0;
  }

  function setInfo(kind, summary, detail) {
    $(`route-${kind}-status`).textContent = `${titles[kind]} · ${summary}`;
    $(`route-${kind}-info`).textContent = detail;
  }

  function trafficResult({ feed, match }) {
    const segments = [];
    for (const group of feed.feeds) for (const section of group.sections) {
      const level = levels[section.level] ?? (Number.isFinite(section.speed) ? ['車速觀測', '#536572'] : null);
      if (!level) continue;
      const paths = match(section.paths);
      if (paths.length) segments.push({ ...section, paths, level, source: group.source });
    }
    const missing = feed.errors.map(issue => issue.name).join('、');
    const checked = feed.feeds.map(group => group.name).join('、');
    if (!feed.feeds.length) setInfo('traffic', '資料暫時無法查詢', feed.errors[0]?.message || '資料來源未回傳有效路況。可稍後更新或查看交通部 TDX。');
    else if (!feed.feeds.some(group => group.sections.some(section => section.level || Number.isFinite(section.speed)))) setInfo('traffic', '資料時間或狀態未確認', '來源目前沒有有效觀測，稍後可更新查詢。');
    else if (!segments.length) setInfo('traffic', '沿途未比對到路況', `已查詢${checked}公開回報。${missing ? `${missing}來源目前無法查詢。` : '沒有可與這條路線同向對齊的觀測。'}`);
    else {
      const newest = segments.reduce((best, section) => Math.max(best, Date.parse(section.observedAt) || 0), 0);
      setInfo('traffic', `${segments.length} 路段`, `最新量測 ${dateText(newest)}。${missing ? `${missing}來源未提供可用資料。` : ''}`);
    }
    return segments;
  }

  function rainResult(feed) {
    const now = Date.now();
    const preferred = feed.alerts.filter(alert => Date.parse(alert.from) <= now && Date.parse(alert.to) > now);
    const confirmed = preferred.filter(alert => alert.feature && regionalNav.intersects(currentPath, alert.feature));
    const nearby = preferred.filter(alert => !alert.feature && meetsArea(alert.referenceFeature));
    const unknown = preferred.filter(alert => !alert.feature && !alert.referenceFeature);
    const summary = confirmed.length ? `${confirmed.length} 則範圍交會` : nearby.length ? '沿途縣市有特報' : unknown.length ? '有特報待比對' : '查無沿途有效特報';
    setInfo('rain', summary, `僅比對目前的豪大雨特報，未涵蓋淹水及颱風警示。來源時間 ${dateText(feed.issuedAt)}。${nearby.length ? '部分地區適用，請確認官方影響範圍。' : unknown.length ? '部分特報缺少可比對的區域邊界。' : ''}`);
    listRows('rain', [...confirmed, ...nearby, ...unknown].map(alert => element('li', `${alert.name}｜${alert.area}（至 ${dateText(alert.to)}）${alert.feature ? '' : ' · 細部範圍請見公告'}`)));
    return confirmed;
  }

  function cameraResult(catalog) {
    const { matches, total } = cameraPoints(catalog);
    const coverage = total > maxCameras ? `列出最近的 ${maxCameras} 部。` : '';
    setInfo('camera', total ? `沿途附近 ${total} 部` : '沿途附近無點位', total
      ? `${coverage}放大地圖或點選下方路口查看影像。`
      : `距路線 ${cameraRange} 公尺內查無攝影機點位。`);
    return matches;
  }

  function cameraMarker(camera, layer) {
    let img;
    const marker = L.marker([camera.lat, camera.lng], {
      title: camera.name, alt: camera.name,
      icon: L.divIcon({ className: 'route-camera-pin', html: icon('video'), iconSize: [28, 28] }),
    }).addTo(layer).bindPopup(() => {
      const distance = Number.isFinite(camera.distance) ? ` · 距路線約 ${Math.round(camera.distance)} 公尺` : '';
      const box = popup(camera.name, [camera.source.name + distance]);
      if (!camera.linkOnly) {
        const image = element('img');
        img = image;
        image.alt = `${camera.name} 即時影像`;
        const fallback = element('p');
        fallback.setAttribute('role', 'status');
        image.addEventListener('error', () => { fallback.textContent = '這支攝影機暫時無法載入。'; image.hidden = true; });
        image.src = camera.url;
        box.append(image, fallback);
      }
      const direct = element('a', camera.linkOnly ? '在官方網站查看影像' : '開啟官方串流');
      direct.href = camera.url;
      direct.target = '_blank';
      direct.rel = 'noopener noreferrer';
      box.append(direct);
      return box;
    });
    marker.on('popupclose remove', () => img?.removeAttribute('src'));
    return marker;
  }

  // Keep existing markers so an open camera stream survives map panning.
  function updateCameras(focused) {
    const layer = layers.camera;
    if (!layer || !toggles.camera.checked || !display.camera?.length) return;
    const zoom = map.getZoom();
    const spacing = currentPath ? (zoom < 14 ? 72 : 42) : 76;
    const visible = new Set();
    const cells = new Map();
    const bounds = map.getBounds();
    function place(camera) {
      if (!bounds.contains([camera.lat, camera.lng])) return;
      const point = map.project([camera.lat, camera.lng], zoom);
      const col = Math.floor(point.x / spacing);
      const row = Math.floor(point.y / spacing);
      if (cells.has(`${col},${row}`)) return;
      for (let x = col - 1; x <= col + 1; x++) for (let y = row - 1; y <= row + 1; y++) {
        const other = cells.get(`${x},${y}`);
        if (other && point.distanceTo(other) < spacing * .8) return;
      }
      cells.set(`${col},${row}`, point);
      visible.add(camera);
    }
    if (focused) place(focused);
    for (const [camera, marker] of cameraMarkers) if (marker.isPopupOpen()) place(camera);
    for (const camera of display.camera) place(camera);
    for (const [camera, marker] of cameraMarkers) {
      if (!visible.has(camera)) {
        layer.removeLayer(marker);
        cameraMarkers.delete(camera);
      }
    }
    for (const camera of visible) {
      if (!cameraMarkers.has(camera)) cameraMarkers.set(camera, cameraMarker(camera, layer));
    }
    if (!currentPath) {
      areaStatus.camera = { text: visible.size ? `畫面顯示 ${visible.size} 部攝影機` : '此範圍查無攝影機' };
      updateAreaNotice();
    }
  }

  function cameraList(items) {
    listRows('camera', items.map(camera => {
      const button = element('button', camera.name);
      button.className = 'link-btn';
      button.type = 'button';
      button.addEventListener('click', () => {
        if (!map) return;
        toggles.camera.checked = true;
        if (!map.hasLayer(layers.camera)) layers.camera.addTo(map);
        map.setView([camera.lat, camera.lng], Math.max(map.getZoom(), 16), { animate: false });
        updateCameras(camera);
        cameraMarkers.get(camera)?.openPopup();
      });
      const item = element('li');
      item.append(button);
      return item;
    }));
  }

  function draw(kind) {
    const layer = layers[kind];
    if (!layer) return;
    layer.clearLayers();
    const items = display[kind] || [];
    if (kind === 'traffic' && (currentPath || !toggles.traffic.checked || !items.length)) {
      areaRenderer?.remove();
      areaRenderer = undefined;
    }
    if (kind === 'camera') {
      cameraMarkers.clear();
      if (currentPath) cameraList(items);
    }
    if (!toggles[kind].checked || !items.length) {
      layer.remove();
      return;
    }
    if (!map.hasLayer(layer)) layer.addTo(map);
    if (kind === 'camera') {
      updateCameras();
    } else if (kind === 'traffic') {
      const stroke = { pane: 'routeLiveTraffic', smoothFactor: 0, lineCap: 'butt', bubblingMouseEvents: false };
      if (!currentPath) stroke.renderer = areaRenderer ??= L.canvas({ pane: stroke.pane, padding: .25 });
      for (const item of items) {
        const [label, color] = item.level;
        const speed = Number.isFinite(item.speed) && item.speed >= 0 ? `時速 ${Math.round(item.speed)} 公里` : '';
        if (currentPath) L.polyline(item.paths, { ...stroke, color: '#fff', weight: 8, opacity: 1, interactive: false }).addTo(layer);
        L.polyline(item.paths, { ...stroke, color, weight: currentPath ? 6 : 4, opacity: currentPath ? 1 : .87 }).addTo(layer)
          .bindPopup(() => popup(item.name, [`${label}${speed ? ` · ${speed}` : ''}`, `${item.source} · ${dateText(item.observedAt)}`]));
      }
    } else {
      for (const item of items) {
        L.geoJSON(item.feature, { pane: 'routeRainWarnings', bubblingMouseEvents: false, style: { color: '#b76310', fillColor: '#f7a521', fillOpacity: .19, weight: 2, dashArray: '6 5' } }).addTo(layer)
          .bindPopup(() => popup(item.name, [item.area, `有效至 ${dateText(item.to)}`, item.description]));
      }
    }
  }

  function alertShapes(items) {
    return items.filter(alert => alert.geometry).map(alert => ({
      name: alert.title, area: (alert.areas ?? []).join('、'), to: alert.endsAt, description: alert.description,
      feature: { type: 'Feature', geometry: alert.geometry, properties: {} },
    }));
  }

  function incompleteAlerts(alerts) {
    const names = { rain: '豪雨', flood: '淹水', typhoon: '颱風' };
    return Object.entries(alerts.sources ?? {})
      .filter(([, value]) => value.partial || ['unavailable', 'stale'].includes(value.status))
      .map(([key]) => names[key]).filter(Boolean).join('、');
  }

  function updateAreaNotice() {
    const notice = $('area-notice');
    const statuses = currentPath ? [] : types.filter(kind => areaEnabled[kind]).map(kind => areaStatus[kind]).filter(Boolean);
    notice.hidden = !statuses.length;
    const text = statuses.map(status => status.text).join(' · ');
    if (notice.textContent !== text) notice.textContent = text;
    notice.dataset.state = statuses.some(status => status.warning) ? 'warning'
      : statuses.some(status => status.loading) ? 'loading' : 'ready';
    $('live-map-legend').hidden = !currentPath && !areaEnabled.traffic;
  }

  function areaTraffic({ traffic }) {
    if (traffic.status !== 'ok') {
      const reason = { stale: '已過期', empty: '暫無觀測' }[traffic.status] || '暫無法取得';
      areaStatus.traffic = { text: '臺北市路況' + reason, warning: true };
      return [];
    }
    const items = traffic.items.flatMap(item => {
      const level = levels[item.level] ?? (Number.isFinite(item.speed) ? ['車速觀測', '#536572'] : null);
      return level && item.paths?.length ? [{ ...item, level, source: traffic.source }] : [];
    });
    areaStatus.traffic = {
      text: items.length ? `臺北市路況 ${dateText(traffic.updatedAt)}` : '臺北市暫無可顯示的路況',
      warning: !items.length,
    };
    return items;
  }

  function areaWarnings({ alerts }) {
    const missing = incompleteAlerts(alerts);
    const items = alertShapes(alerts.items);
    const incomplete = missing || ['unavailable', 'stale'].includes(alerts.status);
    const parts = [];
    if (alerts.items.length) {
      parts.push(`臺北市 ${alerts.items.length} 則警示`);
      if (items.length < alerts.items.length) parts.push('部分警示缺少範圍');
    } else if (!incomplete) {
      parts.push('臺北市目前查無有效警示');
    }
    if (incomplete) parts.push(`${parts.length ? '' : '臺北市'}${missing || '警示'}資料不完整`);
    areaStatus.rain = { text: parts.join('，'), warning: Boolean(incomplete || alerts.items.length) };
    return items;
  }

  function cancelArea(kind) {
    clearTimeout(areaTimers[kind]);
    delete areaStatus[kind];
    delete areaRequests[kind];
  }

  async function loadArea(kind) {
    cancelArea(kind);
    if (currentPath) return;
    if (!areaEnabled[kind]) {
      display[kind] = [];
      draw(kind);
      updateAreaNotice();
      return;
    }
    areaStatus[kind] = { text: `${titles[kind]}載入中…`, loading: true };
    updateAreaNotice();
    const request = kind === 'camera' ? loadCameras() : backendApi.get(kind === 'traffic' ? 'traffic' : 'water-alerts');
    areaRequests[kind] = request;
    try {
      const result = await request;
      if (areaRequests[kind] !== request || currentPath) return;
      if (kind === 'traffic') display.traffic = areaTraffic(result);
      else if (kind === 'rain') display.rain = areaWarnings(result);
      else {
        display.camera = result;
        if (!result.length) areaStatus.camera = { text: '暫無攝影機點位', warning: true };
      }
    } catch {
      if (areaRequests[kind] !== request || currentPath) return;
      display[kind] = [];
      areaStatus[kind] = { text: `${titles[kind]}暫無法取得`, warning: true };
    }
    delete areaRequests[kind];
    draw(kind);
    updateAreaNotice();
    if (kind !== 'camera') areaTimers[kind] = setTimeout(() => loadArea(kind), 2 * 60_000);
  }

  const sources = {
    traffic: [async () => {
      const { left, right, bottom, top } = corridor.bounds;
      // Skip the Taipei request when the route is outside the city's approximate bounds.
      const [west, south] = project([24.95, 121.44]);
      const [east, north] = project([25.22, 121.68]);
      const [feed, match] = await Promise.all([
        liveTraffic.load(right >= west && left <= east && top >= south && bottom <= north), getTrafficMatcher(),
      ]);
      return { feed, match };
    }, trafficResult],
    camera: [loadCameras, cameraResult],
    rain: [() => liveRain.load(), rainResult],
  };

  async function refresh(snapshot) {
    if (backendOverlay) {
      $('live-trip-form').requestSubmit();
      return;
    }
    if (!corridor) return;
    const now = ++generation;
    $('route-layer-refresh').disabled = true;
    await Promise.allSettled(types.map(async kind => {
      setInfo(kind, '查詢中…', '正在比對目前路線。');
      const [fetchFeed, match] = sources[kind];
      try {
        const result = kind === 'traffic' && snapshot?.traffic
          ? { feed: snapshot.traffic, match: await getTrafficMatcher() }
          : kind === 'rain' && snapshot?.rain ? snapshot.rain : await fetchFeed();
        if (now !== generation) return;
        data[kind] = result;
        display[kind] = match(result);
      } catch (error) {
        if (now !== generation) return;
        delete data[kind];
        display[kind] = [];
        setInfo(kind, '暫時無法確認', error.message || '資料暫時無法取得。');
        if (kind === 'rain') listRows(kind, []);
      }
      draw(kind);
    }));
    if (now === generation) $('route-layer-refresh').disabled = false;
  }

  async function showBackendOverlays(route, plan, currentGeneration) {
    const { sources } = plan;
    const sourceState = { unavailable: '資料暫時無法取得', stale: '資料已過期', empty: '查無資料' };
    let match = paths => paths;
    if (route.traffic.length && !route.trafficAligned) match = await getTrafficMatcher().catch(() => () => []);
    if (currentGeneration !== generation) return;
    display.traffic = (route.blocked ? [] : route.traffic).flatMap(item => {
      const paths = match(item.paths);
      const level = levels[item.level] ?? (Number.isFinite(item.speed) ? ['車速觀測', '#536572'] : null);
      return paths.length && level ? [{ ...item, paths, level, source: sources.traffic.source }] : [];
    });
    const coverage = route.blocked ? '路線需避開' : plan.mode === 'walking' ? '步行路線'
      : sourceState[sources.traffic.status] || (display.traffic.length ? `${display.traffic.length} 路段` : '沿途未比對到路況');
    const events = ['stale', 'unavailable'].includes(sources.incidents.status) ? '事件待確認' : route.incidents.length + ' 則事件';
    setInfo('traffic', coverage + ' · ' + events,
      (sourceState[sources.traffic.status] ?? '車流量測時間 ' + dateText(sources.traffic.updatedAt))
      + '。道路事件' + (sourceState[sources.incidents.status] ?? '已比對') + '。');
    listRows('traffic', route.incidents.map(item => element('li',
      (item.mustAvoid ? '需避開 · ' : '') + item.title)));
    display.camera = route.cameras.map(item => ({
      ...item, distance: item.distanceM, source: { name: item.source },
    }));
    setInfo('camera', '沿途附近 ' + route.cameras.length + ' 部', route.cameras.length
      ? '列出距路線 600 公尺內最近的攝影機。放大地圖或點選下方路口查看影像。'
      : '距路線 600 公尺內查無攝影機點位。');
    display.rain = alertShapes(route.alerts);
    const partial = incompleteAlerts(sources.alerts);
    const warningStatus = route.alerts.length ? route.alerts.length + ' 則沿途警示' + (partial ? '，資料不完整' : '')
      : partial ? '部分資料待確認' : ['unavailable', 'stale'].includes(sources.alerts.status) ? sourceState[sources.alerts.status] : '查無沿途警示';
    setInfo('rain', warningStatus, '比對出發時間 ' + dateText(plan.departureAt) + '。'
      + (partial ? partial + '資料暫無法完整確認。' : '依官方已發布的警示及適用範圍比對。'));
    listRows('rain', route.alerts.map(item => element('li',
      item.title + ' · ' + item.source + ' · 有效至 ' + dateText(item.endsAt))));
    for (const kind of types) draw(kind);
  }

  function select(path, route, plan, snapshot) {
    if ((!currentPath && !path) || (currentPath === path && !route && !snapshot)) return;
    const startingRoute = path && !currentPath;
    if (currentPath !== path) trafficMatcher = undefined;
    currentPath = path;
    corridor = path ? routeIndex(path) : null;
    backendOverlay = Boolean(route && plan);

    $('route-feed-summary').hidden = !path;
    $('route-layer-refresh').disabled = false;
    ++generation;
    for (const kind of types) {
      cancelArea(kind);
      if (startingRoute) toggles[kind].checked = true;
      if (!path) toggles[kind].checked = areaEnabled[kind];
      delete data[kind];
      display[kind] = [];
      listRows(kind, []);
      setInfo(kind, path ? '查詢中…' : '尚未規劃', '');
      draw(kind);
    }
    updateAreaNotice();
    if (backendOverlay) showBackendOverlays(route, plan, generation);
    else if (path) refresh(snapshot);
    else for (const kind of types) if (areaEnabled[kind]) loadArea(kind);
  }

  $('route-layer-refresh').addEventListener('click', () => {
    if (window.tripNavigation?.active) window.tripNavigation.refresh();
    else if (currentPath) $('live-trip-form').requestSubmit();
    else refresh();
  });
  for (const kind of types) {
    toggles[kind].checked = false;
    toggles[kind].addEventListener('change', () => {
      if (currentPath) draw(kind);
      else {
        areaEnabled[kind] = toggles[kind].checked;
        loadArea(kind);
      }
    });
  }

  function attach(instance) {
    map = instance;
    map.createPane('routeRainWarnings').style.zIndex = '390';
    map.createPane('routeLiveTraffic').style.zIndex = '410';
    for (const kind of types) layers[kind] = L.layerGroup();
    map.on('moveend resize', () => updateCameras());
    map.once('unload', () => {
      ++generation;
      for (const kind of types) cancelArea(kind);
      cameraMarkers.clear();
    });
    for (const kind of types) draw(kind);
  }

  function redraw() {
    if (corridor && data.rain && !backendOverlay) {
      display.rain = rainResult(data.rain);
      draw('rain');
    }
  }

  return { select, attach, redraw };
})();
