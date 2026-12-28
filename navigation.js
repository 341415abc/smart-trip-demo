'use strict';

window.tripNavigation = (() => {
  let session;
  const pane = $('guidance');
  const retry = $('nav-retry');
  const synth = window.speechSynthesis;
  const timeFormat = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Taipei' });
  const invalidAfter = 22000;
  const refreshInterval = 120000;
  const live = s => session === s && !s.finished;
  const current = s => s.fix && Date.now() - s.fix.time < invalidAfter;
  const gpsPoint = fix => ({ name: '目前位置', lat: fix.lat, lng: fix.lng, address: '定位精度約 ' + Math.round(fix.accuracy) + ' 公尺' });

  function speak(s, message) {
    if (!s.audio || !message || document.hidden) return;
    try {
      synth.cancel();
      const phrase = new SpeechSynthesisUtterance(message);
      phrase.lang = 'zh-TW';
      synth.speak(phrase);
    } catch { s.audio = false; audioButton(s); }
  }
  function audioButton(s) {
    const button = $('nav-audio');
    button.disabled = !synth || !window.SpeechSynthesisUtterance;
    button.setAttribute('aria-pressed', String(s.audio));
    button.setAttribute('aria-label', button.disabled ? '此瀏覽器不支援語音提示' : s.audio ? '關閉語音提示' : '開啟語音提示');
    button.title = button.getAttribute('aria-label');
    button.innerHTML = icon(s.audio ? 'speaker' : 'silent');
  }
  function turn(symbol, distance, text) {
    $('nav-symbol').textContent = symbol;
    $('nav-distance').textContent = distance;
    if ($('nav-turn').textContent !== text) $('nav-turn').textContent = text;
  }
  function message(text, warn = false) {
    const el = $('nav-message');
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !text;
    el.classList.toggle('hazard', warn);
  }
  function offer(label, fn) {
    retry.hidden = !label;
    retry.onclick = fn || null;
    retry.textContent = label || '';
  }
  function unwatch(s) {
    s.watchGeneration++;
    if (s.watch != null) navigator.geolocation.clearWatch(s.watch);
    s.watch = null;
    clearTimeout(s.expire);
  }
  function release(s) {
    unwatch(s);
    s.request?.abort();
    s.request = null;
    clearInterval(s.interval);
    if (s.audio) synth?.cancel();
    $('route-layer-refresh').disabled = false;
    map?.off('dragstart', unfollow);
    map?.off('resize', recenter);
  }
  function stop(restore = true) {
    if (!session) return;
    const s = session;
    session = null;
    release(s);
    s.marker?.remove();
    s.circle?.remove();
    if (s.target) map?.removeLayer(s.target);
    main.classList.remove('guiding', 'guide-more');
    pane.hidden = true;
    offer();
    if (restore) {
      togglePanel();
      if (routes[chosen]) { drawTrip(); showResults(); }
      else editTrip();
    }
  }
  function unfollow() {
    if (!session) return;
    session.following = false;
    $('nav-follow').querySelector('span').textContent = '回到位置';
  }
  function recenter() {
    if (session?.following && current(session) && !map._popup) follow();
  }
  function follow() {
    if (!session) return;
    const s = session;
    s.following = true;
    $('nav-follow').querySelector('span').textContent = '跟隨定位';
    if (s.fix) viewCenter(s.fix, s.travel === 'walking' ? 18 : 17);
  }
  function drawPosition(s, here) {
    if (!s.marker) {
      s.circle = L.circle(here, { radius: here.accuracy, color: '#145af0', weight: 1, fillOpacity: .08, interactive: false }).addTo(map);
      s.marker = L.marker(here, { title: '導航位置', interactive: false, keyboard: false, zIndexOffset: 1600,
        icon: L.divIcon({ className: 'nav-location', iconSize: [27,27], html: '<span></span>' }) }).addTo(map);
    }
    s.circle.setLatLng(here).setRadius(here.accuracy);
    s.marker.setLatLng(here);
    const arrow = s.marker.getElement()?.firstElementChild;
    if (arrow) {
      arrow.hidden = !Number.isFinite(here.heading) || here.speed < 1;
      arrow.style.transform = 'rotate(' + (here.heading || 0) + 'deg)';
    }
    if (s.following && !map._popup) viewCenter(here, s.travel === 'walking' ? 18 : 17);
  }
  function showDistance(s, at) {
    const r = s.route;
    const left = Math.max(0, r.distance - at);
    const seconds = (r.estimatedDuration ?? r.duration) * left / Math.max(1, r.distance);
    $('nav-time').textContent = durationText(seconds) + ' · ' + distanceText(left);
    $('nav-eta').textContent = '預計 ' + timeFormat.format(new Date(Date.now() + 1000 * seconds)) + ' 抵達 ' + s.points.at(-1).name;
    $('nav-progress').value = Math.max(0, Math.min(1, at / r.distance));
  }

  function arrive(s) {
    release(s);
    s.finished = true;
    s.target?.remove();
    turn('⚑', '已結束定位', '已抵達目的地附近');
    $('nav-time').textContent = s.points.at(-1).name;
    $('nav-eta').textContent = '路線終點可能與實際入口有距離，請確認現場標示。';
    $('nav-progress').value = 1;
    $('nav-gps').textContent = '已抵達';
    $('nav-end').textContent = '完成';
    $('nav-follow').disabled = true;
    $('nav-line').disabled = true;
    $('route-layer-refresh').disabled = true;
    offer();
    message('');
    speak(s, '已抵達目的地附近。');
  }

  function giveDirections(s) {
    if (!live(s) || !s.track || !current(s) || s.halted) return;
    const here = s.fix;
    const walking = s.travel === 'walking';
    const elapsed = Math.max(1, (here.time - s.matchedAt) / 1000);
    const near = guideMath.project(s.track, here, s.at, 60 + elapsed * (walking ? 4 : 48));
    const tolerance = Math.max(walking ? 26 : 42, here.accuracy * 1.25);
    const atStart = s.at == null;
    const startGap = atStart ? guideMath.measure(here, s.track.segments[0]) : 0;
    if (near.gap > tolerance || (atStart && near.at > 180 && startGap > 150)) {
      if (s.audio && !s.misses) synth?.cancel();
      s.target?.remove();
      s.target = null;
      if (atStart && guideMath.measure(here, s.points[0]) <= tolerance &&
        startGap > tolerance && startGap <= 350) {
        turn('◎', '距路線起點約 ' + distanceText(startGap), '靠近路線起點後開始指引');
        message('目前位置與可通行道路有距離，請先確認附近出入口。', true);
        offer();
        return;
      }
      if (atStart && s.explicit) {
        turn('◎', '尚未進入路線', '目前位置離規劃路線較遠');
        message('到達起點後會開始提示，或改從這裡出發並保留途經點。');
        offer('改從目前位置出發', () => replan(s, 'restart'));
        return;
      }
      turn('◎', '暫停轉彎提示', '正在確認是否偏離路線');
      s.offSince ??= here.time;
      if (++s.misses >= 3 && here.time - s.offSince >= 5000 && Date.now() - s.lastReroute > 25000) {
        replan(s, 'deviation');
      }
      return;
    }
    s.offSince = null;
    s.misses = 0;
    s.matchedAt = here.time;
    s.at = Math.max(s.at ?? 0, near.at);
    s.passed = guideMath.remaining(s.points, s.route, s.at, here, s.passed);
    const dest = s.steps.at(-1);
    if (s.passed === s.points.length - 2 && s.route.distance - s.at < (walking ? 16 : 28)
      && guideMath.measure(here, dest) < (walking ? 22 : 36)) return arrive(s);
    const next = guideMath.next(s.steps, s.at, s.passed);
    const ahead = Math.max(0, next.at - s.at);
    const distance = ahead < 8 ? '前方' : distanceText(ahead) + '後';
    const phase = ahead <= (walking ? 22 : 55) ? 2 : ahead <= (walking ? 70 : 250) ? 1 : 0;
    if (next !== s.next || !s.target) {
      s.target?.remove();
      s.target = L.circleMarker(next, {radius: 7, color: 'white', weight: 3, fillColor: '#15388a', fillOpacity: 1, interactive: false}).addTo(map);
    }
    if (next !== s.next || phase > s.phase) {
      const text = distance + '，' + next.text.replace(' · ', '，');
      speak(s, [text, s.announcement].filter(Boolean).join('。'));
      s.announcement = '';
      s.next = next;
      s.phase = phase;
    }
    turn(next.glyph, distance, next.text);
    showDistance(s, s.at);
    if (!s.request) {
      offer();
      message(s.note, s.warning);
    }
  }

  function useRoute(s, route, changed) {
    s.route = route;
    s.at = null;
    s.next = null;
    s.matchedAt = Date.now();
    s.misses = s.passed = 0;
    s.offSince = null;
    s.halted = false;
    s.track = null;
    s.target?.remove();
    s.target = null;
    s.updated = lastComparisonAt;
    $('nav-details').disabled = false;
    $('nav-line').disabled = false;
    $('nav-retry').hidden = true;
    const alerts = [...new Set([...(route.alerts || []).map(a => a.title), ...(route.regionalWarnings || [])])];
    const delay = route.trafficDelay ?? route.regionalDelay;
    const extra = delay > 0 && !route.reason?.includes('可能增加') && '車流估計增加 ' + durationText(delay);
    const reason = [alerts.join('、'), extra, route.reason].filter(Boolean).join('。');
    const sources = backendPlan?.sources;
    const incomplete = feed => !feed || feed.partial || ['stale', 'unavailable'].includes(feed.status);
    const limits = [];
    if (resultScope) limits.push('跨區僅比對部分路況與豪雨，未涵蓋封路、淹水及颱風。');
    else if (sources) {
      if (incomplete(sources.incidents)) limits.push('道路事件待確認。');
      const names = { rain: '豪雨', flood: '淹水', typhoon: '颱風' };
      const missing = Object.entries(sources.alerts?.sources || {}).filter(([, feed]) => incomplete(feed));
      for (const [key, feed] of missing) {
        limits.push((names[key] || '氣象') + '警示' + (feed.status === 'stale' ? '資料已過期。' : '待確認。'));
      }
      if (!missing.length && incomplete(sources.alerts)) limits.push('氣象或水情警示不完整。');
      if (s.travel === 'driving' && (incomplete(sources.traffic) || !route.traffic?.length)) limits.push('沿途缺少有效車流資料。');
    }
    s.warning = alerts.length > 0 || limits.length > 0;
    s.note = [limits.join(''), reason].filter(Boolean).join(' ');
    if (changed) s.note = '已依目前位置更新。' + s.note;
    $('nav-message').scrollTop = 0;
    const avoiding = /繞行|封路|壅塞路段較短|未穿越/.test(route.reason || '') && route.reason;
    s.announcement = [changed ? '已重新規劃' : '', alerts.slice(0, 2).join('、'), avoiding].filter(Boolean).join('。');
    const track = guideMath.line(route);
    const steps = guideMath.instructions(route, s.points);
    if (route.blocked || !track || !steps.length || steps.at(-1).type !== 'arrive') {
      const description = route.blocked ? '目前沒有可避開封路的路線' : '缺少可靠的轉向資料';
      turn('!', '已暫停導航', description);
      $('nav-time').textContent = '暫停指引';
      $('nav-eta').textContent = '';
      message(route.blocked ? route.reason : '僅顯示路線總覽，請稍後再試。', true);
      s.halted = true;
      offer('重新規劃', () => replan(s, 'manual'));
      speak(s, description + '，導航暫停。');
      fitTrip();
      return;
    }
    s.track = track;
    s.steps = steps;
    showDistance(s, 0);
    message(s.note, s.warning);
    if (current(s)) giveDirections(s);
    else if (s.locationError) lost(s, s.locationError === 'denied');
    else { turn('◎', '等待定位', '取得位置後開始指引'); fitTrip(); }
  }

  async function replan(s, reason) {
    if (!live(s) || s.request) return;
    const first = reason === 'first';
    if ((!first || !s.points[0]) && !current(s)) { watch(s); return; }
    const skip = s.passed || 0;
    const points = first && s.points[0] ? s.points : [gpsPoint(s.fix), ...s.points.slice(skip + 1)];
    const request = s.request = new AbortController();
    s.lastAttempt = Date.now();
    if (reason === 'deviation') s.lastReroute = Date.now();
    offer();
    $('route-layer-refresh').disabled = true;
    if (first || reason === 'deviation' || reason === 'restart' || s.halted) {
      s.halted = true;
      synth?.cancel();
      turn('↻', reason === 'deviation' ? '已偏離路線' : '智慧出遊', '重新比較路線中…');
    }
    message('正在比對沿途車流、道路通報及天氣警示。');
    try {
      const result = await requestTrip(points, s.travel, null, request.signal, true);
      if (!live(s) || request.signal.aborted || s.request !== request) return;
      if (s.passed !== skip) {
        s.request = null;
        return replan(s, reason);
      }
      s.request = null;
      s.explicit = first && s.explicit;
      s.points = points;
      replaceFields(points, true);
      displayTrip(result, true);
      useRoute(s, routes[chosen], !first);
    } catch (error) {
      if (!live(s) || request.signal.aborted) return;
      const note = error.name === 'TimeoutError' || error.name === 'TypeError' ? '連線失敗或逾時，請稍後再試。' : error.message;
      if (s.halted || !s.track) {
        s.halted = true;
        turn('!', '暫停指引', '暫時無法取得路線');
        message(note, true);
        offer('重試規劃', () => replan(s, first ? 'first' : reason));
      } else {
        s.note = '路況更新失敗，仍顯示上次的路線。' + note;
        s.warning = true;
        message(s.note, true);
      }
    } finally {
      if (s.request === request) s.request = null;
      if (live(s) && !s.request) $('route-layer-refresh').disabled = false;
    }
  }

  function lost(s, denied = false) {
    if (!live(s)) return;
    s.fix = null;
    s.locationError = denied ? 'denied' : 'unavailable';
    if (s.audio) synth?.cancel();
    clearTimeout(s.expire);
    s.marker?.remove();
    s.marker = null;
    s.circle?.remove();
    s.circle = null;
    s.target?.remove();
    s.target = null;
    s.next = null;
    $('nav-gps').textContent = '定位暫停';
    turn('◎', '未提供轉彎指引', denied ? '需要允許位置權限' : '等待新的定位訊號');
    message(denied ? '請允許此網站使用位置後重試。也可以結束導航，手動設定起點查看路線。' : '定位不準或訊號中斷，恢復後才會繼續。', true);
    offer('重新定位', () => watch(s));
    if (denied) unwatch(s);
  }

  function watch(s) {
    if (!live(s)) return;
    unwatch(s);
    offer();
    $('nav-gps').textContent = '正在定位';
    const generation = s.watchGeneration;
    if (!navigator.geolocation) return lost(s, true);
    try {
      s.watch = navigator.geolocation.watchPosition(({ coords, timestamp }) => {
        if (!live(s) || generation !== s.watchGeneration || document.hidden) return;
        const time = timestamp || Date.now();
        if (s.fix && s.fix.time > time) return;
        if (Date.now() - time > invalidAfter || !Number.isFinite(coords.accuracy)
          || coords.accuracy > (s.travel === 'walking' ? 38 : 60)) return lost(s);
        clearTimeout(s.expire);
        s.expire = setTimeout(() => lost(s), Math.max(1, time + invalidAfter - Date.now()));
        s.locationError = null;
        s.fix = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, heading: coords.heading, speed: coords.speed, time };
        $('nav-gps').textContent = '定位 ±' + Math.round(coords.accuracy) + ' 公尺';
        drawPosition(s, s.fix);
        if (!s.route && !s.request && !s.lastAttempt) replan(s, 'first');
        else if (s.halted && !s.request) {
          offer('重新規劃', () => replan(s, s.route ? 'manual' : 'first'));
        } else giveDirections(s);
      }, err => {
        if (generation === s.watchGeneration) lost(s, err.code === 1);
      }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 });
    } catch { lost(s, true); }
  }

  function begin(points, travel, audio = true, existing = false) {
    if (!map) { setStatus($('live-map-status'), '地圖未就緒，請重新整理。', true); return; }
    stop(false);
    const reuse = existing && !departure && routes[chosen] && !routes[chosen].blocked
      && Date.now() - lastComparisonAt < refreshInterval;
    if (!reuse) {
      if (points[0]?.name === '目前位置') points = [null, ...points.slice(1)];
      selectMode(travel);
      setDeparture('');
      replaceFields(points.map(point => point || {name: ''}));
    }
    const s = session = {
      points, travel, audio: Boolean(audio && synth && window.SpeechSynthesisUtterance),
      following: true, explicit: !!points[0] && points[0].name !== '目前位置',
      passed: 0, watchGeneration: 0, lastReroute: 0, lastAttempt: 0,
    };
    gpsRequest++;
    gpsMarker?.remove();
    gpsMarker = null;
    map.closePopup();
    main.classList.add('guiding');
    details(!smallScreen.matches);
    planner.classList.add('showing-results');
    pane.hidden = false;
    openPlanner();
    map.invalidateSize({pan:false});
    $('nav-details').disabled = true;
    $('nav-line').disabled = true;
    $('nav-end').textContent = '結束導航';
    $('nav-follow').disabled = false;
    $('nav-follow').querySelector('span').textContent = '跟隨定位';
    $('nav-progress').value = 0;
    $('nav-time').textContent = '前往 ' + points.at(-1).name;
    $('nav-eta').textContent = '';
    turn('◎', '準備導航', '正在取得目前位置…');
    audioButton(s);
    message('請允許位置權限，保持網頁在前景。');
    map.on('dragstart', unfollow);
    map.on('resize', recenter);
    if (reuse) {
      drawTrip();
      useRoute(s, routes[chosen], false);
    } else if (points[0]) replan(s, 'first');
    watch(s);
    s.interval = setInterval(() => {
      if (live(s) && !s.halted && s.track && s.at != null && !s.offSince && current(s) &&
        !document.hidden && Date.now() - Math.max(s.lastAttempt, s.updated) >= refreshInterval) replan(s, 'update');
    }, 10000);
    $('nav-turn').focus({preventScroll:true});
  }

  $('nav-start').addEventListener('click', () => {
    if (routes[chosen] && !routes[chosen].blocked) begin(fields.map(f => f.selection), mode, true, true);
  });
  $('nav-end').addEventListener('click', () => stop());
  $('nav-follow').addEventListener('click', follow);
  function details(more) {
    main.classList.toggle('guide-more', more);
    $('nav-details').innerHTML = icon('layers') + (more ? '回到指引' : '沿途資訊');
    $('planner-body').scrollTop = 0;
    requestAnimationFrame(() => map?.invalidateSize({pan:false}));
  }
  $('nav-details').addEventListener('click', () => details(!main.classList.contains('guide-more')));
  $('nav-audio').addEventListener('click', () => {
    if (!session) return;
    session.audio = !session.audio;
    audioButton(session);
    if (session.audio) speak(session, $('nav-distance').textContent + '，' + $('nav-turn').textContent);
    else synth?.cancel();
  });
  document.addEventListener('visibilitychange', () => {
    const s = session;
    if (!s || s.finished) return;
    if (document.hidden) { unwatch(s); lost(s); }
    else watch(s);
  });
  window.addEventListener('pagehide', () => stop(false));
  function reminderTrip() {
    const s = session;
    if (!s || !live(s) || !s.route || s.route !== routes[chosen] || s.request) return null;
    return {
      title: s.points.map(point => point.name).join(' → ') + ' · 現在出發',
      supported: Boolean(backendPlan), blocked: Boolean(s.route.blocked),
      stops: s.points.map(({ lat, lng }) => ({ lat, lng })), path: s.route.path,
      planToken: backendPlan?.lineToken, routeIndex: chosen, mode: s.travel, departureAt: null,
    };
  }
  return { begin, stop, follow, unfollow, details, reminderTrip, get active() { return !!session; },
    refresh: () => { if (session) replan(session, 'manual'); } };
})();
