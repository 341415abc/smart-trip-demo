'use strict';

const fields = [];
const smallScreen = matchMedia('(max-width: 800px)');
const planner = $('planner');
const main = $('live-map-mode');
const fieldBox = $('live-fields');
const formStatus = $('live-form-status');
let regionalPlan;
const savedPlacesKey = 'smart-trip.saved-places.v1';
const savedPlaceName = $('saved-place-name');
const savedPlaceAddress = $('saved-place-address');
const savedPlaceStatus = $('saved-place-status');
const sentenceInput = $('trip-sentence');
const sentenceStatus = $('trip-sentence-status');
const parseButton = $('parse-trip-sentence');
const geminiParseButton = $('parse-trip-gemini');
const departureInput = $('trip-departure');
const departureSuggestion = $('live-departure-suggestion');
const taipeiDate = value => new Date(new Date(value).getTime() + 8 * 3600000).toISOString().slice(0, 16);
const taipeiDisplay = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const savedRecentKey = 'smart-trip.history.v1';
const locations = [
  { id: '101', name: '台北 101', address: '臺北市信義區信義路五段 7 號', lat: 25.03398, lng: 121.56448, icon: 'tower', color: '#3564e8', aliases: ['101','台北101大樓'] },
  { id: 'memorial', name: '中正紀念堂', address: '臺北市中正區中山南路 21 號', lat: 25.03464, lng: 121.52183, icon: 'building', color: '#8a5ada', aliases: ['國立中正紀念堂'] },
  { id: 'shilin', name: '士林夜市', address: '臺北市士林區基河路 101 號', lat: 25.0879, lng: 121.52403, icon: 'shop', color: '#ed8840' },
  { id: 'daan', name: '大安森林公園', address: '臺北市大安區新生南路二段 1 號', lat: 25.03258, lng: 121.53484, icon: 'tree', color: '#1a9f72' },
  { id: 'longshan', name: '艋舺龍山寺', address: '臺北市萬華區廣州街 211 號', lat: 25.03681, lng: 121.49985, icon: 'building', color: '#db5a5a', aliases: ['龍山寺'] },
  { id: 'songshan', name: '松山文創園區', address: '臺北市信義區光復南路 133 號', lat: 25.04422, lng: 121.56051, icon: 'building', color: '#9757cd', aliases: ['松菸','松山文創'] },
];
const shortcuts = [
  ...locations,
  { name: '臺北車站', address: '臺北市中正區北平西路 3 號', lat: 25.04776, lng: 121.51705, icon: 'train', color: '#2775cf', aliases: ['北車','台北火車站'] },
  { name: '西門町', address: '臺北市萬華區漢中街', lat: 25.04398, lng: 121.5073, icon: 'shop', color: '#d95c89' },
  { name: '淡水老街', address: '新北市淡水區中正路', lat: 25.16954, lng: 121.44325, icon: 'shop', color: '#c35a46' },
  { name: '板橋車站', address: '新北市板橋區縣民大道二段 7 號', lat: 25.01401, lng: 121.46354, icon: 'train', color: '#2775cf', aliases: ['板橋火車站'] },
  { name: '大稻埕碼頭', address: '臺北市大同區民生西路底', lat: 25.05665, lng: 121.50764, icon: 'pin', color: '#108eaa' },
  { name: '國立故宮博物院', address: '臺北市士林區至善路二段 221 號', lat: 25.1022, lng: 121.5485, icon: 'building', color: '#8d60c2', aliases: ['故宮','故宮博物院'] },
];
let mode = 'driving';
let editingPlace = null;
let savedPlaces = loadSavedPlaces();
let parseController;
let routeController;
let activeField;
let nextId = 0;
let departure = '';
let returnToLine = false;
let routes = [];
let chosen = 0;
let backendPlan;
let lastComparisonAt = 0;
let resultScope = '';
let map;
let mapLayers;
let highlights;
let gpsMarker;
let gpsRequest = 0;

function node(tag, content, className) {
  const item = document.createElement(tag);
  if (content) item.textContent = content;
  if (className) item.className = className;
  return item;
}

function action(label, listener, className) {
  const button = node('button', label, className);
  button.type = 'button';
  button.addEventListener('click', listener);
  return button;
}

function placeCopy(name, description) {
  const wrap = node('span', '', 'location-copy');
  wrap.append(node('strong', name), node('small', description));
  return wrap;
}

function openDialog(id) {
  if (id === 'departure') returnToLine = $('line-dialog').open;
  document.querySelector('dialog[open]')?.close();
  if (id === 'history') showRecent();
  if (id === 'departure') {
    departureLimits();
    departureInput.value = departure || taipeiDate(Date.now() + 30 * 60000);
    setStatus($('time-error'));
  }
  if (id === 'weather-dialog') updateWarnings();
  if (id === 'help') showCredits();
  $(id).showModal();
}

function togglePanel(size = 'normal') {
  const collapsed = size === 'compact';
  main.classList.toggle('compact', smallScreen.matches && collapsed);
  main.classList.toggle('expanded', smallScreen.matches && size === 'expanded');
  planner.classList.toggle('folded', !smallScreen.matches && collapsed);
  $('planner-body').inert = !smallScreen.matches && collapsed;
  for (const id of ['sheet-grip', 'collapse']) {
    $(id).setAttribute('aria-expanded', String(!collapsed));
    $(id).setAttribute('aria-label', collapsed ? '展開行程面板' : '收合行程面板');
  }
  if (collapsed) $('planner-body').scrollTop = 0;
  requestAnimationFrame(() => {
    map?.invalidateSize({pan: false});
    if (map && !map._popup && routes.length && size !== 'expanded' && !window.tripNavigation?.active) fitTrip();
  });
}

function openPlanner() {
  togglePanel();
  $('planner-body').scrollTop = 0;
}

function configureLayout() {
  for (const dialog of document.querySelectorAll('dialog')) {
    const close = action('', () => dialog.close(), 'dismiss icon-button');
    close.innerHTML = icon('close');
    close.setAttribute('aria-label', '關閉');
    dialog.append(close);
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
    });
  }
  for (const button of document.querySelectorAll('[data-dialog]')) {
    button.addEventListener('click', () => openDialog(button.dataset.dialog));
  }
  $('nav-plan').addEventListener('click', editTrip);
  $('collapse').addEventListener('click', () => togglePanel(planner.classList.contains('folded') ? 'normal' : 'compact'));
  const grip = $('sheet-grip');
  let startY = 0;
  let swiped = false;
  grip.addEventListener('pointerdown', event => {
    grip.setPointerCapture(event.pointerId);
    startY = event.clientY;
    swiped = false;
  });
  grip.addEventListener('pointerup', event => {
    const delta = event.clientY - startY;
    if (Math.abs(delta) < 25) return;
    swiped = true;
    if (delta > 0) togglePanel(main.classList.contains('expanded') ? 'normal' : 'compact');
    else togglePanel(main.classList.contains('compact') ? 'normal' : 'expanded');
  });
  grip.addEventListener('click', event => {
    if (!swiped || event.detail === 0) togglePanel(main.classList.contains('compact') ? 'normal' : 'compact');
    swiped = false;
  });
  smallScreen.addEventListener('change', () => { openPlanner(); requestAnimationFrame(fitTrip); });
  $('route-camera-list').addEventListener('click', event => {
    if (smallScreen.matches && event.target.closest('button')) {
      if (window.tripNavigation?.active) { window.tripNavigation.unfollow(); window.tripNavigation.details(false); }
      else togglePanel('compact');
    }
  });
}

