// End-to-end pipeline check for AI Reply Desktop.
//
// Runs the real main.cjs inside Electron with whatsapp-web.js replaced by an
// in-process fake, so the message pipeline can be driven without a WhatsApp
// account: no QR, no login, nothing leaves the machine. The AI provider is
// stubbed at the network boundary.
//
//   npm run test:e2e        (needs a display, e.g. xvfb-run on a headless box)

if (!process.versions.electron) {
  console.log('e2e-pipeline.cjs needs Electron: run `npm run test:e2e` on a machine with a display.');
  process.exit(0);
}

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-reply-e2e-'));
app.setPath('userData', userData);

const CANNED_REPLY = 'أهلا بيك، سعر الخدمة 100 جنيه والمدة 3 أيام.';
const KNOWLEDGE = 'سعر الخدمة 100 جنيه. المدة 3 أيام.';
const PERSONA = 'رد بالمصري، ودود ومختصر.';

const providerCalls = [];
let providerMode = 'ok';
global.fetch = async (url, init) => {
  providerCalls.push({ url, body: init && init.body ? JSON.parse(init.body) : null, hasSignal: Boolean(init && init.signal) });
  if (providerMode === 'error') return new Response(JSON.stringify({ error: { message: 'rate limited by provider' } }), { status: 429 });
  return new Response(JSON.stringify({ choices: [{ message: { content: CANNED_REPLY } }] }), { status: 200 });
};

// ------------------------------------------------------------ fake whatsapp
const sentMessages = [];
let fakeChats = [];
let client = null;

function makeChat({ name, id = '120363000000000000@g.us', history = [] }) {
  return {
    name,
    id: { _serialized: id },
    isGroup: true,
    typingCalls: 0,
    async fetchMessages() { return history; },
    async sendStateTyping() { this.typingCalls += 1; },
    async clearState() {}
  };
}

function makeMessage(chat, { body, mentionedIds = [], author = '201111111111@c.us' }) {
  return { id: { id: 'MSG-1' }, from: chat.id._serialized, body, mentionedIds, author, getChat: async () => chat, reply: async text => { sentMessages.push({ id: chat.id._serialized, text, quoted: true }); return { id: { id: 'OUT-1' } }; } };
}

class FakeClient extends EventEmitter {
  constructor() {
    super();
    this.info = { pushname: 'AbdelHakim', wid: { user: '201014888600', _serialized: '201014888600@c.us' } };
    this.puppeteer = { page: { evaluate: async () => ({ ok: true, sent: false }) } };
    const composer = { click: async () => {}, evaluate: async () => 'draft typed' };
    this.pupPage = {
        evaluate: async (fn, arg) => {
          const src = String(fn);
          if (src.includes('location.hash')) return '120363000000000000@g.us';
          if (src.includes('data-id')) return true;
          if (src.includes('header')) return 'فريق الدعم';
          if (src.includes('innerText')) return global.__composerSent ? '' : 'draft typed';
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
      keyboard: { type: async () => {}, press: async () => {}, down: async () => {}, up: async () => {}, sendCharacter: async () => {} }
    };
  }
  async initialize() {
    setImmediate(() => {
      this.emit('loading_screen', 100, 'Loading');
      this.emit('qr');
      this.emit('ready');
    });
  }
  async destroy() {}
  async getChats() { return fakeChats; }
  async getContactLidAndPhone(ids) { return (ids || []).map(id => ({ lid: String(id), pn: '201014888600' })); }
  async sendMessage(id, text) { sentMessages.push({ id, text }); }
}

class FakeLocalAuth { constructor(options) { this.options = options; } }

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'whatsapp-web.js') {
    return {
      Client: class extends FakeClient { constructor() { super(); client = this; } },
      LocalAuth: FakeLocalAuth
    };
  }
  return originalLoad.apply(this, arguments);
};
require('./main.cjs');
// the fake stays installed: main.cjs requires whatsapp-web.js lazily on connect

