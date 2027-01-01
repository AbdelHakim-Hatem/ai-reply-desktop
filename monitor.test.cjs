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
        evaluate: async (fn, arg) => {
          const src = String(fn);
          if (src.includes('chat-info')) return { id: global.__activeChatId === undefined ? '120363000000000000@g.us' : global.__activeChatId, title: 'فريق الدعم', hasMain: true, hasFooter: true, composers: 1 };
          if (src.includes('chat-diag')) return { hasMain: true, hasFooter: false, composersPage: 0, composersMain: 0, mainHtml: '<div id="main"></div>' };
          if (src.includes('location.hash')) return global.__activeChatId || '120363000000000000@g.us';
          if (src.includes('data-id')) return true;
          if (src.includes('header')) return 'فريق الدعم';
          if (src.includes('innerText')) return global.__composerSent ? 0 : 7;
          if (src.includes('scrollTop')) return true;
          return { ok: true, sent: false };
        },
        evaluateHandle: async () => ({ asElement: () => ({ hover: async () => {}, click: async () => {} }) }),
        $: async selector => {
          const name = String(selector);
          if (name.includes('data-lexical-editor')) return { click: async () => {}, evaluate: async () => 'draft typed' };
          if (name.startsWith('#side')) return { click: async () => {} };
          return null;
        },
        keyboard: {
          type: async () => {},
          press: async key => { if (global.__failTyping && String(key) === 'Enter') throw new Error('boom in reply'); if (String(key) === 'Enter') { global.__composerSent = true; if (typeof sentMessages !== 'undefined') sentMessages.push({ id: 'UI-SEND', text: 'typed', via: 'ui' }); } },
          down: async () => {}, up: async () => {}, sendCharacter: async () => {}
        }
      }
    };
  }
  async initialize() { setImmediate(() => this.emit('ready')); }
  async getChats() { return fakeChats; }
  async getContactLidAndPhone(ids) { return (ids || []).map(id => ({ lid: String(id), pn: '201014888600' })); }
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


async function waitForLog(pattern, timeoutMs = 8000) {
  const file = path.join(userData, 'logs', 'app.log');
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (pattern.test(text)) return text;
    await sleep(100);
  }
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}


async function waitForQueueIdle(timeoutMs = 20000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const status = await call('queue:status');
    if (!status.length && !status.current) return;
    await sleep(150);
  }
}

const baseConfig = {
  provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'test-key',
  phone: '+201014888600', selfName: '', knowledge: 'سعر الخدمة 100 جنيه', persona: 'رد بالمصري',
  blocked: '', selectedGroups: ['فريق الدعم'], autoSend: false, cacheMinutes: 0, humanMode: false, savings: { directFact: true, trivialSkip: true, cacheHit: true, ruleIntent: true, shortContext: true }, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 5, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, splitAfterChars: 400, restMinutes: 0 }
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
  client.emit('message', makeMessage(chat, '@+201014888600 الاوردر متأخر ومش راضي'));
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
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي', ['176295975637044@lid'], '176295975637044@lid'));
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

test('the reply waits a human delay before it starts, and logs the numbers it used', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, humanMode: true, behavior: { replyDelayMinMs: 1500, replyDelayMaxMs: 1600, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'تمام' } }] }), { status: 200 });
  const startedAt = Date.now();
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await sleep(300);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /"event":"message\.mention"/);
  const line = text.split('\n').filter(row => row.includes('"event":"message.mention"')).pop();
  const delay = JSON.parse(line).replyDelay;
  assert.ok(delay >= 1500 && delay <= 1600, `replyDelay=${delay}`);
  await sleep(1500);
  global.fetch = original;
  await call('monitor:set', false);
  assert.ok(Date.now() - startedAt >= 1500);
});

test('the random skip and the rate limit stop replies with a named reason', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await waitForQueueIdle();
  await call('config:save', { ...baseConfig, humanMode: true, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 1, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'تمام' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await sleep(1500);
  assert.equal(providerCalls, 0, 'a skipped mention never reaches the provider');
  await call('config:save', { ...baseConfig, humanMode: true, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 1, maxPerDay: 1, maxPerMinute: 1000, restMinutes: 0 } });
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await sleep(400);
  client.emit('message', makeMessage(chat, 'بكام الخدمة؟'));
  await sleep(300);
  global.fetch = original;
  await call('monitor:set', false);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /reply\.skipped/);
  assert.match(text, /reply\.rate_limited/);
});