function departureLimits() {
  departureInput.min = taipeiDate(Date.now());
  departureInput.max = taipeiDate(Date.now() + 86400000);
}

function setDeparture(value) {
  departure = value;
  $('departure-text').textContent = value ? taipeiDisplay.format(new Date(value + ':00+08:00')) : '現在出發';
  resetRoute();
}

function selectMode(next) {
  mode = next;
  document.querySelectorAll('[data-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.mode === mode)));
}

function renderQuick() {
  const more = $('more-places').getAttribute('aria-expanded') === 'true';
  $('more-places').innerHTML = (more ? '收合' : '查看全部') + icon(more ? 'down' : 'right');
  $('quick-list').replaceChildren(...locations.slice(0, more ? locations.length : 4).map(place => {
    const button = action('', () => {
      const field = activeField && fields.includes(activeField) && !activeField.selection ? activeField
        : fields.at(-1).selection ? fields.find(item => !item.selection) || fields.at(-1) : fields.at(-1);
      choosePlace(field, place);
      openPlanner();
    }, 'quick-place');
    const image = new Image();
    image.src = './images/' + place.id + '.jpg';
    image.alt = '';
    button.append(image, placeCopy(place.name, place.address));
    button.insertAdjacentHTML('beforeend', icon('right'));
    return button;
  }));
}

function readRecent() {
  try {
    const recent = JSON.parse(sessionStorage.getItem(savedRecentKey));
    return Array.isArray(recent) ? recent.filter(item => ['driving','walking'].includes(item?.mode)
      && Array.isArray(item.points) && item.points.length >= 2 && item.points.length <= 5
      && item.points.every(p => typeof p?.name === 'string' && Number.isFinite(p.lat) && Number.isFinite(p.lng))) : [];
  } catch { return []; }
}

function remember(points) {
  const stops = points.map(({ name, lat, lng, localAlias }) => ({ name, lat, lng, localAlias }));
  const key = JSON.stringify([mode, stops]);
  const entries = [{ mode, points: stops, key }, ...readRecent().filter(item => item.key !== key)];
  try { sessionStorage.setItem(savedRecentKey, JSON.stringify(entries.slice(0, 8))); } catch { /* Session storage is optional. */ }
}

function showRecent() {
  const recent = readRecent();
  $('clear-history').hidden = !recent.length;
  $('recent-list').replaceChildren(...recent.map(item => {
    const button = action('', () => {
      $('history').close();
      selectMode(item.mode);
      setDeparture('');
      replaceFields(item.points);
      openPlanner();
      $('live-trip-form').requestSubmit();
    }, 'recent');
    button.innerHTML = icon(item.mode === 'walking' ? 'walk' : 'car');
    button.append(placeCopy(item.points.map(place => place.name).join(' → '), item.mode === 'walking' ? '步行' : '開車'));
    return button;
  }));
  if (!recent.length) $('recent-list').append(node('p', '完成第一次路線規劃後，就能在這裡快速重查。'));
}

async function showCredits() {
  if ($('credits').childElementCount) return;
  try {
    const response = await fetch('./images/credits.json');
    const credits = await response.json();
    $('credits').replaceChildren(...credits.map(item => {
      const credit = node('p');
      const photo = node('a', item.name);
      photo.href = item.source;
      const license = node('a', item.license);
      license.href = item.licenseUrl;
      credit.append(photo, ' · ' + item.author + (item.architect ? ' · 建築設計 ' + item.architect : '') + ' · ', license);
      return credit;
    }));
    $('credits').prepend(node('p', 'Wikimedia Commons 地標照片，依版面裁切顯示。'));
  } catch { $('credits').textContent = '請稍後重新開啟查看影像出處。'; }
}

async function updateWeather() {
  const button = $('weather');
  try {
    const response = await fetch('https://api.open-meteo.com/v1/forecast?latitude=25.04&longitude=121.53&current=temperature_2m,weather_code,is_day&timezone=Asia%2FTaipei', { signal: AbortSignal.timeout(7000) });
    const {current} = await response.json();
    if (!Number.isFinite(current?.temperature_2m) || !Number.isFinite(current?.weather_code)) throw new Error();
    const code = current.weather_code;
    const condition = code === 0 ? '晴朗' : code < 3 ? '多雲' : code === 3 ? '陰天' : code < 50 ? '有霧' : code >= 95 ? '雷雨' : '降水';
    const glyph = code >= 50 ? 'rain' : code >= 3 || !current.is_day ? 'cloud' : code === 0 ? 'sun' : 'partly';
    const temperature = Math.round(current.temperature_2m) + '°C';
    button.innerHTML = icon(glyph) + '<span>臺北市 <strong>' + temperature + '</strong></span>';
    button.setAttribute('aria-label', '臺北市天氣，' + condition + temperature);
    $('weather-detail').textContent = condition + '，' + temperature + ' · ' + current.time.replace('T', ' ') + '，Open-Meteo 估計';
  } catch {
    button.innerHTML = icon('cloud') + '<span>臺北市天氣</span>';
    button.setAttribute('aria-label', '臺北市天氣');
    $('weather-detail').textContent = '目前氣溫無法取得，可查看中央氣象署預報。';
  }
}

async function updateWarnings() {
  $('weather-alerts').textContent = '正在比對臺北市警示…';
  try {
    const {alerts} = await backendApi.get('water-alerts');
    const partial = [alerts, ...Object.values(alerts.sources ?? {})].some(item => ['stale','unavailable'].includes(item.status));
    const messages = [...new Set(alerts.items.map(item => item.title))];
    if (partial) messages.push('部分警示資料未能更新，請查看官方公告。');
    $('weather-alerts').textContent = messages.join(' · ') || '臺北市目前查無有效警示。';
  } catch { $('weather-alerts').textContent = '警示資料暫時無法確認，請查看官方公告。'; }
}

function setStatus(element, message = '', isError = false) {
  element.textContent = message;
  element.classList.toggle('error', isError);
  element.hidden = !message;
}

function placeKey(value) {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').replaceAll('臺', '台').toLowerCase();
}

function loadSavedPlaces() {
  try {
    const data = JSON.parse(localStorage.getItem(savedPlacesKey));
    if (Array.isArray(data)) return data.filter(place => typeof place?.name === 'string' && place.name.trim()
      && place.name.length <= 32 && typeof place.address === 'string' && place.address.trim() && place.address.length <= 160);
  } catch { /* Storage may be disabled or cleared. */ }
  return [];
}

function savedPlaceAliases() {
  const aliases = new Map(savedPlaces.map(place => [placeKey(place.name), place]));
  const homeNames = ['住家', '家裡', '家', '我家', '我的家', '我的住家'];
  const home = homeNames.map(name => aliases.get(name)).find(Boolean);
  if (home) for (const name of homeNames) if (!aliases.has(name)) aliases.set(name, home);
  for (const [name, place] of [...aliases]) {
    const personalName = '我的' + name;
    if (!aliases.has(personalName)) aliases.set(personalName, place);
  }
  return aliases;
}

function clearSavedPlaceEditor() {
  editingPlace = null;
  savedPlaceName.value = savedPlaceAddress.value = '';
  $('saved-place-save').textContent = '儲存常用地點';
  $('saved-place-cancel').hidden = true;
}

function renderSavedPlaces() {
  $('saved-place-list').replaceChildren(...savedPlaces.map(place => {
    const key = placeKey(place.name);
    const row = document.createElement('li');
    const details = action('', () => {
      $('saved').close();
      const field = fields.includes(activeField) ? activeField : fields.at(-1);
      useSaved(place, field);
    });
    const title = document.createElement('strong');
    const address = document.createElement('small');
    title.textContent = place.name;
    address.textContent = place.address;
    details.append(title, address);
    const actions = document.createElement('div');
    actions.className = 'saved-place-actions';
    for (const label of ['編輯', '刪除']) {
      const button = document.createElement('button');
      button.className = 'link-btn';
      button.type = 'button';
      button.textContent = label;
      button.setAttribute('aria-label', label + place.name);
      button.addEventListener('click', () => {
        if (label === '編輯') {
          editingPlace = key;
          savedPlaceName.value = place.name;
          savedPlaceAddress.value = place.address;
          $('saved-place-save').textContent = '儲存修改';
          $('saved-place-cancel').hidden = false;
          setStatus(savedPlaceStatus);
          savedPlaceName.focus();
        } else if (persistSavedPlaces(loadSavedPlaces().filter(item => placeKey(item.name) !== key))) {
          if (editingPlace === key) clearSavedPlaceEditor();
          setStatus(savedPlaceStatus, `已刪除「${place.name}」。`);
        }
      });
      actions.append(button);
    }
    row.append(details, actions);
    return row;
  }));
}

function persistSavedPlaces(places) {
  try {
    localStorage.setItem(savedPlacesKey, JSON.stringify(places));
  } catch {
    setStatus(savedPlaceStatus, '這個瀏覽器目前無法儲存常用地點。', true);
    return false;
  }
  savedPlaces = places;
  cancelSentenceImport();
  renderSavedPlaces();
  return true;
}

function savePlace() {
  const name = savedPlaceName.value.trim();
  const address = savedPlaceAddress.value.trim();
  if (!name || name.length > 32 || !address || address.length > 160) {
    setStatus(savedPlaceStatus, '請填寫名稱和地址。名稱最多 32 字，地址最多 160 字。', true);
    return;
  }
  const places = loadSavedPlaces();
  const key = placeKey(name);
  if (key !== editingPlace && places.some(place => placeKey(place.name) === key)) {
    setStatus(savedPlaceStatus, '這個名稱已經存在，可以點原地點的「編輯」。', true);
    return;
  }
  const index = places.findIndex(place => placeKey(place.name) === editingPlace);
  places.splice(index < 0 ? places.length : index, index < 0 ? 0 : 1, { name, address });
  if (persistSavedPlaces(places)) {
    clearSavedPlaceEditor();
    setStatus(savedPlaceStatus, `已儲存「${name}」。`);
  }
}

function answerSavedPlace(sentence, aliases) {
  const text = placeKey(sentence).replace(/[?!。]+$/u, '').trim();
  const question = /^(?:請問\s*|查一下\s*|告訴我\s*)?(.+?)\s*(?:的?地址(?:是什麼|在哪(?:裡|兒)?|是啥)?|在哪(?:裡|兒)?)$/u.exec(text);
  const name = question?.[1]?.trim() ?? text;
  const place = aliases.get(name);
  if (place) return `${place.name}的地址是 ${place.address}`;
  if (question && /^(?:我的|我家$|家裡$|住家$|學校$|宿舍$)/u.test(name) && !/從|去哪|路線/u.test(name)) {
    return '這個地點還沒儲存。可以先到「常用地點」新增名稱和地址。';
  }
  return '';
}

function isReturnHome(sentence) {
  return /(?:返回|回)(?:到|去)?\s*["「『]?\s*(?:我的)?(?:我家|住家|家裡|家)(?=\s*(?:["」』。,，、!?]|怎麼走|要多久|$))/u.test(placeKey(sentence));
}

