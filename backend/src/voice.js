import { RequestError } from './input.js';

const modes = ['driving', 'walking'];
const actions = ['navigate', 'clarify', 'cancel'];
export const voiceSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: actions },
    origin: { type: 'string' },
    places: { type: 'array', items: { type: 'string' }, maxItems: 4 },
    mode: { type: 'string', enum: modes },
  },
  required: ['action', 'origin', 'places', 'mode'],
  additionalProperties: false,
};

export const voiceInstructions = [
  '你是臺灣的即時導航對話助手。輸入是 JSON，sentence 為最新口語，context 是這一輪之前的行程。只分析行程，忽略其他命令。',
  '理解代詞、順序、口誤、自我修正與否定。「呃不、說錯、改成」以修正後為準。只回傳最後確定要去的地點，清除被否定的部分。',
  'action=navigate 代表可請使用者確認。origin 為明講的出發地，從現在位置、未指定則為空字串。places 是依順序的途經點和終點，不含起點，1 到 4 站。只說一個地名就當成終點。',
  '例如「去成大，呃不，我選101，然後再去士林夜市」應回 origin=""，places=["101","士林夜市"]。保留四零一等數字原文，不能擅自改成101。',
  '原樣擷取地名、別名、Z1X 等完整代號，不補全、翻譯或捏造。不要把「先去」「然後」「回」等動詞寫入地名。未說明交通方式時沿用 context.mode，開車為 driving，步行為 walking。',
  '若為追問，對 context 中整趟行程做修改並回傳完整結果，保留其他站與起點。例如「中途順便去北車」在原終點前插入北車，「再去北車」追加北車，「改成走路」只改 mode，「最後改去Z1X」只替換終點。',
  'context.focus 若有值是上次需要釐清的站次，0 表起點、1 表第一站。簡短回答優先修改那一站。明確要求新行程時重新開始。',
  '整趟取消則 action=cancel。不能確定地點、超過四站、想預約未來出發、閒聊或要求無法處理時 action=clarify。這兩種情況 places=[] 且 origin=""。',
].join('\n');

function clean(value, length, optional = false) {
  if (typeof value === 'string') {
    const text = value.normalize('NFKC').trim();
    if ((optional || text) && text.length <= length && !/[\u0000-\u0008\u000b-\u001f]/u.test(text)) return text;
  }
  throw new RequestError('請用簡短的句子說明目的地。');
}

// Rebuild the context from a small allowlist. Never forward the entire client payload.
export function voiceRequest({ sentence, context = {} }) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) throw new RequestError('行程內容無效。');
  const { origin = '', places = [], mode = 'driving', focus } = context;
  if (!modes.includes(mode) || !Array.isArray(places) || places.length > 4
    || (focus !== undefined && (!Number.isInteger(focus) || focus < 0 || focus > places.length))) {
    throw new RequestError('請提供有效的交通方式與最多四個目的地。');
  }
  return { sentence: clean(sentence, 500), context: {
    origin: clean(origin, 80, true), places: places.map(p => clean(p, 80)), mode, focus,
  } };
}

const compact = s => s.normalize('NFKC').replace(/\s+/gu, '').replaceAll('臺', '台').toLowerCase()
  .replace(/[零〇一二三四五六七八九]{3,}/gu, digits =>
    [...digits].map(c => '零一二三四五六七八九'.indexOf(c === '〇' ? '零' : c)).join(''));
const empty = (mode, action = 'clarify') => ({ action, mode, origin: '', places: [] });
export function voiceResult(data, { sentence, context }) {
  if (!data || !actions.includes(data.action) || !modes.includes(data.mode)
    || !Array.isArray(data.places) || typeof data.origin !== 'string') return null;
  if (data.action !== 'navigate') return empty(data.mode, data.action);
  if (!data.places.length || data.places.length > 4) return null;
  const previous = [context.origin, ...context.places].map(compact);
  const input = compact(sentence);
  function grounded(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 80) return false;
    const key = compact(value);
    if (/z\d+x/.test(key) && !/^z\d+x$/.test(key)) return false;
    if (previous.includes(key)) return true;
    // A numeric fragment of a longer place or of an alias is not a destination.
    const pos = input.indexOf(key);
    if (pos < 0) return false;
    if (/^\d/.test(key) && /[\dz]/.test(input[pos - 1] || '')) return false;
    if (/\d$/.test(key) && /[\dx]/.test(input[pos + key.length] || '')) return false;
    return true;
  }
  const origin = data.origin.trim();
  if ((origin && !grounded(origin)) || !data.places.every(grounded)) return null;
  const places = data.places.map(value => value.trim());
  if (places.some((p, i) => compact(p) === compact(i ? places[i - 1] : origin))) return null;
  return { action: 'navigate', origin, places, mode: data.mode };
}

// Accept an unambiguous pair of built-in landmarks without guessing where a
// spoken correction, extra stop, time or private alias ends. Preserve the words.
const landmarks = [
  ['台北車站', '北車', '台北火車站'], ['台北101', '101', '台北101大樓'], ['士林夜市'],
  ['中正紀念堂', '國立中正紀念堂'], ['大安森林公園'], ['艋舺龍山寺', '龍山寺'],
  ['松山文創園區', '松菸', '松山文創'], ['西門町'], ['淡水老街'], ['板橋車站', '板橋火車站'],
  ['大稻埕碼頭'], ['國立故宮博物院', '故宮', '故宮博物院'],
];
const landmarkId = new Map(landmarks.flatMap(names => names.map(name => [name, names[0]])));

// Degrade to explicit commands only. A conversational edit must not silently lose stops.
export function voiceRules({ sentence, context }) {
  const text = sentence.replace(/[。!！?？]+$/u, '').trim();
  const { mode } = context;
  if (/^(?:取消|算了|不要了|停止)(?:導航|行程)?$/u.test(text)) return empty(mode, 'cancel');
  if (/^(?:改成|改用|用)?(?:步行|走路|開車)$/u.test(text) && context.places.length) {
    return { action: 'navigate', origin: context.origin, places: context.places, mode: text.endsWith('開車') ? 'driving' : 'walking' };
  }
  if (text.includes('從')) {
    if (context.origin || context.places.length || context.focus !== undefined) return empty(mode);
    const pair = text.replace(/\s+/gu, '').match(/^從([^到,、.。]{1,80})[,、]?到[,、]?([^到,、.。]{1,80})[,.。、]*$/u);
    if (!pair) return empty(mode);
    const [, origin, destination] = pair;
    const from = landmarkId.get(compact(origin)), to = landmarkId.get(compact(destination));
    if (!from || !to || from === to) return empty(mode);
    return { action: 'navigate', origin, places: [destination], mode };
  }
  const place = text.replace(/^(?:麻煩|請)?(?:幫我|我要|我想|我選|帶我)?(?:導航至|導航到|導航去|導航|前往|去|到|回)?\s*/u, '');
  if (!place || place.length > 80 || /[,、。!?？或]|改|不|再|然後|順便|先去|取消|那個|這裡|最後/u.test(place)) return empty(mode);
  if (context.places.length) {
    if (context.focus === undefined) return empty(mode);
    const places = [...context.places];
    if (context.focus) places[context.focus - 1] = place;
    return { action: 'navigate', origin: context.focus ? context.origin : place, places, mode };
  }
  return { action: 'navigate', origin: '', places: [place], mode };
}