test('a stale message is never answered', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, staleAfterMinutes: 5, restMinutes: 0 } });
  await call('monitor:set', true);
  const old = Math.floor(Date.now() / 1000) - 3600;
  client.emit('message', { ...makeMessage(chat, 'بكام الخدمة؟'), timestamp: old });
  await waitForLog(/"reason":"stale"/, 4000);
  await call('monitor:set', false);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /"reason":"stale"/);
});

test('a long reply is split into two sends with a pause between them', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: true, humanMode: true, cacheMinutes: 0, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, splitAfterChars: 40 } });
  await call('monitor:set', true);
  sentMessages.length = 0;
  const original = global.fetch;
  const longReply = 'الشحن داخل القاهرة 50 جنيه. ولو بره القاهرة بنتفق قبل الشحن.';
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: longReply } }] }), { status: 200 });
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await waitForLog(/"event":"reply\.parts","parts":2/, 20000);
  await sleep(200);
  global.fetch = original;
  await call('monitor:set', false);
  assert.ok(sentMessages.length >= 2, `sent=${sentMessages.length}`);
});

test('a question the facts answer never reaches the model', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('instructions:save', { facts: [{ service: 'خدمة المطبخ', price: '500', duration: '3 أيام', notes: '' }] });
  await call('config:save', { ...baseConfig, autoSend: false, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'موديل' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, 'بكام خدمة المطبخ؟'));
  await sleep(900);
  global.fetch = original;
  await call('monitor:set', false);
  assert.equal(providerCalls, 0, 'the fact answers it without a model call');
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /"reason":"fact-direct"/);
  const drafts = fs.readFileSync(path.join(userData, 'drafts.jsonl'), 'utf8');
  assert.match(drafts, /خدمة المطبخ/);
});

test('a trivial message is skipped before any work', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  client.emit('message', makeMessage(chat, 'جزاك الله خير'));
  await sleep(300);
  await call('monitor:set', false);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /"reason":"trivial"/);
  assert.match(text, /"event":"llm.called","called":false,"reason":"trivial"/);
});

test('the same question inside the cache window is answered without a second model call', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: false, cacheMinutes: 60, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'الاوردر في الطريق' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await sleep(800);
  client.emit('message', makeMessage(chat, 'مش راضي والاوردر متأخر'));
  await sleep(800);
  global.fetch = original;
  await call('monitor:set', false);
  assert.equal(providerCalls, 1, `providerCalls=${providerCalls}`);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /"reason":"cache"/);
});

test('the knowledge box and the facts table both reach the prompt, and the log proves it', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('instructions:save', { facts: [{ service: 'خدمة المطبخ', price: '500', duration: '', notes: '' }] });
  await call('config:save', { ...baseConfig, cacheMinutes: 0, knowledge: 'الضمان سنة كاملة على التركيب', behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  let body = '';
  const original = global.fetch;
  global.fetch = async (url, options) => { body = String(options?.body || ''); return new Response(JSON.stringify({ choices: [{ message: { content: 'تمام' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await sleep(700);
  global.fetch = original;
  await call('monitor:set', false);
  assert.match(body, /الضمان سنة كاملة على التركيب/, 'the written knowledge reaches the provider');
  assert.match(body, /خدمة المطبخ/, 'the facts table reaches the provider');
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /prompt\.built/);
  const line = text.split('\n').filter(row => row.includes('"event":"prompt.built"')).pop();
  assert.match(line, /knowledgeChars/);
  assert.match(line, /factsRows/);
});

test('each saving switch works on its own', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('instructions:save', { facts: [{ service: 'خدمة المطبخ', price: '500', duration: '', notes: '' }] });
  await call('config:save', { ...baseConfig, cacheMinutes: 0, savings: { directFact: false }, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'موديل' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, 'بكام خدمة المطبخ؟'));
  await sleep(900);
  global.fetch = original;
  await call('monitor:set', false);
  assert.equal(providerCalls, 1, 'with directFact off the model answers the price question');
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /"event":"savings"/);
});

test('an exception in the reply path skips the message and sends nothing', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: true, cacheMinutes: 0, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  sentMessages.length = 0;
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'رد' } }] }), { status: 200 });
  global.__failTyping = true;
  const broken = { ...makeMessage(chat, 'الاوردر متأخر ومش راضي'), reply: async () => { throw new Error('boom in reply api'); } };
  client.emit('message', broken);
  await waitForLog(/"event":"reply\.error"/, 8000);
  global.fetch = original;
  await call('monitor:set', false);
  global.__failTyping = false;
  assert.equal(sentMessages.length, 0, 'nothing is sent when the reply path throws');
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.match(text, /"event":"reply\.error"/);
  assert.match(text, /send\.api|مقدرتش أبعت/);
  assert.match(text, /"reason":"error"/);
});

