const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

// main.cjs talks to Electron. These tests load the real main process file with a
// stub in place of Electron so the IPC handlers can be exercised without a window.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-reply-test-'));
const handlers = {};
const sent = [];
const executed = [];
let identity = { name: '', phone: '', username: '', wid: '' };
let nextScriptResult = () => ({});

const electronStub = {
  app: {
    getPath: () => userData,
    getVersion: () => '1.0.1',
    whenReady: () => Promise.resolve(),
    on: () => {},
    quit: () => {}
  },
  BrowserWindow: class {
    constructor() {
      this.destroyed = false;
      this.webContents = {
        send: (_channel, message) => { sent.push(String(message)); },
        setUserAgent: () => {},
        on: () => {},
        reload: () => {},
        loadURL: () => {},
        executeJavaScript: async script => { executed.push(script); return nextScriptResult(script); }
      };
    }
    isDestroyed() { return this.destroyed; }
    show() {}
    focus() {}
    on() {}
    loadFile() {}
    loadURL() {}
  },
  ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
  shell: { openPath: async () => '' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: value => Buffer.from(String(value)),
    decryptString: value => Buffer.from(value).toString()
  }
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return electronStub;
  return originalLoad.call(this, request, parent, isMain);
};
require('../main.cjs');
Module._load = originalLoad;

const call = (channel, argument) => handlers[channel](null, argument);
// main.cjs creates the app window once Electron reports ready; wait for it so
// activity-log assertions can read what the app emits to the renderer.
const windowReady = new Promise(resolve => setTimeout(resolve, 50));
const replyWith = (script) => {
  if (script.includes('window.Store')) return identity;
  if (script.includes('paneFound')) return { inNodes: 1, rows: 1, paneFound: true };
  if (script.includes('labelOf')) return { found: true, rows: 1 };
  if (script.includes('chat-list')) return [{ name: 'مجموعة تجربة', preview: '@+201014888600 عايز السعر', mentionHint: true }];
  if (script.includes('message-in')) {
    return { diag: { inNodes: 1 }, item: { text: '@+201014888600 عايز السعر', sender: 'Ahmed', context: 'عضو: عايز السعر', mentions: [{ text: '@+201014888600', raw: '+201014888600', marked: true }] } };
  }
  if (script.includes('contenteditable')) return { ok: true, sent: false };
  return {};
};

test('first run: starting the monitor detects and saves the WhatsApp identity', async () => {
  await windowReady;
  await call('config:save', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'test-key', knowledge: 'الخدمة 100 جنيه', persona: 'رد بالمصري', selectedGroups: ['مجموعة تجربة'], autoSend: false, phone: '', selfName: '', selfUsername: '', selfWid: '' });
  await call('whatsapp:open');
  identity = { name: 'AbdelHakim', phone: '+201014888600', username: 'hakim', wid: '201014888600@s.whatsapp.net' };
  nextScriptResult = replyWith;

  const started = await call('monitor:set', true);
  assert.equal(started.active, true);
  assert.equal((await call('monitor:status')).active, true);

  const config = await call('config:load');
  assert.equal(config.phone, '+201014888600');
  assert.equal(config.selfName, 'AbdelHakim');
  await call('monitor:set', false);
});

test('no detectable identity: the monitor explains the problem instead of crashing', async () => {
  await call('config:save', { phone: '', selfName: '', selfUsername: '', selfWid: '' });
  identity = { name: '', phone: '', username: '', wid: '' };
  nextScriptResult = replyWith;

  await assert.rejects(() => call('monitor:set', true), error => {
    assert.doesNotMatch(error.message, /Assignment to constant/);
    assert.match(error.message, /لم يكشف هوية الحساب/);
    return true;
  });
});

test('ai:test reports the provider status when the body is not JSON', async () => {
  const original = global.fetch;
  global.fetch = async () => new Response('<html>401 Unauthorized</html>', { status: 401, headers: { 'content-type': 'text/html' } });
  await assert.rejects(
    () => call('ai:test', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'bad' }),
    /Groq رفض الطلب \(401\): <html>401 Unauthorized<\/html>/
  );
  global.fetch = original;
});

test('ai:test surfaces the provider error message', async () => {
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 });
  await assert.rejects(
    () => call('ai:test', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'bad' }),
    /Invalid API Key/
  );
  global.fetch = original;
});

test('ai:test succeeds with a valid provider answer', async () => {
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 });
  const result = await call('ai:test', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'good' });
  assert.match(result.message, /الاتصال ناجح/);
  global.fetch = original;
});

test('monitor tick: a mention is detected, the reply carries a timeout, and it is typed as a draft', async () => {
  await windowReady;
  await call('config:save', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'test-key', knowledge: 'سعر الخدمة 100 جنيه', persona: 'رد بالمصري', selectedGroups: ['مجموعة تجربة'], phone: '+201014888600', selfName: '', selfUsername: '', selfWid: '' });
  const original = global.fetch;
  let fetchInit = null;
  global.fetch = async (_url, init) => {
    fetchInit = init;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'أهلا بيك، الخدمة بـ100 جنيه.' } }] }), { status: 200 });
  };
  nextScriptResult = replyWith;
  executed.length = 0;
  sent.length = 0;

  await call('monitor:set', true);
  await new Promise(resolve => setTimeout(resolve, 2600));
  await call('monitor:set', false);

  assert.ok(fetchInit, 'the AI provider was called');
  assert.ok(fetchInit.signal instanceof AbortSignal, 'the provider request carries a timeout signal');
  assert.ok(executed.some(script => script.includes('contenteditable')), 'the reply was typed into the composer');
  assert.ok(sent.some(message => message.includes('اتكتب رد كمسودة')), 'the draft was written to the activity log');
  global.fetch = original;
});

test('a failing reply is retried instead of being dropped for good', async () => {
  await windowReady;
  await call('config:save', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'test-key', knowledge: 'سعر الخدمة 100 جنيه', persona: 'رد بالمصري', selectedGroups: ['مجموعة تجربة'], phone: '+201014888600' });
  const original = global.fetch;
  let attempts = 0;
  global.fetch = async () => { attempts += 1; return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 }); };
  nextScriptResult = replyWith;
  sent.length = 0;

  await call('monitor:set', true);
  await new Promise(resolve => setTimeout(resolve, 2600));
  await call('monitor:set', false);

  assert.equal(attempts, 1, 'one attempt, then the mention waits for the retry window');
  assert.ok(sent.some(message => message.includes('rate limited')), 'the provider reason reaches the activity log');
  global.fetch = original;
});