function maskSavedPlaces(sentence, aliases) {
  const tokens = new Map();
  if (!aliases.size) return { sentence, tokens };
  const text = sentence.normalize('NFKC').replace(/\s+/gu, ' ');
  const compact = value => placeKey(value).replaceAll(' ', '');
  const original = compact(text);
  const addresses = new Map(savedPlaces.map(place => [compact(place.address), place]));
  const pattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('台', '[台臺]');
  const terms = [
    ...[...addresses.keys()].map(value => ({ value, regex: [...value].map(pattern).join('\\s*') })),
    ...[...aliases.keys()].map(value => ({ value, regex: pattern(value) })),
  ].sort((a, b) => b.value.length - a.value.length);
  const matcher = new RegExp(terms.map(term => term.regex).join('|'), 'giu');
  let sequence = 0;
  const masked = text.replace(matcher, (match, offset) => {
    const address = addresses.get(compact(match));
    const alias = aliases.get(placeKey(match));
    const startsPlace = /(?:^|[\s,，、。!?"「『→]|從|由|到|去|回|經|往|在|和|跟|與|路過|抵達|改成|換成|改為|換到|選|經過|導航)$/u;
    const endsPlace = /^(?:$|[\s,，、。!?"」』→]|到|去|回|和|跟|與|出發|前往|經過|再|然後|接著|之後|最後|騎|開車|步行|走路|集合|附近|的|怎麼走|要多久|吧|好了|就好|謝謝)/u;
    if (!address && !(alias && startsPlace.test(text.slice(0, offset)) && endsPlace.test(text.slice(offset + match.length)))) return match;
    let token;
    do { token = `Z${++sequence}X`; } while (original.includes(placeKey(token)));
    tokens.set(placeKey(token), { place: address ?? alias, original: match });
    return token;
  });
  return { sentence: tokens.size ? masked : sentence, tokens };
}

function restoreSavedPlace(value, tokens) {
  const key = placeKey(value).replace(/^我的/u, '').replace(/^["「『]|["」』]$/gu, '').replaceAll(' ', '').replace(/^地點/u, '');
  const direct = tokens.get(key);
  return direct?.place.name ?? value.replace(/(?:地點\s*)?\bZ\s*\d+\s*X\b/giu,
    token => tokens.get(placeKey(token).replaceAll(' ', '').replace(/^地點/u, ''))?.original ?? token);
}

function completeSavedPlaceRoute(places, tokens) {
  const matches = places.map(place => Array.from(placeKey(place).matchAll(/\bz\s*\d+\s*x\b/gu),
    ([token]) => token.replaceAll(' ', '')).filter(key => tokens.has(key)));
  return matches.every(place => place.length <= 1) && matches.flat().join(',') === [...tokens.keys()].join(',');
}




const durationText = seconds => {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;
  return hours ? `${hours} 小時${remaining ? ` ${remaining} 分鐘` : ''}` : `${minutes} 分鐘`;
};
const distanceText = meters => meters < 1000 ? `${Math.round(meters)} 公尺` : `${(meters / 1000).toFixed(1)} 公里`;



function cancelSearch(field) {
  clearTimeout(field.timer);
  field.controller?.abort();
  field.results.hidden = true;
  field.results.replaceChildren();
  field.input.setAttribute('aria-expanded', 'false');
  field.input.removeAttribute('aria-activedescendant');
  field.index = -1;
  setStatus(field.status);
}

function stopLabel(index) {
  if (!index) return '出發地';
  return index === fields.length - 1 ? '目的地' : '途經點 ' + index;
}

function updateFields() {
  fields.forEach((field, index) => {
    const label = stopLabel(index);
    field.label.textContent = label;
    field.input.placeholder = index === 0 ? '輸入出發地' : '輸入' + label;
    field.clear.hidden = !field.input.value;
    field.clear.setAttribute('aria-label', '清除' + label);
    field.gps.hidden = index !== 0 || !!field.input.value;
    field.remove.hidden = !index || index === fields.length - 1;
    field.remove.setAttribute('aria-label', '移除' + label);
    field.marker.innerHTML = index === fields.length - 1 ? icon('pin') : '';
  });
  $('live-add-stop').disabled = fields.length >= 5;
}

function setField(field, name, place = null) {
  cancelSearch(field);
  field.selection = place;
  field.input.value = name;
  field.input.title = place?.address || '';
}

function choosePlace(field, place) {
  setField(field, place.name, place);
  activeField = null;
  updateFields();
  resetRoute();
  if (smallScreen.matches) {
    field.input.blur();
    openPlanner();
    requestAnimationFrame(fitTrip);
  }
}

function addField(index) {
  const row = $('live-field-template').content.firstElementChild.cloneNode(true);
  const find = selector => row.querySelector(selector);
  const field = {
    row, input: find('input'), label: find('label'), status: find('.live-field-message'),
    results: find('.live-search-results'), clear: find('.clear'), gps: find('.use-gps'),
    remove: find('.live-remove-stop'), marker: find('.stop-marker'), selection: null, index: -1,
  };
  const {input, results} = field;
  field.label.htmlFor = input.id = 'live-place-' + (++nextId);
  results.id = input.id + '-results';
  input.setAttribute('aria-controls', results.id);
  input.addEventListener('focus', () => {
    for (const other of fields) if (other !== field) cancelSearch(other);
    activeField = field;
    if (smallScreen.matches) togglePanel('expanded');
    if (!input.value && savedPlaces.length) showMatches(field, [], savedPlaces);
    if (input.value && !field.selection && results.hidden) scheduleSearch(field);
    if (field.selection) input.select();
  });
  input.addEventListener('input', event => {
    cancelSearch(field);
    const changed = Boolean(field.selection || routeController);
    field.selection = null;
    input.title = '';
    updateFields();
    if (changed) resetRoute();
    setStatus(formStatus);
    if (!event.isComposing) scheduleSearch(field);
  });
  input.addEventListener('compositionend', () => scheduleSearch(field));
  input.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { cancelSearch(field); return; }
    const items = [...results.children];
    if (items.length && ['ArrowDown','ArrowUp'].includes(event.key)) {
      event.preventDefault();
      field.index = event.key === 'ArrowDown' ? (field.index + 1) % items.length : (field.index <= 0 ? items.length - 1 : field.index - 1);
      items.forEach((item, i) => item.setAttribute('aria-selected', String(i === field.index)));
      input.setAttribute('aria-activedescendant', items[field.index].id);
      items[field.index].scrollIntoView({block: 'nearest'});
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (items[field.index]) items[field.index].click();
    else if (field.selection && fields.every(candidate => candidate.selection)) $('live-trip-form').requestSubmit();
    else if (field.selection) fields.find(item => !item.selection).input.focus();
    else resolveField(field);
  });
  field.clear.addEventListener('click', () => {
    setField(field, '');
    updateFields();
    resetRoute();
    input.focus();
  });
  field.gps.addEventListener('click', () => locate(field));
  field.remove.addEventListener('click', () => {
    cancelSearch(field);
    fields.splice(fields.indexOf(field), 1);
    row.remove();
    updateFields();
    resetRoute();
  });
  fieldBox.insertBefore(row, fields[index]?.row || null);
  fields.splice(index, 0, field);
  updateFields();
  return field;
}

function replaceFields(points, retainRoute = false) {
  for (const field of fields) cancelSearch(field);
  fields.length = 0;
  fieldBox.replaceChildren();
  points.forEach((place, index) => {
    const field = addField(index);
    setField(field, place.name, Number.isFinite(place.lat) ? place : null);
  });
  activeField = null;
  updateFields();
  if (!retainRoute) resetRoute();
}

const normalizePlace = text => placeKey(text).replace(/\s+/g, '');
function localMatches(query) {
  const normalized = normalizePlace(query);
  if (!normalized) return [];
  return shortcuts.filter(place =>
    [place.name, place.address, ...(place.aliases || [])].some(label => normalizePlace(label).includes(normalized)));
}

function exactPlace(query) {
  return localMatches(query).find(place =>
    [place.name, place.address, ...(place.aliases || [])].some(label => normalizePlace(label) === normalizePlace(query)));
}

function showMatches(field, matches, saved = []) {
  const items = [];
  function add(name, address, glyph, onClick) {
    const button = action('', onClick);
    button.id = field.results.id + '-' + items.length;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', 'false');
    button.innerHTML = icon(glyph);
    button.append(placeCopy(name, address));
    items.push(button);
  }
  for (const place of saved) add(place.name, place.address, 'bookmark', () => useSaved(place, field));
  for (const place of matches) add(place.name, place.address, 'pin', () => choosePlace(field, place));
  field.results.replaceChildren(...items);
  field.results.hidden = !items.length;
  field.index = -1;
  field.input.removeAttribute('aria-activedescendant');
  field.input.setAttribute('aria-expanded', String(!!items.length));
}

function useSaved(place, field) {
  openPlanner();
  setField(field, place.name);
  updateFields();
  resetRoute();
  resolveField(field);
}

function scheduleSearch(field) {
  clearTimeout(field.timer);
  const text = field.input.value.trim();
  const saved = savedPlaces.filter(place => placeKey(place.name).includes(placeKey(text)));
  const local = localMatches(text);
  showMatches(field, local, saved);
  if (text.length < 2 || savedPlaceAliases().has(placeKey(text))) return;
  field.timer = setTimeout(() => searchPlaces(field, false), 450);
}

function resolveField(field) {
  const value = field.input.value.trim();
  const alias = savedPlaceAliases().get(placeKey(value));
  const known = exactPlace(alias?.address || value);
  if (known) {
    choosePlace(field, alias ? { ...known, name: alias.name, localAlias: true } : known);
    return Promise.resolve(true);
  }
  return searchPlaces(field, true);
}

async function searchPlaces(field, resolve) {
  cancelSearch(field);
  const text = field.input.value.trim();
  const alias = savedPlaceAliases().get(placeKey(text));
  const query = alias?.address || text;
  if (query.length < 2) {
    if (resolve) setStatus(field.status, '請輸入至少兩個字，或在地圖上選點。', true);
    return false;
  }
  const controller = field.controller = new AbortController();
  const local = localMatches(query);
  if (!local.length) setStatus(field.status, '搜尋中…');
  const display = place => alias ? { ...place, name: alias.name, localAlias: true } : place;
  if (local.length) showMatches(field, local.map(display));
  try {
    const places = await liveServices.search(query, controller.signal);
    if (controller.signal.aborted) return false;
    const matches = [...local, ...places.filter(place => !local.some(other =>
      normalizePlace(other.name) === normalizePlace(place.name) && Math.hypot(place.lat - other.lat, place.lng - other.lng) < .003))];
    if (!matches.length) {
      setStatus(field.status, '查無符合地點，請補上縣市或直接點選地圖。', true);
      return false;
    }
    const exact = matches.filter(place => normalizePlace(place.name) === normalizePlace(query));
    if (resolve && (exact.length === 1 || matches.length === 1)) {
      choosePlace(field, display(exact[0] || matches[0]));
      return true;
    }
    showMatches(field, matches.slice(0, 6).map(display));
    setStatus(field.status, resolve ? '請從結果中選擇正確位置。' : '');
  } catch (error) {
    if (!controller.signal.aborted && !local.length) setStatus(field.status, error.message + ' 也可直接點選地圖。', true);
  }
  return false;
}

function resetRoute() {
  window.tripNavigation?.stop(false);
  setStatus($('line-restored'));
  planner.classList.remove('showing-results');
  routeController?.abort();
  routeController = undefined;
  gpsRequest++;
  setBusy(false);
  setStatus(formStatus);
  routes = [];
  chosen = 0;
  backendPlan = null;
  resultScope = '';
  $('results').hidden = true;
  $('quick').hidden = false;
  regionalPlan = null;
  liveRouteOverlays.select(null);
  drawTrip();
}

function setBusy(busy) {
  $('live-submit').disabled = busy;
  $('live-submit').setAttribute('aria-busy', String(busy));
  $('live-submit').querySelector('span').textContent = busy ? '正在規劃…' : '規劃路線';
}

function pointPopup(place) {
  const box = node('div', '', 'route-data-popup');
  box.append(node('strong', place.name), node('p', place.address));
  const actions = node('div', '', 'pick-actions');
  const choose = target => {
    map.closePopup();
    openPlanner();
    choosePlace(target, place);
  };
  actions.append(action('設為起點', () => choose(fields[0])));
  if (fields.length < 5) actions.append(action('途經點', () => choose(addField(fields.length - 1))));
  actions.append(action('設為終點', () => choose(fields.at(-1))));
  box.append(actions);
  return box;
}

function leftInset() {
  return smallScreen.matches || planner.classList.contains('folded') ? 0 : planner.getBoundingClientRect().right + 18;
}

function viewCenter(position, zoom) {
  const projected = map.project(position, zoom);
  map.setView(map.unproject(projected.subtract([leftInset() / 2, 0]), zoom), zoom, {animate: false});
}

function showHighlights() {
  highlights.clearLayers();
  if (routes.length || map.getZoom() < 11) return;
  const occupied = [];
  for (const place of shortcuts) {
    const point = map.latLngToContainerPoint(place);
    if (point.x < leftInset() + 25 || point.y < 83 || point.y > map.getSize().y - 54) continue;
    if (occupied.some(other => Math.abs(point.x - other.x) < 100 && Math.abs(point.y - other.y) < 80)) continue;
    if (fields.some(field => field.selection && map.latLngToContainerPoint(field.selection).distanceTo(point) < 56)) continue;
    occupied.push(point);
    const marker = L.marker(place, {
      title: place.name, alt: place.name, zIndexOffset: -250,
      icon: L.divIcon({
        className:'poi-pin', iconSize: [36,36], iconAnchor: [18,37], popupAnchor: [0,-38],
        html: '<span class="poi-shape" style="--pin:' + place.color + '">' + icon(place.icon) + '</span><strong>' + place.name + '</strong>',
      }),
    });
    marker.addTo(highlights).on('click', () => pickOnMap(place));
  }
}

function pickOnMap(place) {
  if (main.classList.contains('expanded')) togglePanel();
  requestAnimationFrame(() => {
    L.popup({maxWidth: 272, autoPanPaddingTopLeft: [leftInset() + 10, 80], autoPanPaddingBottomRight: [12,38]})
      .setLatLng(place).setContent(pointPopup(place)).openOn(map);
  });
}

function fitTrip() {
  if (!map) return;
  const points = fields.flatMap(field => field.selection ? [[field.selection.lat, field.selection.lng]] : []);
  if (routes[chosen]) points.push(...routes[chosen].path);
  if (!points.length) {
    viewCenter([25.0545, 121.5335], smallScreen.matches ? 12 : 13);
  } else if (points.length === 1) viewCenter(points[0], 15);
  else {
    map.fitBounds(points, {
      animate: false, maxZoom: 16,
      paddingTopLeft: [leftInset() + 39, smallScreen.matches ? 103 : 105], paddingBottomRight: [65, 53],
    });
  }
}

function drawTrip() {
  if (!map) return;
  mapLayers.clearLayers();
  const selected = routes[chosen];
  routes.forEach((route, index) => {
    if (index === chosen || window.tripNavigation?.active) return;
    L.polyline(route.path, { color: route.blocked ? '#ba3344' : '#647a9b', weight: 5, opacity: .8, dashArray: '7 7' })
      .addTo(mapLayers).on('click', () => selectRoute(index));
  });
  if (selected) {
    L.polyline(selected.path, { color: 'white', weight: 13, smoothFactor: 0, interactive: false }).addTo(mapLayers);
    L.polyline(selected.path, { color: selected.blocked ? '#bf3041' : '#245bdf', weight: selected.blocked ? 6 : 9,
      dashArray: selected.blocked ? '8 7' : null, smoothFactor: 0, interactive: false }).addTo(mapLayers);
    selected.waypoints?.forEach((snap, i) => {
      const stop = fields[i]?.selection;
      if (stop && snap?.distance >= 80) L.polyline([[stop.lat, stop.lng], [snap.lat, snap.lng]],
        {color:'#81501e', weight:3, dashArray:'3 5'}).addTo(mapLayers);
    });
    const incidents = new Map((selected.incidents || []).map(item => [item.id, item]));
    for (const route of routes.filter(route => route.blocked)) {
      for (const item of route.incidents.filter(event => event.mustAvoid)) incidents.set(item.id, item);
    }
    for (const item of incidents.values()) {
      const color = item.mustAvoid ? '#bc354b' : '#a35b13';
      const marker = Number.isFinite(item.lat) && Number.isFinite(item.lng)
        ? L.circleMarker(item, {radius: 8, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1})
        : item.geometry ? L.geoJSON(item.geometry, {style: {color, weight: 4}}) : null;
      const popup = node('div','', 'route-data-popup');
      popup.append(node('strong', item.title), node('p', [item.mustAvoid ? '需避開' : '', item.description, item.source].filter(Boolean).join(' · ')));
      marker?.addTo(mapLayers).bindPopup(popup);
    }
  }
  fields.forEach(({selection}, index) => {
    if (!selection) return;
    const last = index === fields.length - 1;
    L.marker(selection, {title: selection.name, alt: selection.name, zIndexOffset: 500,
      icon: L.divIcon({className: 'live-pin' + (last ? ' end' : ''), html: String(index + 1), iconSize: [32,32]}),
    }).addTo(mapLayers).bindPopup(node('strong', selection.name));
  });
  if (!window.tripNavigation?.active) fitTrip();
  showHighlights();
}

function locate(field, onSelected) {
  const request = ++gpsRequest;
  const status = field?.status || $('live-map-status');
  if (!navigator.geolocation) { setStatus(status, '無法取得定位，請在地圖選點。', true); return; }
  setStatus(status, '正在取得位置…');
  navigator.geolocation.getCurrentPosition(({coords}) => {
    if (request !== gpsRequest) return;
    setStatus(status);
    const place = {name: '目前位置', lat: coords.latitude, lng: coords.longitude, address: '定位精度約 ' + Math.round(coords.accuracy) + ' 公尺'};
    gpsMarker?.remove();
    gpsMarker = L.marker(place, {icon: L.divIcon({className: 'gps-dot', iconSize: [18,18]}), title: place.name})
      .addTo(map).on('click', () => pickOnMap(place));
    if (field) {
      choosePlace(field, place);
      onSelected?.();
    }
    else viewCenter(place, 16);
  }, () => {
    if (request === gpsRequest) setStatus(status, '定位未成功。可允許瀏覽器使用位置，或直接點擊地圖。', true);
  }, {timeout: 10000, maximumAge: 60000, enableHighAccuracy:true});
}

function startMap() {
  map = L.map('live-map', {preferCanvas:true, zoomControl:false, minZoom:7, maxZoom:19, attributionControl:true});
  map.attributionControl.setPrefix(false);
  fitTrip();
  window.mountBasemap(map, message => setStatus($('live-map-status'), message, Boolean(message)));
  mapLayers = L.layerGroup().addTo(map);
  highlights = L.layerGroup().addTo(map);
  liveRouteOverlays.attach(map);
  map.on('moveend resize', showHighlights);
  map.on('click', event => {
    if (window.tripNavigation?.active) return;
    const {lat, lng} = event.latlng;
    pickOnMap({name: '地圖選點', address: lat.toFixed(5) + ', ' + lng.toFixed(5), lat, lng});
  });
  showHighlights();
  $('fit').addEventListener('click', () => { window.tripNavigation?.unfollow(); fitTrip(); });
  $('locate').addEventListener('click', () => window.tripNavigation?.active ? window.tripNavigation.follow() : locate());
  $('zoom-in').addEventListener('click', () => map.zoomIn());
  $('zoom-out').addEventListener('click', () => map.zoomOut());
  new ResizeObserver(() => map.invalidateSize({pan:false})).observe($('live-map'));
}

const geminiFallbackReasons = {
  not_configured: 'Gemini 尚未啟用。',
  unavailable: 'Gemini 暫時無法使用。',
  private_input: '行程可能含有私人資訊。',
  rate_limited: 'Gemini 暫時達到用量上限。',
  missing_saved_places: 'Gemini 回傳的常用地點不完整。',
};

function setParseBusy(busy) {
  parseButton.disabled = geminiParseButton.disabled = busy;
}

function cancelSentenceImport() {
  parseController?.abort();
  parseController = undefined;
  setParseBusy(false);
  setStatus(sentenceStatus);
}

async function importSentence(useGemini = false) {
  cancelSentenceImport();
  const aliases = savedPlaceAliases();
  const answer = answerSavedPlace(sentenceInput.value, aliases);
  if (answer) {
    setStatus(sentenceStatus, answer);
    return;
  }
  if (!aliases.has('家') && isReturnHome(sentenceInput.value)) {
    openDialog('saved');
    if (!savedPlaceName.value) savedPlaceName.value = '住家';
    setStatus(savedPlaceStatus, '請先儲存「住家」的地址，再解析回家的行程。', true);
    
    savedPlaceAddress.focus();
    return;
  }
  const { sentence, tokens } = maskSavedPlaces(sentenceInput.value, aliases);
  const controller = new AbortController();
  parseController = controller;
  setParseBusy(true);
  setStatus(sentenceStatus, useGemini ? 'Gemini 正在解析行程…' : '正在解析行程…');
  try {
    const body = { sentence };
    if (useGemini) body.parser = 'gemini';
    let reply = await backendApi.post('parse', body, controller.signal);
    if (controller.signal.aborted) return;
    if (tokens.size && reply.parser === 'gemini' && !completeSavedPlaceRoute(reply.places, tokens)) {
      const rules = await backendApi.post('parse', { sentence }, controller.signal);
      if (controller.signal.aborted) return;
      reply = { ...rules, parser: 'rules', fallback: 'missing_saved_places' };
    }
    if (tokens.size && !completeSavedPlaceRoute(reply.places, tokens)) {
      throw new Error('未能按順序帶入所有常用地點，請確認行程文字。');
    }
    const points = reply.places.map(value => {
      const name = restoreSavedPlace(value, tokens);
      const saved = aliases.get(placeKey(name));
      const known = exactPlace(saved?.address || name);
      return known ? { ...known, name: saved?.name || known.name, localAlias: Boolean(saved) } : { name };
    });
    setDeparture(reply.departureAt ? taipeiDate(reply.departureAt) : '');
    replaceFields(points);
    $('sentence').close();
    openPlanner();
    const parsedBy = reply.parser === 'gemini' ? 'Gemini 已帶入行程。'
      : useGemini ? (geminiFallbackReasons[reply.fallback] || '') + '已改用一般解析。' : '已帶入行程。';
    setStatus(formStatus, parsedBy + '確認地點後即可規劃路線。');
    const firstUnresolved = fields.find(field => !field.selection);
    if (firstUnresolved) await resolveField(firstUnresolved);
  } catch (error) {
    if (!controller.signal.aborted) {
      const reason = useGemini ? geminiFallbackReasons[error.fallback] ?? '' : '';
      setStatus(sentenceStatus, reason + error.message, true);
    }
  } finally {
    if (parseController === controller) {
      parseController = undefined;
      setParseBusy(false);
    }
  }
}



function showSuggestion() {
  const suggestion = backendPlan?.suggestions?.find(item => item.type === 'departure_time');
  departureSuggestion.replaceChildren();
  departureSuggestion.hidden = !suggestion || chosen !== backendPlan.recommendedIndex;
  if (departureSuggestion.hidden) return;
  departureSuggestion.append(node('p', suggestion.reason), action('改為 ' + taipeiDisplay.format(new Date(suggestion.departureAt)) + ' 出發', () => {
    setDeparture(taipeiDate(suggestion.departureAt));
    $('live-trip-form').requestSubmit();
  }));
}

function selectRoute(index, fromNavigation = false) {
  if (!fromNavigation && window.tripNavigation?.active) return;
  chosen = index;
  const selected = routes[index];
  const points = fields.map(field => field.selection);
  const seconds = selected.estimatedDuration ?? selected.duration;
  const departureAt = departure ? new Date(departure + ':00+08:00').getTime() : Date.now();
  const arrival = new Date(departureAt + seconds * 1000);
  $('trip-title').textContent = points.map(place => place.name).join(' → ');
  $('live-route-summary').textContent = durationText(seconds) + ' · ' + distanceText(selected.distance);
  $('arrival').textContent = (departure ? $('departure-text').textContent + ' 出發 · ' : '') + '預計 ' + taipeiDisplay.format(arrival) + ' 抵達 · ' + (mode === 'walking' ? '步行' : '開車') + ((selected.trafficDelay || selected.regionalDelay) > 0 ? '估時含車流延遲' : '路網估時');
  const choices = routes.map((route, position) => {
    const title = route.blocked ? '需避開' : position === (backendPlan?.recommendedIndex ?? regionalPlan?.recommendedIndex ?? 0) ? '建議路線' : '路線 ' + (position + 1);
    const button = action('', () => { selectRoute(position); $('live-route-options').children[position]?.focus({preventScroll:true}); }, 'live-route-choice');
    button.setAttribute('aria-pressed', String(index === position));
    const extra = route.trafficDelay || route.regionalDelay;
    const label = node('span', title);
    const hints = [];
    if (extra > 0) hints.push('塞車約多 ' + durationText(extra));
    if (route.alerts?.length || route.regionalWarnings?.length) hints.push('沿途有警示');
    if (hints.length) label.append(node('small', hints.join(' · ')));
    button.append(label, node('span', durationText(route.estimatedDuration ?? route.duration) + ' · ' + distanceText(route.distance)));
    return button;
  });
  $('live-route-options').replaceChildren(...(routes.length > 1 ? choices : []));
  const notes = [];
  if (selected.blocked) notes.push('此路線經過需避開的路段。');
  if (selected.reason) notes.push(selected.reason);
  if (selected.regionalWarnings?.length) notes.push(...selected.regionalWarnings);
  if (selected.alerts?.length) notes.push(...new Set(selected.alerts.map(item => item.title)));
  const extraNotes = [resultScope];
  if (selected.rainProbability != null) extraNotes.push('沿途預報最高降雨機率 ' + selected.rainProbability + '%。');
  const snaps = selected.waypoints?.flatMap((snap,i) => snap?.distance >= 80 ? [points[i].name + '約 ' + Math.round(snap.distance) + ' 公尺'] : []) || [];
  if (snaps.length) extraNotes.push('至道路的距離另計，' + snaps.join('、') + '。');
  if (departure && !resultScope) notes.push('路況顯示目前觀測，警示依出發時間比對。');
  setStatus($('live-route-note'), [...notes, ...extraNotes].filter(Boolean).join(' '));
  setStatus($('nav-coverage'), extraNotes.filter(Boolean).join(' '));
  $('live-route-note').classList.toggle('warning', Boolean(selected.blocked || selected.alerts?.length || selected.regionalWarnings?.length));
  $('live-route-legs').replaceChildren(...points.map((place, i) => {
    const row = node('li');
    const leg = selected.legs[i - 1];
    const description = i === 0 ? '出發地' : '從上一站約 ' + durationText(leg.duration) + ' · ' + distanceText(leg.distance);
    row.append(node('strong', place.name), node('span', description));
    return row;
  }));
  showSuggestion();
  const unavailable = selected.blocked || !selected.steps?.length;
  $('nav-start').disabled = Boolean(unavailable);
  $('nav-start').querySelector('span').textContent = selected.blocked ? '路線需避開，無法導航' :
    !selected.steps?.length ? '缺少轉向資料，僅供預覽' : departure ? '改為現在出發並導航' : '開始導航';
  $('nav-turns').hidden = !selected.steps?.length;
  $('nav-list').replaceChildren(...guideMath.instructions(selected, points).map(step =>
    node('li', '出發後 ' + distanceText(step.at) + ' · ' + step.text)));
  $('quick').hidden = true;
  $('results').hidden = false;
  drawTrip();
  liveRouteOverlays.select(selected.path, backendPlan ? selected : null, backendPlan, regionalPlan);
}

// Both the planner and live navigation use the same scoring and data coverage.
async function requestTrip(points, travel, departureAt, signal, navigation = false) {
  let result;
  let scope = '';
  try {
    const plan = await backendApi.post('plan', {
      stops: points.map(({name, lat, lng, localAlias}, i) => ({name: localAlias ? '地點 ' + (i + 1) : name, lat, lng})),
      mode: travel, departureAt, navigation, ...(navigation ? { includeLineTicket: true } : {}),
    }, signal);
    result = { routes: plan.routes, plan, index: plan.recommendedIndex ?? 0, scope };
  } catch (error) {
    checkTripSignal(signal);
    if (error.code === 'outside_taipei') {
      scope = '跨區比對國道、省道、臺北市路況和現行豪雨特報。新北市區道路車速、跨區封路、淹水與颱風分析未涵蓋。';
    } else if (!navigation && (['TypeError','TimeoutError'].includes(error.name)
      || ['routing_unavailable','internal_error'].includes(error.code))) {
      scope = '完整路況分析暫時無法取得。以下為路網估時與公開沿途資訊，請留意官方警示。';
    } else throw error;
    const alternatives = (await liveServices.route(points, travel, signal)).map(route => ({ ...route }));
    const snapshot = alternatives.length ? await regionalNav.assess(alternatives, travel, signal, departureAt) : null;
    result = { routes: alternatives, snapshot, degraded: error.code !== 'outside_taipei', index: snapshot?.recommendedIndex ?? 0,
      scope: [scope, snapshot?.summary].filter(Boolean).join(' ') };
  }
  checkTripSignal(signal);
  if (!result.routes?.length) throw new Error('找不到可通行路線，請改用附近出入口或調整交通方式。');
  return result;
}

function displayTrip(result, guiding = false) {
  routes = result.routes;
  backendPlan = result.plan;
  regionalPlan = result.snapshot;
  lastComparisonAt = result.degraded ? 0 : Date.now();
  resultScope = result.scope;
  chosen = result.index;
  selectRoute(chosen, guiding);
}

async function planLiveTrip(event, fromReminder = false) {
  event?.preventDefault();
  if (routeController) return;
  const blank = fields.find(field => !field.input.value.trim());
  if (blank) {
    blank.input.focus();
    setStatus(formStatus, '請輸入' + blank.label.textContent + '，或在地圖上選點。', true);
    return;
  }
  const unresolved = fields.filter(field => !field.selection);
  if (unresolved.length) {
    setStatus(formStatus, '正在確認地點…');
    for (const field of unresolved) {
      if (!fields.includes(field)) return;
      if (!field.selection && !await resolveField(field)) {
        setStatus(formStatus);
        field.row.scrollIntoView({block:'nearest'});
        return;
      }
    }
    if (fields.some(field => !field.selection) || routeController) return;
  }
  const points = fields.map(field => field.selection);
  if (points.some((place, i) => i && place.lat === points[i - 1].lat && place.lng === points[i - 1].lng)) {
    setStatus(formStatus, '相鄰兩站位置相同，請調整其中一站。', true);
    return;
  }
  if (departure && !validDeparture(departure)) {
    setStatus(formStatus, '出發時間已過，請重新選擇出發時間。', true);
    openDialog('departure');
    return;
  }
  resetRoute();
  const controller = routeController = new AbortController();
  setBusy(true);
  try {
    const result = await requestTrip(points, mode, departure ? departure + ':00+08:00' : null, controller.signal);
    if (controller.signal.aborted) return;
    togglePanel();
    map?.invalidateSize({pan:false});
    displayTrip(result);
    if (fromReminder) setStatus($('line-restored'), '已從 LINE 載入停靠點，依現在出發重新規劃。請核對地圖後再開始導航。');
    else remember(points);
    showResults();
    return true;
  } catch (error) {
    if (!controller.signal.aborted) {
      setStatus(formStatus, error.message || '規劃失敗，請再試一次。', true);
      formStatus.scrollIntoView({block:'nearest'});
    }
  } finally {
    if (routeController === controller) {
      routeController = undefined;
      setBusy(false);
    }
  }
}

async function planForLine() {
  if (await planLiveTrip() && !document.querySelector('dialog[open]')) $('line-open').click();
}

function showResults() {
  planner.classList.add('showing-results');
  $('live-route-summary').focus({preventScroll:true});
  const body = $('planner-body');
  body.scrollTop = 0;
  requestAnimationFrame(() => { if (!window.tripNavigation?.active) fitTrip(); });
}

function editTrip() {
  window.tripNavigation?.stop(false);
  planner.classList.remove('showing-results');
  openPlanner();
}

function validDeparture(value) {
  const ms = Date.parse(value + ':00+08:00');
  return Number.isFinite(ms) && ms >= Date.now() - 60000 && ms <= Date.now() + 86400000;
}

function initialize() {
  configureLayout();
  addField(0);
  addField(1);
  renderSavedPlaces();
  renderQuick();
  $('more-places').addEventListener('click', () => {
    const button = $('more-places');
    button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
    renderQuick();
    if (button.getAttribute('aria-expanded') === 'true') $('quick').scrollIntoView({block:'nearest'});
  });
  for (const button of document.querySelectorAll('[data-mode]')) button.addEventListener('click', () => {
    if (button.dataset.mode === mode) return;
    const recalculate = Boolean(routes.length);
    selectMode(button.dataset.mode);
    resetRoute();
    if (recalculate) $('live-trip-form').requestSubmit();
  });
  $('swap').addEventListener('click', () => {
    const recalculate = Boolean(routes.length);
    const start = fields[0], end = fields.at(-1);
    const first = [start.input.value, start.selection];
    setField(start, end.input.value, end.selection);
    setField(end, ...first);
    updateFields();
    resetRoute();
    if (recalculate) $('live-trip-form').requestSubmit();
  });
  $('live-add-stop').addEventListener('click', () => {
    if (fields.length >= 5) return;
    const field = addField(fields.length - 1);
    resetRoute();
    field.input.focus();
  });
  $('live-trip-form').addEventListener('submit', planLiveTrip);
  $('edit-trip').addEventListener('click', editTrip);
  $('reset').addEventListener('click', () => {
    setDeparture('');
    replaceFields([{name:''},{name:''}]);
    openPlanner();
  });
  $('set-time').addEventListener('click', () => {
    if (!validDeparture(departureInput.value)) {
      setStatus($('time-error'), '請選擇現在起 24 小時內的時間。', true);
      return;
    }
    changeTime(departureInput.value);
  });
  $('depart-now').addEventListener('click', () => changeTime(''));
  function changeTime(value) {
    const recalculate = Boolean(routes.length);
    $('departure').close();
    setDeparture(value);
    if (recalculate && returnToLine) planForLine();
    else if (recalculate) $('live-trip-form').requestSubmit();
  }
  $('saved-place-save').addEventListener('click', savePlace);
  $('saved-place-cancel').addEventListener('click', () => {
    clearSavedPlaceEditor();
    setStatus(savedPlaceStatus);
    savedPlaceName.focus();
  });
  for (const input of [savedPlaceName, savedPlaceAddress]) input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      savePlace();
    }
  });
  window.addEventListener('storage', event => {
    if (event.key !== savedPlacesKey && event.key !== null) return;
    savedPlaces = loadSavedPlaces();
    cancelSentenceImport();
    renderSavedPlaces();
  });
  $('clear-history').addEventListener('click', () => {
    try { sessionStorage.removeItem(savedRecentKey); } catch { /* Session storage disabled */ }
    showRecent();
  });
  document.addEventListener('click', event => {
    if (event.target.closest('#live-submit, .live-search-results, .smart, dialog, .quick-place')) return;
    for (const field of fields) {
      if (!field.row.contains(event.target) && document.activeElement !== field.input) cancelSearch(field);
    }
  });
  sentenceInput.addEventListener('input', cancelSentenceImport);
  $('sentence').addEventListener('close', cancelSentenceImport);
  parseButton.addEventListener('click', () => importSentence());
  geminiParseButton.addEventListener('click', () => importSentence(true));
  $('weather-update').addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    await Promise.allSettled([updateWeather(), updateWarnings()]);
    button.disabled = false;
  });
  updateWeather();
  setInterval(() => { if (!document.hidden) updateWeather(); }, 15 * 60000);
  try { startMap(); } catch (error) {
    console.error('Map initialization failed', error);
    setStatus($('live-map-status'), '無法載入地圖。請重新整理，或先查詢路線時間。', true);
  }
}

initialize();