// ----------------------------------------------------------------- harness
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
function check(step, label, ok, observed) {
  results.push({ step, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step.padEnd(6)} ${label}  ::  ${observed}`);
}

async function main() {
  await sleep(1200);
  const uiWindow = BrowserWindow.getAllWindows()[0];
  if (!uiWindow) throw new Error('the app window did not open');
  await uiWindow.loadFile(path.join(__dirname, 'index.html'));
  await sleep(600);
  const ui = code => uiWindow.webContents.executeJavaScript(code, true);

  await ui(`window.__logs = []; window.desktop.onMonitor(message => window.__logs.push(message)); 'ok'`);
  await ui(`window.desktop.saveInstructions(${JSON.stringify({ identity: { persona: PERSONA, tone: 'ودود ومختصر', maxWords: 60 }, facts: [{ service: 'سعر الخدمة', price: '100 جنيه', duration: '3 أيام', notes: '' }] })})`);
  await ui('window.desktop.openWhatsApp()');
  await sleep(600);
  const info = await ui('window.desktop.monitorStatus()');
  const identity = await ui('window.desktop.detectIdentity()');

  const baseConfig = { provider: 'groq', model: 'openai/gpt-oss-120b', apiKey: 'test-key', phone: '+201014888600', selfName: '', selfUsername: '', selfWid: '', knowledge: KNOWLEDGE, persona: PERSONA, blocked: '', autoSend: false, cacheMinutes: 0, humanMode: false, behavior: { replyDelayMinMs: 0, replyDelayMaxMs: 5, readPauseMinMs: 0, readPauseMaxMs: 1, skipRate: 0, maxPerHour: 100, maxPerDay: 100, maxPerMinute: 1000, splitAfterChars: 400, restMinutes: 0 } };

  async function run({ chat, message, config, mode = 'ok', waitMs = 2500 }) {
    providerMode = mode;
    providerCalls.length = 0;
    sentMessages.length = 0;
    fakeChats = [chat];
    await ui('window.desktop.monitor(false)');
    await ui('window.__logs.length = 0');
    await ui(`window.desktop.save(${JSON.stringify({ ...baseConfig, ...config })})`);
    await ui('window.desktop.monitor(true)');
    client.emit('message', makeMessage(chat, message));
    await sleep(waitMs);
    await ui('window.desktop.monitor(false)');
    return { logs: await ui('window.__logs'), calls: providerCalls.slice(), sent: sentMessages.slice(), typingCalls: chat.typingCalls };
  }

  const support = makeChat({ name: 'فريق الدعم', history: [{ fromMe: false, body: 'محتاج أعرف السعر' }] });
  const friends = makeChat({ name: 'مجموعة الأصدقاء', id: '120363000000000001@g.us' });

  check('READY', 'the WhatsApp client reports ready and its identity', info.ready === true && String(identity.phone).includes('201014888600'), JSON.stringify({ info, identity }));

  const mention = await run({ chat: support, message: { body: '@+201014888600 الاوردر متأخر ومش راضي', mentionedIds: ['201014888600@c.us'] }, config: { selectedGroups: ['فريق الدعم'] } });
  check('DETECT', 'a group mention of the account starts a reply', mention.calls.length === 1, `providerCalls=${mention.calls.length}`);

  const other = await run({ chat: friends, message: { body: '@Ahmed عامل ايه', mentionedIds: ['201111111111@c.us'] }, config: { selectedGroups: ['مجموعة الأصدقاء'] } });
  check('DETECT', 'a mention of someone else never triggers a reply', other.calls.length === 0 && other.sent.length === 0, `providerCalls=${other.calls.length}`);

  const unselected = await run({ chat: support, message: { body: '@+201014888600 الاوردر متأخر ومش راضي', mentionedIds: ['201014888600@c.us'] }, config: { selectedGroups: ['مجموعة تانية'] } });
  check('DETECT', 'a mention in a group that is not selected is ignored', unselected.calls.length === 0, `providerCalls=${unselected.calls.length}`);

  const prompt = mention.calls[0] ? mention.calls[0].body.messages.map(part => part.content).join('\n') : '';
  const systemParts = mention.calls[0] ? mention.calls[0].body.messages.filter(part => part.role === 'system') : [];
  check('WRITE', 'the prompt carries the facts block, the persona and the message', prompt.includes('100 جنيه') && prompt.includes('ودود') && prompt.includes('الاوردر متأخر ومش راضي'), `promptChars=${prompt.length}`);
  check('WRITE', 'the facts travel as their own block, apart from the persona', systemParts.length === 2 && systemParts[1].content.includes('100 جنيه') && !systemParts[0].content.includes('100 جنيه'), `systemParts=${systemParts.length}`);
  check('WRITE', 'the provider request carries a timeout signal', Boolean(mention.calls[0] && mention.calls[0].hasSignal), `hasSignal=${Boolean(mention.calls[0] && mention.calls[0].hasSignal)}`);

  const draft = await run({ chat: support, message: { body: '@+201014888600 الاوردر متأخر ومش راضي', mentionedIds: ['201014888600@c.us'] }, config: { selectedGroups: ['فريق الدعم'], autoSend: false } });
  check('SEND', 'draft mode sends nothing to the group', draft.sent.length === 0, `sent=${draft.sent.length}`);

  const auto = await run({ chat: support, message: { body: '@+201014888600 الاوردر متأخر ومش راضي', mentionedIds: ['201014888600@c.us'] }, config: { selectedGroups: ['فريق الدعم'], autoSend: true }, waitMs: 6000 });
  check('SEND', 'auto-send delivers the reply to the right group', auto.sent.length === 1 && auto.sent[0].id === support.id._serialized && auto.sent[0].text === CANNED_REPLY, JSON.stringify(auto.sent).slice(0, 100));
  check('SEND', 'auto-send shows the typing state first, for a human length of time', auto.typingCalls >= 1, `typingCalls=${auto.typingCalls}`);

  const failed = await run({ chat: support, message: { body: '@+201014888600 الاوردر متأخر ومش راضي', mentionedIds: ['201014888600@c.us'] }, config: { selectedGroups: ['فريق الدعم'], autoSend: true }, mode: 'error', waitMs: 9000 });
  check('SEND', 'a provider error sends nothing and reports the reason', failed.sent.length === 0 && failed.logs.some(message => message.includes('rate limited by provider')), `sent=${failed.sent.length}`);

  const blockedChat = makeChat({ name: 'فريق الدعم' });
  const blocked = await run({ chat: blockedChat, message: { body: '@+201014888600 سعر؟', mentionedIds: ['201014888600@c.us'], author: '201111111111@c.us' }, config: { selectedGroups: ['فريق الدعم'], blocked: '201111111111' } });
  check('DETECT', 'a blocked sender is skipped', blocked.calls.length === 0, `providerCalls=${blocked.calls.length}`);

  const logFile = path.join(userData, 'logs', 'app.log');
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  check('LOG', 'the technical log records the pipeline on disk', logText.includes('message.in') && logText.includes('reply.delivered'), `logBytes=${logText.length}`);

  const failures = results.filter(item => !item.ok);
  console.log('');
  for (const step of ['READY', 'DETECT', 'WRITE', 'SEND', 'LOG']) {
    const rows = results.filter(item => item.step === step);
    const bad = rows.filter(item => !item.ok).length;
    if (rows.length) console.log(`${step}: ${rows.length - bad}/${rows.length} ${bad ? 'FAILED' : 'passed'}`);
  }
  console.log(`total: ${results.length - failures.length}/${results.length} checks passed`);
  app.exit(failures.length ? 1 : 0);
}

app.whenReady().then(() => main().catch(error => { console.error('HARNESS ERROR:', error && error.stack ? error.stack : error); app.exit(2); }));
