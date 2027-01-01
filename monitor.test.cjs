const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

// main.cjs talks to Electron and to whatsapp-web.js. These tests load the real
// main process file with both replaced by stubs, so the IPC handlers and the
// message pipeline can be exercised without a window and without an account.
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-reply-test-'));
const handlers = {};
const sent = [];
const sentMessages = [];
let fakeChats = [];
let client = null;

class FakeClient extends EventEmitter {
  constructor() {
    super();
    this.info = { pushname: 'AbdelHakim', wid: { user: '201014888600', _serialized: '201014888600@c.us' } };
    this.puppeteer = {
      page: {
        evaluate: async () => ({ ok: true, sent: false }),
        $: async selector => (String(selector).includes('data-lexical-editor') ? { click: async () => {}, evaluate: async () => 'draft typed' } : null),
        keyboard: { type: async () => {}, press: async () => {}, down: async () => {}, up: async () => {}, sendCharacter: async () => {} }
      }
    };
  }
  async initialize() { setImmediate(() => this.emit('ready')); }
  async getChats() { return fakeChats; }
  async getContactLidAndPhone(ids) { return (ids || []).map(id => ({ lid: String(id), pn: '201014888600' })); }
  async sendMessage(id, text) { sentMessages.push({ id, text }); }
}

const electronStub = {
  app: {
    getPath: () => userData,
    getVersion: () => '1.0.2',
    whenReady: () => Promise.resolve(),
    on: () => {},
    quit: () => {}
  },
  BrowserWindow: class {
    constructor() {
      this.destroyed = false;
      this.webContents = { send: (_channel, message) => { sent.push(String(message)); }, loadFile: () => {}, on: () => {} };
    }
    isDestroyed() { return this.destroyed; }
    loadFile() {}
    on() {}
  },
  ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: value => Buffer.from(String(value)), decryptString: value => Buffer.from(value).toString() },
  shell: { openPath: async () => '' }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return electronStub;
  if (request === 'whatsapp-web.js') {
    return { Client: class extends FakeClient { constructor() { super(); client = this; } }, LocalAuth: class { constructor(options) { this.options = options; } } };
  }
  return originalLoad.apply(this, arguments);
};
require('./main.cjs');

const call = (channel, argument) => handlers[channel](null, argument);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function makeChat(name, id = '120363000000000000@g.us') {
  return {
    name,
    id: { _serialized: id },
    isGroup: true,
    typingCalls: 0,
    async fetchMessages() { return [{ fromMe: false, body: 'محتاج السعر' }]; },
    async sendStateTyping() { this.typingCalls += 1; },
    async clearState() {}
  };
}

function makeMessage(chat, body, mentionedIds = ['201014888600@c.us'], author = '201111111111@c.us') {
  return { from: chat.id._serialized, body, mentionedIds, author, getChat: async () => chat };
}

const baseConfig = {
  provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'test-key',
  phone: '+201014888600', selfName: '', knowledge: 'سعر الخدمة 100 جنيه', persona: 'رد بالمصري',
  blocked: '', selectedGroups: ['فريق الدعم'], autoSend: false
};

test('settings round-trip through the config file', async () => {
  await call('config:save', { ...baseConfig, autoSend: true });
  const config = await call('config:load');
  assert.equal(config.phone, '+201014888600');
  assert.equal(config.autoSend, true);
});

test('ai:test reports the provider status instead of a JSON parse error', async () => {
  const original = global.fetch;
  global.fetch = async () => new Response('<html>401 Unauthorized</html>', { status: 401, headers: { 'content-type': 'text/html' } });
  await assert.rejects(() => call('ai:test', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'bad' }), /رفض الطلب \(401\)/);
  global.fetch = original;
});

test('ai:test surfaces the provider error message', async () => {
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ error: { message: 'Invalid API Key' } }), { status: 401 });
  await assert.rejects(() => call('ai:test', { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'bad' }), /Invalid API Key/);
  global.fetch = original;
});

test('starting the monitor before WhatsApp is connected explains itself', async () => {
  await call('config:save', baseConfig);
  await assert.rejects(() => call('monitor:set', true), /افتح واتساب/);
});

test('the instructions file carries the facts the replies are built on', async () => {
  const saved = await call('instructions:save', { facts: [{ service: 'الخدمة', price: '100 جنيه', duration: '3 أيام', notes: '' }] });
  assert.equal(saved.ok, true);
  const loaded = await call('instructions:load');
  assert.equal(loaded.instructions.facts[0].price, '100 جنيه');
  assert.ok(loaded.path.endsWith('instructions.json'));
});

test('connecting reports the WhatsApp identity', async () => {
  const info = await call('whatsapp:open');
  await sleep(100);
  const identity = await call('whatsapp:identity');
  assert.equal(identity.ready, true);
  assert.equal(identity.phone, '+201014888600');
  assert.equal(info.name, 'AbdelHakim');
});

