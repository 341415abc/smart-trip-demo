'use strict';

// Manage one subscription per tab. Never persist the binding phrase or the itinerary here.
(() => {
  const key = 'smart-trip.line.v1';
  const dialog = $('line-dialog');
  const lead = $('line-lead');
  const incidents = $('line-incidents');
  const create = $('line-create');
  const show = (message, error = false) => setStatus($('line-status'), message, error);
  const time = iso => taipeiDisplay.format(new Date(iso));
  const post = (path, body, signal = new AbortController().signal) => backendApi.post('line/' + path, body, signal);
  let handle, ticket, trip, navigating = false, ready = false, busy = false, request = 0;
  let pending = false, confirming = false, failures = 0, pollTimer;

  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    if (saved?.id && saved.manageToken && Date.parse(saved.expiresAt) > Date.now()) {
      handle = saved;
      pending = true; // Re-check on open. A reload intentionally loses the binding phrase.
    }
    else sessionStorage.removeItem(key);
  } catch { /* In-memory management works when storage is unavailable. */ }

  function buttons() {
    $('line-manage').hidden = !handle;
    $('line-title').textContent = handle ? '管理已建立的提醒' : '行程提醒';
    $('line-settings').hidden = Boolean(handle) || !trip;
    $('line-subscription').hidden = !handle;
    $('line-check').disabled = $('line-cancel').disabled = busy;
    $('line-schedule').hidden = lead.hidden = dialog.querySelector('label[for="line-lead"]').hidden = navigating;
    $('line-schedule').disabled = lead.disabled = busy || navigating;
    incidents.disabled = busy;
    create.disabled = busy || !ready || (!Number(lead.value) && !incidents.checked);
  }
  buttons();

  function configureTiming(reset) {
    if (navigating) {
      lead.value = '0';
      $('line-time-hint').textContent = '導航中只能訂閱突發事件。提醒依這次選定的路線發送，改道後請取消並重新設定。請停妥後操作。';
      buttons();
      return;
    }
    const at = trip.departureAt ? Date.parse(trip.departureAt) : 0;
    const minutes = (at - Date.now() - 30000) / 60000;
    for (const opt of lead.options) opt.disabled = Number(opt.value) > 0 && Number(opt.value) > minutes;
    if (reset || lead.selectedOptions[0]?.disabled) {
      lead.value = String([30, 15, 10, 0].find(value => value <= minutes) ?? 0);
    }
    const selected = Number(lead.value);
    $('line-time-hint').textContent = selected ? '預計 ' + time(at - selected * 60000) + ' 通知，並更新沿途路況與天氣。'
      : minutes < 10 ? '現在可訂閱突發事件。若需要行前提醒，請把出發時間設在至少 11 分鐘後。'
      : '可單獨訂閱突發事件。';
    buttons();
  }

  async function settings(message = '') {
    const current = ++request;
    ready = false;
    buttons();
    $('line-trip').textContent = trip ? trip.title : navigating ? '目前沒有可訂閱的導航路線。' : '請先規劃路線。';
    if (!trip) {
      $('line-settings').hidden = true;
      show(message + (navigating ? '請確認導航已有路線，再關閉並重新開啟提醒。' : ''));
      return;
    }
    incidents.checked = true;
    configureTiming(true);
    if (!trip.supported) return show(message + '僅支援臺北市內、已完成沿途分析的路線。', true);
    if (trip.blocked) return show(message + '這條路線有需避開的通報，請改選其他路線。', true);
    show(message + '正在確認 LINE 服務…');
    try {
      const status = await backendApi.get('line/status');
      if (current !== request || handle) return;
      if (!routeStillSelected()) return;
      ready = Boolean(status.ready && trip.planToken);
      show(message + (!status.ready ? 'LINE 推播尚未開放，目前可先查看提醒設定。'
        : !trip.planToken ? '請重新規劃路線後再建立提醒。' : ''), !ready);
      buttons();
    } catch {
      if (current === request) show(message + '無法確認 LINE 服務，請關閉後重試。', true);
    }
  }

  // Start the next check only after the previous request finishes. A manual check,
  // cancellation, or a return from LINE takes precedence over the scheduled check.
  function scheduleCheck() {
    clearTimeout(pollTimer);
    if (!(pending || confirming) || !handle || !dialog.open || document.hidden) return;
    const remaining = Date.parse((pending && handle.bindBy) || handle.expiresAt) - Date.now();
    if (remaining <= 0) {
      $('line-bind').hidden = true;
      show(pending ? '綁定時間已到，請確認狀態或取消後重新建立。' : '提醒時間已結束，請更新狀態。', true);
      return;
    }
    const interval = Math.min(60000, 8000 * 2 ** failures);
    pollTimer = setTimeout(() => {
      if ((pending || confirming) && dialog.open && !document.hidden) manage('check', true);
    }, Math.min(interval, remaining + 500));
  }

  function showHandle(waiting, confirmation) {
    pending = waiting;
    confirming = !waiting && confirmation === 'sending';
    failures = 0;
    buttons();
    $('line-trip').textContent = ticket?.title || '這個分頁先前建立的提醒';
    $('line-bind').hidden = !pending || !ticket;
    $('line-check').textContent = pending ? '確認綁定' : '更新狀態';
    $('line-until').textContent = '有效至 ' + time(handle.expiresAt) + '（臺灣時間）';
    if (!pending) {
      if (ticket) ticket.code = '';
      $('line-chat').removeAttribute('href');
      $('line-code').textContent = '';
      if (confirming) return show('已綁定 LINE，正在傳送確認訊息…');
      const uncertain = confirmation === 'failed' || confirmation === 'unknown';
      show(uncertain
        ? '已綁定 LINE，但未能確認官方帳號的回覆。可在聊天室傳送「我的提醒」查詢狀態。'
        : '已綁定 LINE。關閉網站後仍可接收提醒，在聊天室傳「我的提醒」可查詢。');
      return;
    }
    if (!ticket?.code) {
      show('等待綁定。傳送後回到這裡確認，官方帳號的自動回覆不代表綁定成功。若沒有保留綁定碼，請取消後重新建立。');
      return;
    }
    const phrase = '綁定 ' + ticket.code;
    const until = Date.parse(ticket.bindBy);
    if (!Number.isFinite(until) || until <= Date.now()) {
      $('line-bind').hidden = true;
      show('綁定時間已到，請確認狀態或取消後重新建立。', true);
      return;
    }
    if ($('line-code').textContent !== phrase) $('line-copy').textContent = '複製';
    $('line-code').textContent = phrase;
    $('line-instructions').textContent = '請加入官方帳號' + (ticket.botId ? ' ' + ticket.botId : '')
      + ' 好友，再到一對一聊天室送出以下完整文字。請勿將綁定碼傳到群組。';
    const chat = $('line-chat');
    chat.hidden = !ticket.botId;
    if (ticket.botId) chat.href = 'https://line.me/R/oaMessage/' + encodeURIComponent(ticket.botId) + '/?' + encodeURIComponent(phrase);
    show('請在 ' + time(until) + ' 前送出，綁定碼最長有效 10 分鐘。傳送後回到這裡自動確認，官方帳號的自動回覆不代表綁定成功。');
  }

  // A GPS refresh can replace the route while the reminder dialog is open.
  // Snapshot the signed path together with its own stops, token and route index.
  function selectedTrip() {
    if (navigating) return window.tripNavigation?.reminderTrip?.() ?? null;
    return routes[chosen] && planner.classList.contains('showing-results') ? {
      title: $('trip-title').textContent + ' · ' + $('departure-text').textContent,
      supported: Boolean(backendPlan), blocked: routes[chosen].blocked,
      stops: fields.map(({selection}) => ({lat: selection.lat, lng: selection.lng})),
      planToken: backendPlan?.lineToken, routeIndex: chosen, path: routes[chosen].path, mode,
      departureAt: departure ? departure + ':00+08:00' : null,
    } : null;
  }

  function routeStillSelected() {
    if (!navigating) return true;
    const now = selectedTrip();
    if (now?.supported && !now.blocked && now.planToken === trip.planToken
      && now.routeIndex === trip.routeIndex && now.mode === trip.mode
      && now.stops.length === trip.stops.length && now.stops.every(({lat, lng}, i) =>
        lat === trip.stops[i].lat && lng === trip.stops[i].lng)
      && now.path.length === trip.path.length && now.path.every(([lat, lng], i) =>
        lat === trip.path[i][0] && lng === trip.path[i][1])) return true;
    ready = false;
    buttons();
    show('導航路線已更新、暫停或結束。請關閉後重新開啟提醒，核對路線再設定。', true);
    return false;
  }

  function open(event) {
    if (busy) return openDialog(dialog.id);
    navigating = event.currentTarget.id === 'nav-line' || Boolean(window.tripNavigation?.active);
    const selected = selectedTrip();
    trip = selected ? {
      ...selected,
      departureAt: navigating ? null : selected.departureAt,
      stops: selected.stops.map(({lat, lng}) => ({lat, lng})),
      path: selected.path.map(point => [...point]),
    } : null;
    if (handle) {
      $('line-bind').hidden = true;
      $('line-trip').textContent = ticket?.title || '這個分頁先前建立的提醒';
      manage('check');
    } else settings();
    openDialog(dialog.id);
  }

  function failure(error) {
    show(['TimeoutError', 'TypeError'].includes(error.name) ? '連線失敗或逾時，請再試一次。' : error.message, true);
  }

  create.addEventListener('click', async () => {
    if (!ready || busy || handle || !routeStillSelected()) return;
    const leadMinutes = navigating ? 0 : Number(lead.value);
    if (leadMinutes && Date.parse(trip.departureAt) - Date.now() < leadMinutes * 60000 + 30000) {
      configureTiming(false);
      return show('所選的提醒時間已過，請確認新的提前時間後再送出。', true);
    }
    if (!leadMinutes && !incidents.checked) return;
    busy = true;
    buttons();
    show('正在建立綁定碼…');
    try {
      const { stops, planToken, path, mode, departureAt, routeIndex } = trip;
      const result = await post('reminders', { stops, planToken, path, mode, departureAt, routeIndex, leadMinutes, incidents: incidents.checked });
      const { id, manageToken, expiresAt, code, botId, bindBy } = result;
      if (!routeStillSelected()) {
        // Do not expose a code for a superseded route. An unused code also expires on its own.
        await post('cancel', {id, manageToken}).catch(() => {});
        return;
      }
      handle = { id, manageToken, expiresAt, bindBy };
      ticket = { code, botId, bindBy, title: trip.title };
      try { sessionStorage.setItem(key, JSON.stringify(handle)); } catch { /* Tab memory only. */ }
      showHandle(true);
    } catch (error) { failure(error); }
    finally { busy = false; buttons(); scheduleCheck(); }
  });

  async function manage(action, automatic = false) {
    if (!handle || busy) return;
    clearTimeout(pollTimer);
    busy = true;
    buttons();
    if (!automatic) show(action === 'cancel' ? '正在取消提醒…' : '正在確認綁定…');
    try {
      const {id, manageToken} = handle;
      const result = await post(action, {id, manageToken});
      if (result.status === 'pending' || result.status === 'active') {
        if (result.expiresAt) handle.expiresAt = result.expiresAt;
        if (automatic && pending && result.status === 'pending' && !failures) return;
        showHandle(result.status === 'pending', result.confirmation);
      } else {
        pending = confirming = false;
        failures = 0;
        handle = ticket = null;
        $('line-chat').removeAttribute('href');
        $('line-code').textContent = '';
        try { sessionStorage.removeItem(key); } catch { /* Optional. */ }
        settings(result.status === 'cancelled' ? '已取消提醒。' : '提醒或綁定碼已到期。');
      }
    } catch (error) {
      if ((pending || confirming) && action === 'check') {
        failures = Math.min(3, failures + 1);
        show(confirming ? '已綁定 LINE，稍後會重新確認回覆狀態。' : '暫時無法確認綁定。稍後會自動重試，也可以點「確認綁定」。', true);
      } else failure(error);
    } finally { busy = false; buttons(); scheduleCheck(); }
  }

  $('line-open').addEventListener('click', open);
  $('line-manage').addEventListener('click', open);
  $('nav-line')?.addEventListener('click', open);
  $('line-check').addEventListener('click', () => manage('check'));
  $('line-cancel').addEventListener('click', () => manage('cancel'));
  $('line-schedule').addEventListener('click', () => openDialog('departure'));
  lead.addEventListener('change', () => configureTiming(false));
  incidents.addEventListener('change', buttons);
  $('line-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('line-code').textContent);
      $('line-copy').textContent = '已複製';
    } catch { show('請長按或選取綁定文字，再手動複製到官方帳號聊天室。'); }
  });
  dialog.addEventListener('close', () => clearTimeout(pollTimer));
  document.addEventListener('visibilitychange', () => {
    clearTimeout(pollTimer);
    if (dialog.open && !document.hidden && (pending || confirming)) manage('check');
  });

  async function restore() {
    const token = new URLSearchParams(location.hash.slice(1)).get('line');
    if (token == null) return;
    history.replaceState(history.state, '', location.pathname + location.search);
    const controller = routeController = new AbortController();
    setStatus(formStatus, '正在讀取 LINE 行程…');
    setBusy(true);
    try {
      const result = await post('open', { token }, controller.signal);
      if (controller.signal.aborted) return;
      if (fields.some(field => field.input.value)) {
        setStatus(formStatus, '已保留你輸入的地點。如需載入原行程，請重新開啟 LINE 連結。');
        return;
      }
      const points = result.stops.map(({ lat, lng }, i) => ({
        lat, lng, name: i === 0 ? '原出發地' : i === result.stops.length - 1 ? '原目的地' : '途經點 ' + i,
      }));
      selectMode(result.mode);
      setDeparture('');
      replaceFields(points);
      await planLiveTrip(null, true);
    } catch (error) {
      if (!controller.signal.aborted) setStatus(formStatus, '無法開啟 LINE 行程。連結可能已過期，請重新規劃。', true);
    } finally {
      if (routeController === controller) {
        routeController = undefined;
        setBusy(false);
      }
    }
  }
  restore();
})();
