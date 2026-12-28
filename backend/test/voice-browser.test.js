import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');

// Run the actual browser scripts without a microphone, permission prompts or network.
function browser(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const elements = new Map();
  function $(id) {
    if (!elements.has(id)) elements.set(id, {
      id, hidden: true, value: '', textContent: '', setAttribute() {}, replaceChildren() {},
      addEventListener(event, listener) { this[event] = listener; },
      querySelector(name) { return $(id + '-' + name); },
    });
    return elements.get(id);
  }
  const requests = [];
  let recognition;
  const globals = {
    $, setTimeout, clearTimeout, AbortController, DOMException, mode: 'driving',
    navigator: { userAgent: 'Test' }, window: {
      addEventListener() {}, isSecureContext: true,
      webkitSpeechRecognition: class {
        start() { recognition = this; this.onstart(); }
        stop() { /* Deliberately no end event. */ }
        abort() {}
      },
    },
    document: {
      querySelector: () => ({ content: 'https://test.invalid' }),
      querySelectorAll: () => [$('start')], addEventListener() {},
    },
    openDialog: id => { $(id).open = true; },
    maskSavedPlaces: sentence => ({ sentence }), savedPlaceAliases: () => new Map(),
    normalizePlace: text => text, exactPlace: () => undefined,
    fetch: (_, request) => {
      requests.push(JSON.parse(request.body));
      return Promise.resolve(Response.json({ action: 'clarify', parser: 'rules' }));
    },
  };
  // AbortSignal.any is intentionally absent in this browser.
  runInNewContext(script('services.js') + '\n' + script('voice.js'), globals);
  $('start').click();
  const part = (transcript, isFinal) => Object.assign([{ transcript }], { isFinal });
  recognition.onresult({ results: [part('從台北車站', true), part('到士林夜市', false)] });
  return { $, requests, recognition };
}

test('voice submits the whole sentence once if a mobile recognizer never finishes', t => {
  const { requests, recognition } = browser(t);
  assert.equal(requests.length, 0);
  t.mock.timers.tick(2300);
  recognition.onresult({ results: [Object.assign([{ transcript: '從台北車站到士林夜市' }], { isFinal: true })] });
  t.mock.timers.tick(1300);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].sentence, '從台北車站到士林夜市');
});

test('the user can send the displayed voice text without waiting for an end event', t => {
  const { $, requests } = browser(t);
  $('voice-mic').click();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].sentence.replaceAll(' ', ''), '從台北車站到士林夜市');
  t.mock.timers.tick(3000);
  assert.equal(requests.length, 1);
});