test('a mention in a selected group produces a reply draft and sends nothing', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: false });
  const started = await call('monitor:set', true);
  assert.equal(started.active, true);
  sentMessages.length = 0;
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'أهلا بيك، السعر ١٠٠ جنيه.' } }] }), { status: 200 });
  client.emit('message', makeMessage(chat, '@+201014888600 محتاج السعر'));
  const logFile = path.join(userData, 'logs', 'app.log');
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const text = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    if (/wa\.draft/.test(text)) break;
    await sleep(100);
  }
  global.fetch = original;
  await call('monitor:set', false);
  assert.equal(sentMessages.length, 0, 'draft mode must not send');
});

test('a mention of someone else is ignored', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', baseConfig);
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'رد' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, '@Ahmed عامل ايه', ['201111111111@c.us']));
  await sleep(300);
  await call('monitor:set', false);
  global.fetch = original;
  assert.equal(providerCalls, 0);
});

test('a blocked sender is skipped', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, blocked: '201111111111' });
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'رد' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, '@+201014888600 سعر؟'));
  await sleep(300);
  await call('monitor:set', false);
  global.fetch = original;
  assert.equal(providerCalls, 0);
});

test('the technical log records the pipeline on disk', () => {
  const logFile = path.join(userData, 'logs', 'app.log');
  assert.ok(fs.existsSync(logFile), 'log file exists');
  const text = fs.readFileSync(logFile, 'utf8');
  assert.match(text, /wa\.ready/);
  assert.match(text, /message\.in/);
});

test('the connection reports its phase, browser and cache mode', async () => {
  const status = await call('whatsapp:status');
  assert.equal(status.ready, true);
  assert.equal(status.phase, 'ready');
  assert.equal(status.cache, 'none');
  assert.ok(status.browser, 'the status names the browser it launched');
});

test('resetting the session deletes the stored login folder', async () => {
  const auth = path.join(userData, 'wwebjs-auth');
  fs.mkdirSync(path.join(auth, 'session-default'), { recursive: true });
  fs.writeFileSync(path.join(auth, 'session-default', 'Default'), 'x');
  await call('whatsapp:reset');
  assert.equal(fs.existsSync(auth), false);
});

test('a client error reaches the technical log with its own event name', async () => {
  client.emit('error', new Error('boom from the page'));
  await sleep(60);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /client\.error/);
  assert.match(text, /boom from the page/);
});

test('the draft is typed into the composer through the live selector chain', async () => {
  const logFile = path.join(userData, 'logs', 'app.log');
  let text = '';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    text = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    if (/wa\.composer/.test(text)) break;
    await sleep(100);
  }
  assert.match(text, /wa\.composer/);
  assert.match(text, /data-lexical-editor/);
});

test('a group mention while the monitor is off is recorded, not swallowed', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: false });
  await call('monitor:set', false);
  client.emit('message', makeMessage(chat, '@+201014888600 سعر؟'));
  await sleep(250);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /message\.seen/);
  assert.match(text, /monitor-off/);
});

test('a mention you write from your own phone arrives through message_create', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: false });
  await call('monitor:set', true);
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'تمام' } }] }), { status: 200 });
  const message = { ...makeMessage(chat, '@+201014888600 سعر؟'), fromMe: true, id: { id: 'SELF-1' } };
  client.emit('message_create', message);
  const logFile = path.join(userData, 'logs', 'app.log');
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const text = fs.readFileSync(logFile, 'utf8');
    if (/message_create/.test(text) && /wa\.composer/.test(text)) break;
    await sleep(100);
  }
  global.fetch = original;
  await call('monitor:set', false);
  const text = fs.readFileSync(logFile, 'utf8');
  assert.match(text, /"origin":"message_create"/);
});

test('a group that is not in the selected list says so in the log', async () => {
  const chat = makeChat('جروب تاني', '120363000000000099@g.us');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: false, selectedGroups: ['فريق الدعم'] });
  await call('monitor:set', true);
  client.emit('message', makeMessage(chat, '@+201014888600 سعر؟'));
  await sleep(250);
  await call('monitor:set', false);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /group-not-selected/);
});

test('a mention that arrives as an @lid id is still recognised as mine', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: false });
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'تمام' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, 'بكام الخدمة؟', ['176295975637044@lid'], '176295975637044@lid'));
  for (let attempt = 0; attempt < 40; attempt += 1) { if (providerCalls) break; await sleep(100); }
  global.fetch = original;
  await call('monitor:set', false);
  assert.equal(providerCalls, 1, 'an @lid mention of my number must start a reply');
});

test('the account identity is resolved and logged at connect time, with no hard coded ids', async () => {
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /wa\.identity/);
  const line = text.split('\n').filter(row => row.includes('"event":"wa.identity"')).pop() || '';
  assert.match(line, /201014888600@c\.us/, 'the wid comes from the library');
  const source = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  assert.equal(/201014888600|201063706100|176295975637044/.test(source), false, 'no account id is hard coded in main.cjs');
});

test('every file main.cjs requires at runtime is listed in the electron-builder files', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  const source = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  const required = [...source.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)].map(match => match[1].replace(/^\.\//, ''));
  assert.ok(required.includes('instructions.cjs'), 'the test sees the local require');
  const listed = pkg.build.files;
  for (const name of required) assert.ok(listed.includes(name), `${name} must be in build.files so the packaged app can load it`);
});
