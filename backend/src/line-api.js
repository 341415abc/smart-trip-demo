// A stateless access token lives only in this Worker instance, never in D1.
export function lineClient(fetcher) {
  let token, until = 0, channel;
  async function access(env) {
    if (channel === env.LINE_CHANNEL_ID && token && Date.now() < until) return token;
    const result = await fetcher('https://api.line.me/oauth2/v3/token', {
      // workerd rejects redirect: 'error'. Never forward credentials to a redirect.
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials',
        client_id: env.LINE_CHANNEL_ID, client_secret: env.LINE_CHANNEL_SECRET }).toString(),
    });
    if (!result.ok) throw new Error('LINE authorization unavailable');
    const data = await result.json();
    if (!data.access_token) throw new Error('LINE token missing');
    channel = env.LINE_CHANNEL_ID;
    until = Date.now() + (Math.min(900, Number(data.expires_in) || 900) - 60) * 1000;
    return token = data.access_token;
  }
  async function send(env, method, target, text, retryKey) {
    const bearer = await access(env);
    const response = await fetcher('https://api.line.me/v2/bot/message/' + method, {
      method: 'POST', signal: AbortSignal.timeout(7000), redirect: 'manual',
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json',
        ...(retryKey ? { 'X-Line-Retry-Key': retryKey } : {}) },
      body: JSON.stringify({ ...target, messages: [{ type: 'text', text }] }),
    });
    if (response.status === 401) token = null;
    if (response.status === 409 && retryKey && response.headers.get('x-line-accepted-request-id')) return;
    if (!response.ok) throw new Error('LINE delivery unavailable');
  }
  return {
    async reply(env, replyToken, text) {
      if (!replyToken) return 'unknown';
      try {
        await send(env, 'reply', { replyToken }, text);
        return 'accepted';
      } catch {
        // A timeout can also mean LINE accepted the request. Do not resend as a push.
        return 'unknown';
      }
    },
    push: (env, to, text, key) => send(env, 'push', { to }, text, key),
  };
}