test('the auto-send path computes its typing time without a reference error', async () => {
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: true, cacheMinutes: 0, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0, splitAfterChars: 30 } });
  await call('monitor:set', true);
  sentMessages.length = 0;
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'الاوردر في الطريق النهاردة ولو اتأخر كلمني.' } }] }), { status: 200 });
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  for (let attempt = 0; attempt < 200 && sentMessages.length === 0; attempt += 1) await sleep(100);
  await sleep(200);
  global.fetch = original;
  await call('monitor:set', false);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  const errorLines = text.split('\n').filter(row => row.includes('"event":"reply.error"') && row.includes('typingMs'));
  assert.equal(errorLines.length, 0, 'no ReferenceError on the auto-send path');
  assert.ok(sentMessages.length >= 1);
});

test('a price that lives only in the knowledge box answers without a model call', async () => {
  await waitForQueueIdle();
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('instructions:save', { facts: [] });
  await call('config:save', { ...baseConfig, cacheMinutes: 0, knowledge: 'خدمة المطبخ بـ 500 ج', behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  let providerCalls = 0;
  const original = global.fetch;
  global.fetch = async () => { providerCalls += 1; return new Response(JSON.stringify({ choices: [{ message: { content: 'موديل' } }] }), { status: 200 }); };
  client.emit('message', makeMessage(chat, 'بكام خدمة المطبخ؟'));
  await sleep(900);
  global.fetch = original;
  await call('monitor:set', false);
  assert.equal(providerCalls, 0);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  const line = text.split('\n').filter(row => row.includes('"event":"fact.match"')).pop();
  assert.match(line, /"source":"knowledge"/);
  assert.match(line, /خدمة المطبخ/);
  const drafts = fs.readFileSync(path.join(userData, 'drafts.jsonl'), 'utf8');
  assert.match(drafts, /خدمة المطبخ بـ 500 ج/);
});

test('the chat guard logs both ids and keeps the message when the wrong chat is open', async () => {
  await waitForQueueIdle();
  fs.writeFileSync(path.join(userData, 'logs', 'app.log'), '');
  const chat = makeChat('فريق الدعم', '120363000000000000@g.us');
  fakeChats = [chat];
  process.env.AI_REPLY_CHAT_POLL_MS = '300';
  global.__activeChatId = '120363000000000099@g.us';
  global.__composerSent = false;
  await call('config:save', { ...baseConfig, autoSend: true, cacheMinutes: 0, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  sentMessages.length = 0;
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'الاوردر في الطريق' } }] }), { status: 200 });
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await waitForLog(/"event":"draft\.abort"/, 12000);
  await waitForQueueIdle();
  global.fetch = original;
  await call('monitor:set', false);
  delete global.__activeChatId;
  delete process.env.AI_REPLY_CHAT_POLL_MS;
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  const line = text.split('\n').filter(row => row.includes('"event":"draft.abort"')).pop() || '{}';
  const row = JSON.parse(line);
  assert.equal(row.reason, 'wrong-chat');
  assert.equal(row['chat.targetId'], '120363000000000000@g.us');
  assert.equal(row['chat.activeId'], '120363000000000099@g.us');
  assert.equal(row.targetDigits, '120363000000000000');
  assert.equal(row.activeDigits, '120363000000000099');
  assert.doesNotMatch(text, /"event":"wa\.composer"/, 'nothing is typed into the wrong chat window');
  assert.match(text, /"event":"reply\.wrong_chat"/);
  const steps = text.split('\n').filter(row => row.includes('"event":"chat.open.step"'));
  assert.ok(steps.length >= 3, `every open step is logged, got ${steps.length}`);
  assert.ok(steps.some(row => /"step":"hash"/.test(row)), 'the direct route is tried and logged');
  assert.ok(steps.some(row => /"step":"give-up"/.test(row)), 'the give-up is logged with both ids');
  const sendLine = text.split('\n').filter(row => row.includes('"event":"send.via"')).pop() || '{}';
  assert.equal(JSON.parse(sendLine).via, 'store-fallback', 'the reply still goes out, by the direct route');
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].id, '120363000000000000@g.us', 'it goes to the chat the message came from');
  const attention = fs.readFileSync(path.join(userData, 'attention.jsonl'), 'utf8');
  assert.match(attention, /"reason":"wrong-chat"/);
});

