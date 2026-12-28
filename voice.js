'use strict';

// Only hand off the selected stops when the user chooses navigation or planning.
(() => {
  const dialog = $('voice');
  const confirm = $('voice-confirm');
  const planLine = $('voice-line');
  const external = $('voice-external');
  const mic = $('voice-mic');
  const audio = $('voice-audio');
  const form = $('voice-form');
  const text = $('voice-text');
  const transcript = $('voice-transcript');
  const response = $('voice-response');
  const stops = $('voice-stops');
  const options = $('voice-options');
  const engine = $('voice-engine');
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  const synth = window.speechSynthesis;
  const canListen = window.isSecureContext && typeof Speech === 'function';
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const inLine = /\bLine\//i.test(navigator.userAgent);
  if (inLine) external.href = location.origin + location.pathname + '?openExternalBrowser=1';
  const aliases = new Map();
  const resolved = new Map();
  let route;
  let target;
  let choices;
  let controller;
  let listener;
  let spoken;
  let listeningTimer;
  let startTimer;
  let finalTimer;
  let endTimer;
  let replyTimer;
  let autoReplies;
  let readAloud = Boolean(synth && window.SpeechSynthesisUtterance);

  function resetTarget() {
    confirm.hidden = planLine.hidden = $('voice-handoff').hidden = true;
    target = null;
    stops.hidden = options.hidden = true;
    stops.replaceChildren();
    options.replaceChildren();
  }

  function showText(show) {
    form.hidden = !show;
    $('voice-keyboard').setAttribute('aria-expanded', String(show));
    $('voice-keyboard').textContent = show ? '收起鍵盤' : '鍵盤輸入';
  }

  function micState(active) {
    mic.setAttribute('aria-pressed', String(active));
    mic.querySelector('span').textContent = active ? '結束收音' : route?.places.length ? '繼續說' : '再說一次';
  }

  function stopAudio() {
    clearTimeout(replyTimer);
    if (spoken) {
      spoken.onend = null;
      spoken = null;
      synth.cancel();
    }
  }

  function stopListening() {
    clearTimeout(startTimer);
    clearTimeout(endTimer);
    endTimer = null;
    clearTimeout(listeningTimer);
    clearTimeout(finalTimer);
    const old = listener;
    listener = null;
    if (old) {
      old.onend = old.onresult = old.onerror = old.onstart = old.onspeechend = null;
      try { old.abort(); } catch { /* Already stopped. */ }
    }
    micState(false);
  }

  function interrupt(keepOptions = false) {
    controller?.abort();
    controller = null;
    stopListening();
    stopAudio();
    if (!keepOptions || !choices || !confirm.hidden) resetTarget();
  }

  function reply(message, speech = message, follow = false) {
    response.textContent = message;
    micState(false);
    stopAudio();
    if (!readAloud || !speech || document.hidden || !dialog.open) return;
    try {
      const phrase = new SpeechSynthesisUtterance(speech);
      phrase.lang = 'zh-TW';
      phrase.rate = 1;
      spoken = phrase;
      phrase.onend = () => {
        if (spoken !== phrase) return;
        spoken = null;
        if (follow && autoReplies > 0 && dialog.open && !document.hidden && form.hidden) {
          autoReplies--;
          replyTimer = setTimeout(() => listen(false), 350);
        }
      };
      phrase.onerror = () => { if (spoken === phrase) spoken = null; };
      synth.speak(phrase);
    } catch { spoken = null; }
  }

  function cleanup() {
    interrupt();
    aliases.clear();
    resolved.clear();
    route = choices = null;
    transcript.textContent = response.textContent = text.value = '';
    transcript.hidden = true;
    external.hidden = true;
    autoReplies = 0;
  }

  function captureError(reason) {
    stopListening();
    const message = {
      'not-allowed': '請在瀏覽器的網站設定允許麥克風與語音辨識，再按「再說一次」。',
      'service-not-allowed': '瀏覽器未能啟動語音辨識。',
      'audio-capture': '找不到可用的麥克風，請檢查裝置或改用鍵盤。',
      'no-speech': '沒有聽清楚，請再說一次目的地。',
      network: '語音辨識連線失敗，請檢查網路後再試。',
      unsupported: '這個瀏覽器無法使用網頁語音辨識。',
      timeout: '麥克風沒有啟動，請確認已允許網站使用麥克風。',
      paused: '收音已暫停，回到網頁後請重新按麥克風。',
    }[reason] || '語音辨識已中斷，請重試。';
    const tips = inLine ? '請用外部瀏覽器開啟，或點下方欄位用鍵盤麥克風聽寫。'
      : apple && ['service-not-allowed','unsupported','timeout','not-allowed'].includes(reason)
        ? '請用 Safari 開啟並確認 Siri 已啟用，也可點下方欄位用鍵盤聽寫。'
        : '也可點下方欄位，用鍵盤的麥克風聽寫或打字。';
    external.hidden = !inLine;
    showText(true);
    engine.textContent = '等待輸入';
    reply(message + tips, '');
  }

  function finishListening() {
    const current = listener;
    if (!current || endTimer != null) return;
    clearTimeout(listeningTimer);
    clearTimeout(finalTimer);
    clearTimeout(startTimer);
    // Some phones emit another result from stop() without ever firing end.
    // Those callbacks must not keep extending the deadline.
    endTimer = setTimeout(() => {
      if (listener === current) current.onend?.();
    }, 1200);
    try { current.stop(); } catch { /* Wait for onend. */ }
  }

  function listen(manual) {
    if (!dialog.open || document.hidden) return;
    interrupt(true);
    if (!canListen) return captureError('unsupported');
    external.hidden = true;
    showText(false);
    if (manual) autoReplies = 1;
    transcript.textContent = '';
    transcript.hidden = true;
    engine.textContent = '正在啟動麥克風';
    response.textContent = choices?.prompt || (manual
      ? (route.places.length ? '想怎麼調整行程？' : '想去哪裡？可以說「帶我去台北 101」。')
      : '請說出完整地點名稱。');
    micState(true);
    try {
      const recog = new Speech();
      listener = recog;
      recog.lang = 'zh-TW';
      recog.interimResults = true;
      recog.continuous = false;
      recog.maxAlternatives = 1;
      let heard = '', started = false, complete = false;
      const startedListening = () => {
        if (listener !== recog || started) return;
        started = true;
        clearTimeout(startTimer);
        engine.textContent = '正在聆聽';
        listeningTimer = setTimeout(finishListening, 20000);
      };
      recog.onstart = startedListening;
      recog.onspeechend = () => {
        if (listener !== recog || endTimer != null) return;
        clearTimeout(finalTimer);
        finalTimer = setTimeout(finishListening, 1300);
      };
      recog.onresult = event => {
        if (listener !== recog) return;
        startedListening();
        const results = Array.from(event.results);
        const phrase = results.map(row => row[0]?.transcript || '').join(' ').trim();
        const isFinal = results.every(row => row.isFinal);
        if (!phrase || (phrase === heard && (complete || !isFinal))) return;
        complete = isFinal;
        heard = phrase;
        transcript.textContent = heard;
        transcript.hidden = false;
        mic.querySelector('span').textContent = '用這句規劃';
        response.textContent = '停頓後會自動規劃，也可以按「用這句規劃」。';
        if (endTimer != null) return;
        // Mobile engines can stop after interim results or finalize only the first clause.
        clearTimeout(finalTimer);
        finalTimer = setTimeout(finishListening, complete ? 750 : 2200);
      };
      recog.onerror = event => {
        if (listener !== recog) return;
        if (heard && endTimer != null && ['aborted', 'no-speech'].includes(event.error)) return recog.onend();
        if (heard) text.value = heard;
        captureError(event.error);
      };
      recog.onend = () => {
        if (listener !== recog) return;
        stopListening();
        if (heard && !document.hidden) submit(heard, true);
        else captureError('no-speech');
      };
      startTimer = setTimeout(() => {
        if (listener === recog && !started) captureError('timeout');
      }, 10000);
      recog.start();
    } catch { captureError('service-not-allowed'); }
  }

  // Keep alias IDs stable when the user adds, drops or reorders stops in later turns.
  function maskTurn(sentence) {
    if (/z\s*\d+\s*x/i.test(sentence)) throw new Error('請直接說地名或常用地點名稱。');
    const masked = maskSavedPlaces(sentence, savedPlaceAliases());
    return masked.sentence.replace(/Z\d+X/gi, key => {
      const item = masked.tokens.get(placeKey(key));
      if (!item) throw new Error('請再說一次完整地名。');
      for (const [token, place] of aliases) if (place === item.place) return token;
      const token = 'Z' + (aliases.size + 1) + 'X';
      aliases.set(token, item.place);
      return token;
    });
  }

  function placeLabel(raw) {
    return aliases.get(raw.toUpperCase())?.name || raw;
  }

  function directPlace(query) {
    const popular = normalizePlace(query).replace(/^(台北)?(?:一零一|一〇一|一百零一|幺零幺|101)(?:大樓)?$/u, '101');
    return exactPlace(popular);
  }

  function matchKey(name) {
    return normalizePlace(name).replace(/[·,，號]/gu, '').replaceAll('之', '-');
  }

  async function locatePlace(raw, signal) {
    const saved = aliases.get(raw.toUpperCase());
    if (!saved && /^(?:我的)?(?:住家|我家|家裡|家|學校|公司|宿舍)$/u.test(raw)) {
      return { prompt: '還沒有設定「' + raw + '」。請說出地點全名，或先儲存常用地點。' };
    }
    const query = saved?.address || raw;
    const local = directPlace(query);
    if (local) return { point: local };
    if (!saved && /^[\d零〇一二三四五六七八九十百千兩]+$/u.test(normalizePlace(query))) {
      return { prompt: '「' + query + '」是哪個地方？請補充縣市或完整地名。' };
    }
    if (!saved && /^(?:這裡|這個|那個|那裡|附近|那邊|那個地方|目的地|現在位置|目前位置)$/u.test(query)) {
      return { prompt: '請說出想去的地點全名。' };
    }
    const search = query === '成大' ? '國立成功大學' : query;
    const matches = await liveServices.search(search, signal);
    const key = matchKey(search);
    const exact = matches.filter(p => {
      const name = matchKey(p.name), address = matchKey(p.address);
      return name === key || address === key || (address + name).endsWith(key) || address.endsWith(key);
    });
    if (exact.length === 1) return { point: exact[0] };
    const list = (exact.length ? exact : matches).slice(0, 3);
    const label = saved?.name || raw;
    if (!list.length) return { prompt: '找不到「' + label + '」，請補充縣市或換個名稱。' };
    const prompt = list.length === 1 ? '找到一個相似地點，是這裡嗎？可說「第一個」或重說地名。'
      : '「' + label + '」有幾個可能，請說第幾個，或補充完整地名。';
    return { prompt, list };
  }

  function showChoices(pending, allowReply) {
    if (!pending.source) pending.source = engine.textContent;
    choices = pending;
    const list = pending.list || [];
    options.hidden = !list.length;
    const labels = list.map((point, i) => {
      const description = point.name + ' · ' + point.address;
      options.append(action((i + 1) + '  ' + description, () => chooseCandidate(point)));
      return '第' + (i + 1) + '個，' + (aliases.has(pending.raw.toUpperCase()) ? '已存地點附近' : description);
    });
    reply(pending.prompt, [pending.prompt, ...labels].join('。'), allowReply);
  }

  function chooseCandidate(point) {
    if (!choices?.list?.includes(point)) return;
    engine.textContent = choices.source;
    resolved.set(choices.raw, point);
    choices = null;
    interrupt();
    const work = controller = new AbortController();
    resolveStops(work.signal, false).catch(err => fail(err, work.signal));
  }

  function renderTarget(points) {
    const names = [route.origin, ...route.places];
    const labels = points.map((point, i) => {
      const alias = aliases.get(names[i].toUpperCase());
      const label = point ? alias?.name || point.name : '目前位置';
      const item = node('li');
      const kind = i === 0 ? '起點' : i === points.length - 1 ? '終點' : '途經';
      item.append(node('span', kind), placeCopy(label, point?.address || '由智慧出遊取得目前位置'));
      stops.append(item);
      return label;
    });
    target = points.map((point, i) => {
      const saved = aliases.get(names[i].toUpperCase());
      return saved ? { ...point, name: saved.name, localAlias: true } : point;
    });
    confirm.hidden = planLine.hidden = $('voice-handoff').hidden = stops.hidden = false;
    external.hidden = true;
    const travel = route.mode === 'walking' ? '步行' : '開車';
    const description = '從' + labels[0] + '出發，' + (labels.length > 2 ? '經過' + labels.slice(1, -1).join('、') + '，' : '')
      + travel + '到' + labels.at(-1) + '。';
    reply(travel + '前往 ' + labels.at(-1), description + '請確認後再出發。');
    dialog.scrollTop = 0;
  }

  async function resolveStops(signal, allowReply) {
    const names = [route.origin, ...route.places];
    const points = [];
    for (const [i, raw] of names.entries()) {
      if (!raw) { points.push(null); continue; }
      let point = resolved.get(raw);
      if (!point) {
        const found = await locatePlace(raw, signal);
        checkTripSignal(signal);
        if (!found.point) {
          showChoices({ ...found, raw, index: i }, allowReply);
          return;
        }
        point = found.point;
        resolved.set(raw, point);
      }
      if (points.at(-1)?.lat === point.lat && points.at(-1)?.lng === point.lng) {
        showChoices({ raw, index: i, prompt: '相鄰兩站相同，請說要改去哪裡。' }, allowReply);
        return;
      }
      points.push(point);
    }
    checkTripSignal(signal);
    renderTarget(points);
  }

  function fail(error, signal) {
    if (signal.aborted) return;
    resetTarget();
    engine.textContent = '尚未完成';
    reply(error.name === 'TimeoutError' || error.name === 'TypeError' ? '連線逾時或無法連線，請再試一次。' : error.message);
  }

  // When the parser stalls, only accept a first-turn command that matches
  // known landmarks in full. Never discard a stop or infer a conversational edit.
  function exactCommand(sentence, context) {
    if (context.origin || context.places.length || context.focus != null) return null;
    const clean = sentence.normalize('NFKC').replace(/\s+/gu, '').replace(/[.!?。！？]+$/u, '');
    const pair = clean.match(/^[從从由](.+?)[,、]?(?:到|去|前往)(.+)$/u);
    const origin = pair ? pair[1] : '';
    const place = pair ? pair[2] : clean.replace(/^(?:請)?(?:幫我|我要|帶我)?(?:導航到|前往|去|到)?/u, '');
    const from = origin && directPlace(origin), to = directPlace(place);
    if ((origin && !from) || !to || from === to) return null;
    return { parser: 'local', action: 'navigate', origin, places: [place], mode: context.mode };
  }

  async function parseTurn(sentence, context, signal) {
    const known = exactCommand(sentence, context);
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const deadline = known ? setTimeout(cancel, 4000) : null;
    try {
      const data = await backendApi.post('parse', { parser: 'voice', sentence, context }, request.signal);
      return known && data.action === 'clarify' ? known : data;
    } catch (error) {
      if (signal.aborted || !known) throw error;
      return known;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', cancel);
    }
  }

  async function submit(sentence, byVoice) {
    if (!sentence.trim() || !dialog.open) return;
    interrupt();
    transcript.hidden = false;
    transcript.textContent = '你說「' + sentence + '」';
    const clean = sentence.normalize('NFKC').replace(/[\s,，。!！?？]/gu, '');
    if (/^(?:取消|不要了|停止|算了)(?:導航|行程)?$/u.test(clean)) return dialog.close();
    const ordinal = clean.match(/^(?:我選|選|是|就)?第?([123一二三兩])(?:個|家|間|站)?$/u);
    if (choices?.list && ordinal) {
      const index = Number(ordinal[1]) || ({ 一: 1, 二: 2, 兩: 2, 三: 3 })[ordinal[1]];
      const point = choices.list[index - 1];
      if (point) return chooseCandidate(point);
      return showChoices(choices, false);
    }
    engine.textContent = '正在理解行程';
    response.textContent = '正在確認你的意思…';
    const { signal } = controller = new AbortController();
    const waiting = setTimeout(() => {
      if (!signal.aborted && engine.textContent === '正在理解行程') response.textContent = 'Gemini 還在處理，可以稍候或取消。';
    }, 4200);
    try {
      const context = { ...route, ...(choices ? { focus: choices.index } : {}) };
      const data = await parseTurn(maskTurn(sentence), context, signal);
      checkTripSignal(signal);
      engine.textContent = data.parser === 'gemini' ? 'Gemini 已解析' : data.parser === 'local' ? '已比對內建地標' :
        ({ private_input: '隱私保護 · 規則解析', rate_limited: 'Gemini 額度受限 · 規則解析' })[data.fallback] || 'Gemini 暫時無法使用 · 規則解析';
      if (data.action === 'cancel') return dialog.close();
      if (data.action !== 'navigate' || !Array.isArray(data.places) || !data.places.length || data.places.length > 4) {
        const prompt = data.parser === 'gemini' ? '想去哪裡？請說完整地名，最多可加三個途經點。'
          : '請說一個目的地，或說「從台北車站到士林夜市」這類明確的行程。';
        return reply(prompt, prompt, byVoice && data.parser === 'gemini');
      }
      if ([data.origin, ...data.places].some(p => /z\d+x/i.test(p) && !aliases.has(p.toUpperCase()))) {
        return reply('無法確定常用地點，請再說一次。');
      }
      route = { origin: data.origin, places: data.places, mode: data.mode };
      choices = null;
      response.textContent = '正在找' + placeLabel(route.places.at(-1)) + '…';
      await resolveStops(signal, byVoice);
    } catch (err) { fail(err, signal); }
    finally { clearTimeout(waiting); }
  }

  for (const button of document.querySelectorAll('.voice-start')) button.addEventListener('click', () => {
    cleanup();
    route = { origin: '', places: [], mode };
    mic.hidden = !canListen;
    $('voice-keyboard').hidden = !canListen;
    audio.hidden = !synth || !window.SpeechSynthesisUtterance;
    openDialog('voice');
    listen(true);
  });
  mic.addEventListener('click', () => {
    if (!listener) return listen(true);
    if (!transcript.hidden && transcript.textContent.trim()) return submit(transcript.textContent, true);
    finishListening();
  });
  audio.addEventListener('click', () => {
    readAloud = !readAloud;
    audio.setAttribute('aria-pressed', String(readAloud));
    audio.textContent = readAloud ? '語音回覆開啟' : '語音回覆關閉';
    if (!readAloud) stopAudio();
  });
  $('voice-keyboard').addEventListener('click', () => {
    if (listener) {
      if (!transcript.hidden) text.value = transcript.textContent;
      stopListening();
      engine.textContent = '等待輸入';
      response.textContent = '請輸入想去的地點。';
    }
    stopAudio();
    showText(form.hidden);
    if (!form.hidden) text.focus();
  });
  text.addEventListener('input', () => {
    if (!text.value.trim() || (!controller && confirm.hidden)) return;
    interrupt(true);
    engine.textContent = '等待輸入';
    response.textContent = choices?.prompt || '請送出新的導航需求。';
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const sentence = text.value.trim();
    if (!sentence) return;
    text.value = '';
    text.blur();
    submit(sentence, false);
  });
  $('voice-cancel').addEventListener('click', () => dialog.close());
  confirm.addEventListener('click', () => {
    if (!target || confirm.hidden) return;
    const points = target;
    const travel = route.mode;
    stopAudio();
    dialog.close();
    window.tripNavigation.begin(points, travel, readAloud);
  });
  planLine.addEventListener('click', () => {
    if (!target || planLine.hidden) return;
    const points = target;
    const travel = route.mode;
    stopAudio();
    dialog.close();
    selectMode(travel);
    replaceFields(points.map(point => point || { name: '' }));
    openPlanner();
    // Preserve a previously selected future departure. Starting GPS navigation
    // remains a separate one-tap action for immediate departure.
    if (points[0]) planForLine();
    else locate(fields[0], planForLine);
  });
  dialog.addEventListener('close', () => { if (!dialog.open) cleanup(); });
  document.addEventListener('visibilitychange', () => {
    if (!dialog.open || !document.hidden) return;
    stopAudio();
    if (listener) {
      if (!transcript.hidden) text.value = transcript.textContent;
      captureError('paused');
    }
  });
  window.addEventListener('pagehide', () => { if (dialog.open) dialog.close(); cleanup(); });
})();
