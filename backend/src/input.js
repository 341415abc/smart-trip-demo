const minute = 60_000;
const day = 24 * 60 * minute;
const taipeiOffset = 8 * 60 * minute;

export class RequestError extends Error {
  constructor(message, status = 400, code = 'invalid_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function readJson(request) {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    throw new RequestError('請使用 application/json。', 415, 'unsupported_media_type');
  }
  const limit = 24_000;
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError('請提供資料。');
  const decoder = new TextDecoder();
  let bytes = 0;
  let value = '';
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    bytes += chunk.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new RequestError('輸入內容太長。', 413, 'payload_too_large');
    }
    value += decoder.decode(chunk, { stream: true });
  }
  try {
    const parsed = JSON.parse(value + decoder.decode());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* handled with a structured error below */ }
  throw new RequestError('JSON 格式有誤。');
}

export function getDeparture(value, now) {
  if (value == null || value === '') return now.toISOString();
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new RequestError('出發時間須包含日期、時間和時區。');
  }
  const time = Date.parse(value);
  // A timestamp selected during the current minute is equivalent to leaving now.
  if (!Number.isFinite(time) || time < now.getTime() - minute || time > now.getTime() + day) {
    throw new RequestError('請選擇現在起 24 小時內的時間。', 422, 'departure_outside_window');
  }
  return new Date(Math.max(time, now.getTime())).toISOString();
}

function parseNumber(word) {
  const digits = [...'零一二三四五六七八九'];
  const normalized = word.replaceAll('兩', '二').replaceAll('〇', '零');
  if (/^\d+$/.test(normalized)) return Number(normalized);
  if (normalized.includes('十')) {
    const [tens, units] = normalized.split('十');
    return (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
  }
  return digits.indexOf(normalized);
}

export function getSentence(value) {
  if (typeof value !== 'string' || value.trim().length < 5 || value.length > 500) {
    throw new RequestError('請輸入一句包含起點及目的地的行程。');
  }
  return value.normalize('NFKC').trim();
}

export function parseSentence(value, now) {
  let sentence = getSentence(value);
  let departureAt = null;
  const timePattern = /^(今天|明天)?\s*(早上|上午|中午|下午|傍晚|晚上)?\s*([0-9零〇一二兩三四五六七八九十]{1,3})\s*(?:[:：]\s*(\d{2})|點\s*(半|[0-9零〇一二兩三四五六七八九十]{1,3}分)?)(?:\s*[，,、]\s*|\s*)/;
  const match = timePattern.exec(sentence);
  if (match) {
    const [, dayWord, period, h, m, minutesWord] = match;
    let hour = parseNumber(h);
    const minutes = m ? Number(m) : minutesWord === '半' ? 30 : minutesWord ? parseNumber(minutesWord.slice(0, -1)) : 0;
    if (hour < 0 || hour > 23 || minutes < 0 || minutes > 59 || (period && (hour < 1 || hour > 12))) {
      throw new RequestError('一句話裡的出發時間有誤。', 422, 'invalid_departure');
    }
    if (['下午', '傍晚', '晚上'].includes(period) && hour < 12) hour += 12;
    if (['早上', '上午'].includes(period) && hour === 12) hour = 0;
    const today = new Date(now.getTime() + taipeiOffset + (dayWord === '明天' ? day : 0));
    today.setUTCHours(hour, minutes, 0, 0);
    departureAt = getDeparture(new Date(today.getTime() - taipeiOffset).toISOString(), now);
    sentence = sentence.slice(match[0].length).trim();
  } else if (/^(?:後天|明天|今天|下週|下周|星期|週[一二三四五六日天])/.test(sentence)) {
    throw new RequestError('請在日期後輸入明確時間，例如「明天下午 5 點」。', 422, 'invalid_departure');
  }
  const from = sentence.match(/^(?:我要|我想|我)?\s*(?:現在\s*)?(?:從|由)\s*(.+)$/);
  if (!from) throw new RequestError('請用「從起點出發，先去途經點，再到終點」或「從起點到終點」。', 422, 'needs_confirmation');
  const route = from[1]
    .replace(/(?:出發[，,、。\s]*)?(?:(?:然後|接著|最後)\s*)?(?:再|在)?\s*(?:返回|回)(?:到|去)?\s*(?=["「『]?\s*(?:(?:地點)?Z\d+X|(?:我的)?(?:我家|住家|家裡|家))(?=$|[\s"」』，,、。！？!?]))/giu, '→')
    .replace(/出發(?:[，,、。\s]*)/u, '→')
    .replace(/[，,、]\s*(?=(?:先|然後|接著|最後|再)?\s*(?:到|去|經過|前往))/gu, '→')
    .replace(/\s*→\s*/gu, '→')
    .replace(/(?<!→)\s*(?:先|然後|接著|最後|再)\s*(?:到|去|經過|前往)/gu, '→');
  const stops = route.split(/\s*(?:→(?:\s*(?:先|然後|接著|最後|再)?\s*(?:到|去|經過|前往))?|到|前往)\s*/u)
    .map(part => part.trim()
      .replace(/^(?:先|然後|接著|最後|再)?\s*(?:到|去|經過|前往)/u, '')
      .replace(/[。！？!?，,、]+$/u, '').trim());
  if (stops.length < 2 || stops.length > 5 || stops.some(stop => !stop || stop.length > 80)) {
    throw new RequestError('請確認句子內有起點、終點，最多可有三個途經點。', 422, 'needs_confirmation');
  }
  return { places: stops, departureAt, status: 'needs_confirmation' };
}

export function validateStops(stops, districtForPoint) {
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > 5) {
    throw new RequestError('請提供起點及終點，最多可有三個途經點。');
  }
  return stops.map((stop, i) => {
    const { name, lat, lng } = stop ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 120
      || !Number.isFinite(lat) || !Number.isFinite(lng)) throw new RequestError('有地點尚未確認。');
    const district = districtForPoint(lat, lng);
    if (!district) throw new RequestError('完整路況與氣象分析目前僅支援所有停靠點都在臺北市的行程。', 422, 'outside_taipei');
    if (i > 0 && stops[i - 1].lat === lat && stops[i - 1].lng === lng) {
      throw new RequestError('相鄰的地點必須不同。');
    }
    return { name: name.trim(), lat, lng, district };
  });
}

export function readBounds(value) {
  if (value == null) return null;
  const parts = value.split(',');
  const [west, south, east, north] = parts.map(Number);
  if (parts.length !== 4 || parts.some(part => !part.trim() || !Number.isFinite(Number(part)))
    || west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) {
    throw new RequestError('bbox 順序為西經度、南緯度、東經度、北緯度。');
  }
  return { west, south, east, north };
}
