const enc = new TextEncoder();
function encode(bytes) {
  let result = '';
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(result);
}
const decode = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
export const random = () => encode(crypto.getRandomValues(new Uint8Array(24))).replaceAll('+','-').replaceAll('/','_');
export const digest = async value => encode(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value))));
const key = env => crypto.subtle.importKey('raw', decode(env.LINE_DATA_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
export async function seal(env, purpose, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(purpose) },
    await key(env), enc.encode(JSON.stringify(data)));
  return encode(iv) + '.' + encode(new Uint8Array(bytes));
}
export async function unseal(env, purpose, data) {
  const [iv, body] = data.split('.');
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv), additionalData: enc.encode(purpose) },
    await key(env), decode(body));
  return JSON.parse(new TextDecoder().decode(bytes));
}
