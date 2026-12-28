import { RequestError } from './input.js';

const encoder = new TextEncoder();
const denied = () => new RequestError('無法驗證 LINE 來源。', 401, 'line_signature_invalid');

export async function receiveLine(request, env, handle = async () => {}) {
  if (!env.LINE_CHANNEL_SECRET) throw new RequestError('LINE 尚未設定。', 503, 'line_unavailable');
  const signature = request.headers.get('x-line-signature');
  if (!signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) throw denied();
  if (!request.body) throw denied();
  // Preserve the exact bytes from LINE, including whitespace and UTF-8 sequences.
  const reader = request.body.getReader();
  const buffer = new Uint8Array(256 * 1024);
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > buffer.byteLength) {
      await reader.cancel();
      throw new RequestError('事件內容過長。', 413);
    }
    buffer.set(value, offset);
    offset += value.byteLength;
  }
  const raw = buffer.subarray(0, offset);
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.LINE_CHANNEL_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const mac = Uint8Array.from(atob(signature), char => char.charCodeAt(0));
  if (!await crypto.subtle.verify('HMAC', key, mac, raw)) throw denied();
  let data;
  try { data = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new RequestError('非有效 JSON。'); }
  if (!Array.isArray(data?.events)) throw new RequestError('缺少 LINE 事件。');
  for (const event of data.events) {
    if (!event || event.mode === 'standby' || event.source?.type !== 'user' || !event.source.userId) continue;
    await handle(event);
  }
  return { ok: true };
}