test('a chat addressed by LID matches the phone number the page reports', () => {
  const mainLib = require('./main.cjs');
  mainLib.rememberLidPair('123456789012345@lid', '201014888600@c.us');
  assert.equal(mainLib.sameChatId('201014888600@c.us', '123456789012345@lid'), true, 'phone form matches the LID form');
  assert.equal(mainLib.sameChatId('201014888600@s.whatsapp.net', '123456789012345@lid'), true, 'the same number on another suffix still matches');
  assert.equal(mainLib.sameChatId('120363000000000000@g.us', '120363000000000099@g.us'), false, 'two different groups never match');
  assert.equal(mainLib.sameChatId('', '120363000000000000@g.us'), false, 'an unreadable id never matches');
  assert.equal(mainLib.chatIdParts('false_120363000000000000@g.us_ABCD').id, '120363000000000000@g.us', 'the chat id is read out of a message row id');
  assert.equal(mainLib.chatIdParts('123456789012345:12@lid').digits, '123456789012345', 'a device suffix is dropped');
});

test('with visible typing off the reply takes the fast route and says so in the log', async () => {
  await waitForQueueIdle();
  fs.writeFileSync(path.join(userData, 'logs', 'app.log'), '');
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  await call('config:save', { ...baseConfig, autoSend: true, visibleTyping: false, cacheMinutes: 0, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  sentMessages.length = 0;
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'الاوردر في الطريق' } }] }), { status: 200 });
  client.emit('message', makeMessage(chat, 'الاوردر متأخر ومش راضي'));
  await waitForLog(/"event":"send\.via"/, 12000);
  await waitForQueueIdle();
  global.fetch = original;
  await call('monitor:set', false);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  const line = text.split('\n').filter(row => row.includes('"event":"send.via"')).pop() || '{}';
  const row = JSON.parse(line);
  assert.equal(row.via, 'fast');
  assert.equal(row.ok, true);
  assert.doesNotMatch(text, /"event":"chat\.opened"/, 'the window is never opened on the fast route');
  assert.doesNotMatch(text, /"event":"wa\.composer"/, 'nothing is typed into the composer');
  assert.ok(sentMessages.length >= 1, 'the reply still goes out');
});

test('with visible typing on the reply opens the chat and types before sending', async () => {
  await waitForQueueIdle();
  fs.writeFileSync(path.join(userData, 'logs', 'app.log'), '');
  const chat = makeChat('فريق الدعم');
  fakeChats = [chat];
  global.__composerSent = false;
  await call('config:save', { ...baseConfig, autoSend: true, visibleTyping: true, cacheMinutes: 0, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 1, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, restMinutes: 0 } });
  await call('monitor:set', true);
  sentMessages.length = 0;
  const original = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'الاوردر في الطريق' } }] }), { status: 200 });
  const withId = { ...makeMessage(chat, 'الاوردر متأخر ومش راضي'), id: { id: 'MSG-44' } };
  client.emit('message', withId);
  await waitForLog(/"event":"send\.via"/, 12000);
  await waitForQueueIdle();
  global.fetch = original;
  await call('monitor:set', false);
  const text = fs.readFileSync(path.join(userData, 'logs', 'app.log'), 'utf8');
  assert.doesNotMatch(text, /is not defined/, 'the message id path does not hit a missing helper');
  const line = text.split('\n').filter(row => row.includes('"event":"send.via"')).pop() || '{}';
  assert.equal(JSON.parse(line).via, 'ui');
  assert.match(text, /"event":"chat\.opened"/);
  assert.match(text, /"event":"wa\.composer"/);
});
