const { app, BrowserWindow, ipcMain, safeStorage, shell } = require('electron');
const fsSync = require('node:fs');
const path = require('node:path');
const fs = require('node:fs/promises');
const instructionsLib = require('./instructions.cjs');

const providers = {
  groq: { name: 'Groq', endpoint: 'https://api.groq.com/openai/v1/chat/completions', models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'], defaultModel: 'openai/gpt-oss-120b' },
  openai: { name: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1', 'o3-mini'], defaultModel: 'gpt-4o-mini' },
  anthropic: { name: 'Anthropic', endpoint: 'https://api.anthropic.com/v1/messages', models: ['claude-sonnet-4-5', 'claude-opus-4-5', 'claude-haiku-4-5', 'claude-sonnet-4-20250514'], defaultModel: 'claude-sonnet-4-5' }
};
let mainWindow;
let lastScanLogAt = 0;
let sessionApiKey = '';

function configPath() { return path.join(app.getPath('userData'), 'settings.json'); }
async function readConfig() {
  try {
    const data = JSON.parse(await fs.readFile(configPath(), 'utf8'));
    let apiKey = '';
    if (data.encryptedApiKey && safeStorage.isEncryptionAvailable()) apiKey = safeStorage.decryptString(Buffer.from(data.encryptedApiKey, 'base64'));
    return { ...data, apiKey };
  } catch { return { provider: 'groq', model: providers.groq.defaultModel, phone: '', knowledge: '', persona: 'أنت ممثل خدمة عملاء. اكتب بالمصري بشكل طبيعي ومختصر. لا تخترع معلومات، واسأل للتوضيح عند الحاجة.', blocked: '', selectedGroups: [], autoSend: false, apiKey: '' }; }
}
async function saveConfig(config) {
  const current = await readConfig();
  const merged = { ...current, ...config };
  const key = String(merged.apiKey || '');
  sessionApiKey = key;
  const persisted = { ...merged };
  delete persisted.apiKey;
  if (key && safeStorage.isEncryptionAvailable()) persisted.encryptedApiKey = safeStorage.encryptString(key).toString('base64');
  else delete persisted.encryptedApiKey;
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  await fs.writeFile(configPath(), JSON.stringify(persisted, null, 2), 'utf8');
  return { ok: true, encrypted: !!key && safeStorage.isEncryptionAvailable() };
}
function emit(message) { mainWindow?.webContents.send('monitor:status', message); }
function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function logEvery30s(message) {
  if (Date.now() - lastScanLogAt < 30000) return;
  lastScanLogAt = Date.now();
  emit(message);
}
const AI_TIMEOUT_MS = 30000;

async function callProvider(provider, request, signal) {
  let response;
  try { response = await fetch(provider.endpoint, { ...request, signal }); }
  catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error(`انتهت مهلة الطلب إلى ${provider.name}. جرّب تاني أو غيّر المزود.`);
    throw new Error(`تعذر الوصول إلى ${provider.name}: ${error.message}`);
  }
  const text = await response.text().catch(() => '');
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!response.ok) {
    const detail = data?.error?.message || text.replace(/\s+/g, ' ').trim().slice(0, 200) || response.statusText || 'بدون تفاصيل';
    throw new Error(`${provider.name} رفض الطلب (${response.status}): ${detail}`);
  }
  if (!data) throw new Error(`${provider.name} رجّع ردًا غير صالح (${response.status}).`);
  return data;
}

function logDirPath() { return path.join(app.getPath('userData'), 'logs'); }
function logFilePath() { return path.join(logDirPath(), 'app.log'); }
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const LOG_KEEP = 4;
async function rotateLogs(file) {
  for (let index = LOG_KEEP; index >= 1; index -= 1) {
    const from = index === 1 ? file : `${file}.${index - 1}`;
    await fs.rename(from, `${file}.${index}`).catch(() => {});
  }
}
async function logEvent(event, data = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...data });
  try {
    await fs.mkdir(logDirPath(), { recursive: true });
    const file = logFilePath();
    const stat = await fs.stat(file).catch(() => null);
    if (stat && stat.size > LOG_MAX_BYTES) await rotateLogs(file);
    await fs.appendFile(file, `${line}\n`, 'utf8');
  } catch {}
}
function logError(event, error) {
  return logEvent(event, { message: error?.message, stack: String(error?.stack || '').split('\n').slice(0, 6) });
}

function createWindow() {
  mainWindow = new BrowserWindow({ width: 1120, height: 850, minWidth: 900, minHeight: 680, title: 'AI Reply Desktop', backgroundColor: '#f3f7f4', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}
async function generateReply(config, message, context, groupName = '') {
  const provider = providers[config.provider] || providers.groq;
  const key = config.apiKey || sessionApiKey;
  if (!key) throw new Error('اكتب مفتاح API واحفظ الإعدادات.');
  const { instructions } = instructionsLib.load(app.getPath('userData'));
  const plan = instructionsLib.buildPlan({ instructions, message, context, groupName, knowledge: config.knowledge || '' });
  await logEvent('prompt.built', { knowledgeChars: plan.knowledgeChars, factsRows: plan.factsRows, intent: plan.intent, group: groupName });
  if (plan.fallback) {
    await logEvent('reply.fallback', { intent: plan.intent, reason: 'not-in-facts', message: String(message).slice(0, 120) });
    return { text: plan.fallback, intent: plan.intent, fallback: true };
  }
  const model = config.model || provider.defaultModel;
  const signal = AbortSignal.timeout(AI_TIMEOUT_MS);
  if (config.provider === 'anthropic') {
    const data = await callProvider(provider, { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 900, system: [{ type: 'text', text: plan.system }, { type: 'text', text: plan.factsBlock }], messages: [...plan.examples, { role: 'user', content: plan.user }] }) }, signal);
    const reply = data.content?.filter(item => item.type === 'text').map(item => item.text).join('\n').trim();
    if (!reply) throw new Error('المزود رجّع ردًا فارغًا.');
    return { text: reply, intent: plan.intent, fallback: false };
  }
  const data = await callProvider(provider, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, temperature: 0.65, max_tokens: 900, messages: [{ role: 'system', content: plan.system }, { role: 'system', content: plan.factsBlock }, ...plan.examples, { role: 'user', content: plan.user }] }) }, signal);
  const reply = data.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new Error('المزود رجّع ردًا فارغًا.');
  return { text: reply, intent: plan.intent, fallback: false };
}

async function testApi(config) {
  const provider = providers[config.provider];
  if (!provider) throw new Error('اختار مزودًا صالحًا.');
  if (!String(config.apiKey || '').trim()) throw new Error('أدخل مفتاح API الأول.');
  const model = config.model || provider.defaultModel;
  let data;
  const signal = AbortSignal.timeout(20000);
  if (config.provider === 'anthropic') {
    data = await callProvider(provider, { method: 'POST', headers: { 'x-api-key': config.apiKey.trim(), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 8, system: 'Reply with OK only.', messages: [{ role: 'user', content: 'Connection test.' }] }) }, signal);
  } else {
    const payload = { model, messages: [{ role: 'user', content: 'Reply with OK only. Connection test.' }] };
    if (/^(o1|o3|o4|gpt-5)/i.test(model)) payload.max_completion_tokens = 8;
    else payload.max_tokens = 8;
    data = await callProvider(provider, { method: 'POST', headers: { authorization: `Bearer ${config.apiKey.trim()}`, 'content-type': 'application/json' }, body: JSON.stringify(payload) }, signal);
  }
  return { ok: true, message: `الاتصال ناجح — ${provider.name} قبل المفتاح والموديل ${model}.` };
}

// Cost path: facts first, then cache, then the model. Every message records
// whether a model call actually happened, and why.
async function composeReply(config, message, context, groupName = '') {
  const savings = savingsOf(config);
  const { instructions } = instructionsLib.load(app.getPath('userData'));
  const plan = instructionsLib.buildPlan({ instructions, message, context, groupName, knowledge: config.knowledge || '' });
  if (!savings.ruleIntent) plan.intent = 'smalltalk';
  await logEvent('prompt.built', { knowledgeChars: plan.knowledgeChars, factsRows: plan.factsRows, intent: plan.intent, group: groupName, savings });
  const used = { directFact: false, trivialSkip: false, cacheHit: false, ruleIntent: savings.ruleIntent, shortContext: savings.shortContext };
  // No literal fact matched, so the model answers with the knowledge in its
  // prompt. The ready-made line stays only as the answer if the model fails.
  const readyFallback = plan.fallback || '';
  const direct = savings.directFact ? instructionsLib.directAnswer(instructions, message, plan.intent, config.knowledge || '') : null;
  if (direct) {
    used.directFact = true;
    await logEvent('fact.match', { source: direct.source, service: direct.service, price: direct.price });
    await logEvent('savings', used);
    await logEvent('llm.called', { called: false, reason: 'fact-direct', intent: plan.intent });
    await logEvent('reply.path', { path: direct.source === 'knowledge' ? 'knowledge-direct' : 'fact-direct', intent: plan.intent, service: direct.service });
    return { text: direct.text, intent: plan.intent, fallback: false, source: direct.source };
  }
  await logEvent('fact.match', { source: 'none' });
  const key = instructionsLib.questionKey(message);
  const ttl = Math.max(0, Number(config.cacheMinutes ?? 60)) * 60000;
  const cached = savings.cacheHit ? answerCache.get(key) : null;
  if (ttl && cached && Date.now() - cached.at < ttl) {
    used.cacheHit = true;
    await logEvent('savings', used);
    await logEvent('llm.called', { called: false, reason: 'cache', intent: plan.intent });
    await logEvent('reply.path', { path: 'cache', intent: plan.intent });
    return { text: cached.text, intent: plan.intent, fallback: false, source: 'cache' };
  }
  await logEvent('llm.called', { called: true, reason: 'model', intent: plan.intent });
  await logEvent('reply.path', { path: 'model', intent: plan.intent, readyFallback: Boolean(readyFallback) });
  let result;
  try {
    result = await generateReply(config, message, context, groupName);
  } catch (error) {
    if (readyFallback) {
      await logEvent('reply.path', { path: 'fallback-after-model-error', intent: plan.intent, error: String(error?.message || error) });
      return { text: readyFallback, intent: plan.intent, fallback: true };
    }
    throw error;
  }
  if (ttl && savings.cacheHit) answerCache.set(key, { text: result.text, at: Date.now() });
  return { ...result, source: 'model' };
}

// ------------------------------------------------------------------ WhatsApp
// The WhatsApp layer runs on whatsapp-web.js: it drives a real, visible Chrome
// window through Puppeteer, so the user sees WhatsApp Web itself while the app
// reads messages and writes replies through the library instead of scraping the
// page. Session cookies live in <userData>/wwebjs-auth, so the login survives
// restarts.
let waClient = null;
let waReady = false;
let monitorEnabled = false;
let qrWatchdog = null;
let pageProbe = null;
let pageProbeStop = null;
let lastSelfSendAt = 0;
let lastDraft = null;
// Human pacing. Every number here is a range, never a constant, and each reply
// writes the values it actually used to the log.
const BEHAVIOR_DEFAULTS = {
  replyDelayMinMs: 5000,
  replyDelayMaxMs: 25000,
  readPauseMinMs: 1000,
  readPauseMaxMs: 2000,
  skipRate: 0.12,
  maxPerHour: 12,
  maxPerMinute: 3,
  maxPerDay: 60,
  restMinutes: 60,
  splitAfterChars: 220,
  staleAfterMinutes: 10,
  partPauseMinMs: 1500,
  partPauseMaxMs: 4000,
  disclaimer: 'مفيش طريقة تضمن 100% إن واتساب ما يكتشفش الأتمتة. اللي بنعمله بيقلل الاحتمال، مش بيمنعه.'
};
const replyTimes = [];
const answerCache = new Map();
// One visible WhatsApp window means one reply at a time: a FIFO queue with a
// single worker, one job per chat, and the newest message of a chat wins.
// Messages nobody answered, kept on disk so they can be reviewed later.
function attentionPath() { return path.join(app.getPath('userData'), 'attention.jsonl'); }
async function noteAttention(entry) {
  try {
    const row = { at: new Date().toISOString(), ...entry };
    await fs.mkdir(app.getPath('userData'), { recursive: true });
    await fs.appendFile(attentionPath(), `${JSON.stringify(row)}\n`, 'utf8');
    const rows = await readAttention();
    if (rows.length > 500) {
      const keep = rows.slice(-500);
      await fs.writeFile(attentionPath(), keep.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
    }
  } catch (error) { await logError('attention.write', error); }
}
async function readAttention() {
  try {
    const raw = await fs.readFile(attentionPath(), 'utf8');
    return raw.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

const replyQueue = [];
const queueStats = { processed: 0, skipped: 0, coalesced: 0 };
let processingQueue = false;
let currentJob = null;
function queueStatus() {
  return { length: replyQueue.length, current: currentJob ? { chat: currentJob.chatName, since: currentJob.startedAt || currentJob.enteredAt } : null, processed: queueStats.processed, skipped: queueStats.skipped, coalesced: queueStats.coalesced };
}
function enqueueJob(job) {
  const pending = replyQueue.find(item => item.chatId === job.chatId);
  if (pending) {
    pending.message = job.message;
    pending.body = job.body;
    queueStats.coalesced += 1;
    void logEvent('queue.coalesce', { chat: job.chatName, queued: replyQueue.length });
    return pending;
  }
  replyQueue.push(job);
  void logEvent('queue.enter', { chat: job.chatName, queued: replyQueue.length });
  return job;
}
let restUntil = 0;
const SAVINGS_DEFAULTS = { directFact: true, trivialSkip: true, cacheHit: true, ruleIntent: true, shortContext: true };
function savingsOf(config) { return { ...SAVINGS_DEFAULTS, ...(config?.savings || {}) }; }

function behaviorOf(config) {
  const merged = { ...BEHAVIOR_DEFAULTS, ...(config?.behavior || {}) };
  // The visible typing is its own switch: the human mode can be on while the
  // reply still goes out through the fast route, and the other way round.
  merged.visibleTyping = config?.visibleTyping !== false;
  // One switch decides whether any of this runs. Off means the plain path:
  // no delay, no random skip, no rate limit, no split.
  if (config?.humanMode === false) {
    return { ...merged, humanMode: false, replyDelayMinMs: 0, replyDelayMaxMs: 0, readPauseMinMs: 0, readPauseMaxMs: 0, skipRate: 0, maxPerHour: Number.MAX_SAFE_INTEGER, maxPerDay: Number.MAX_SAFE_INTEGER, splitAfterChars: Number.MAX_SAFE_INTEGER };
  }
  return { ...merged, humanMode: true };
}
function randomBetween(min, max) { return Math.round(min + Math.random() * Math.max(0, max - min)); }
const sentIds = new Set();
// WhatsApp now hands out LID identifiers (@lid) next to phone ids (@c.us). The
// account's own LID is learned from its own messages and used for mentions.
const selfLids = new Set();
let waState = { phase: 'idle', detail: '', error: '', loading: null, browser: '', cache: '', attempt: 0, startedAt: 0, qrAt: 0, qrImage: '' };
// Each attempt is a different theory about why the QR never showed. The last
// one falls back to the browser Puppeteer ships with.
const WA_ATTEMPTS = [
  { browser: 'system', wipe: false, why: 'system Chrome/Edge with a live WhatsApp Web version' },
  { browser: 'system', wipe: true, why: 'clean session and cache' },
  { browser: 'bundled', wipe: true, why: 'Puppeteer bundled browser' }
];

function waPage() { return waClient?.pupPage || waClient?.puppeteer?.page || null; }

function waStatus() {
  const info = waInfo();
  return { ...waState, ready: waReady, monitor: monitorEnabled, name: info.name, phone: info.phone };
}

function emitWa(patch = {}) {
  waState = { ...waState, ...patch };
  if (mainWindow) mainWindow.webContents.send('wa:status', waStatus());
  const line = waState.error || waState.detail;
  if (line) emit(line);
}

// Where Chrome/Edge might live. The packaged app has no bundled browser, so a
// real one on the machine is the only reliable path; Edge ships with Windows.
function browserCandidates() {
  const env = process.env;
  const paths = [
    env.AI_REPLY_BROWSER_PATH,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env['PROGRAMFILES(X86)'] && path.join(env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    env.PROGRAMFILES && path.join(env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    env['PROGRAMFILES(X86)'] && path.join(env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ];
  return [...new Set(paths.filter(Boolean))];
}

function findBrowser() {
  for (const candidate of browserCandidates()) {
    try { if (fsSync.existsSync(candidate)) return candidate; } catch {}
  }
  return undefined;
}

// A cached WhatsApp Web build goes stale and leaves the page hanging before the
// QR ever renders. 'none' lets the library read the live version; the other two
// modes stay available through AI_REPLY_WEB_VERSION_CACHE.
function webVersionCache() {
  const mode = String(process.env.AI_REPLY_WEB_VERSION_CACHE || 'none').toLowerCase();
  if (mode === 'local') return { type: 'local' };
  if (mode === 'remote') return { type: 'remote', remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html' };
  return { type: 'none' };
}

function cacheDir() { return path.join(app.getPath('userData'), '.wwebjs_cache'); }
function authDir() { return path.join(app.getPath('userData'), 'wwebjs-auth'); }

async function removeDir(target) { await fs.rm(target, { recursive: true, force: true }).catch(() => {}); }

async function clearCache() {
  await removeDir(cacheDir());
  await removeDir(path.join(process.cwd(), '.wwebjs_cache'));
}

async function resetSession() {
  await removeDir(authDir());
  await clearCache();
}

function waInfo() {
  const info = waClient?.info;
  const lid = info?.lid?._serialized || info?.lid || info?.me?.lid?._serialized || '';
  if (lid) selfLids.add(String(lid));
  return {
    ready: waReady,
    name: info?.pushname || '',
    phone: info?.wid?.user ? `+${info.wid.user}` : '',
    wid: info?.wid?._serialized || '',
    lid: String(lid || '')
  };
}

function armQrWatchdog() {
  clearTimeout(qrWatchdog);
  qrWatchdog = setTimeout(async () => {
    if (waReady || waState.phase === 'ready' || waState.phase === 'authenticated') return;
    if (waState.phase === 'waiting_qr' && Date.now() - waState.qrAt < 30000) return;
    const attempt = waState.attempt;
    await logEvent('qr.timeout', { attempt, phase: waState.phase, loading: waState.loading, browser: waState.browser, cache: waState.cache });
    const next = attempt + 1;
    if (next >= WA_ATTEMPTS.length) {
      const reason = waState.browser === 'puppeteer default'
        ? 'مفيش متصفح متاح للتطبيق (نزّل Chrome أو Edge)'
        : 'واتساب ويب مش بيكمل التحميل في النافذة';
      emitWa({ phase: 'failed', error: `كود QR مظهرش بعد ${WA_ATTEMPTS.length} محاولات. السبب المحتمل: ${reason}. ابعت ملف اللوج: ${logFilePath()}` });
      return;
    }
    const plan = WA_ATTEMPTS[next];
    emitWa({ phase: 'recovering', attempt: next, qrImage: '', detail: `كود QR مظهرش في 30 ثانية. محاولة ${next + 1}/${WA_ATTEMPTS.length}: ${plan.why}…` });
    await restartWhatsApp({ plan });
  }, 30000);
  qrWatchdog.unref?.();
}

async function captureQr() {
  const page = waPage();
  if (!page) return;
  try {
    const box = await page.evaluate(() => {
      const node = document.querySelector('canvas[aria-label], canvas, div[data-ref]');
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      return { x: Math.max(0, rect.x - 8), y: Math.max(0, rect.y - 8), width: rect.width + 16, height: rect.height + 16 };
    });
    if (!box) { await logEvent('qr.capture', { ok: false, reason: 'no-canvas' }); return; }
    const shot = await page.screenshot({ clip: box, encoding: 'base64' });
    emitWa({ qrImage: `data:image/png;base64,${shot}` });
    await logEvent('qr.capture', { ok: true, width: Math.round(box.width), height: Math.round(box.height) });
  } catch (error) { await logError('qr.capture', error); }
}

async function stopWhatsApp() {
  clearTimeout(qrWatchdog); qrWatchdog = null;
  if (pageProbe) { clearInterval(pageProbe); pageProbe = null; }
  if (pageProbeStop) { clearTimeout(pageProbeStop); pageProbeStop = null; }
  const client = waClient;
  waClient = null;
  waReady = false;
  if (!client) return;
  await Promise.race([
    Promise.resolve().then(() => client.destroy()).catch(error => logError('wa.destroy', error)),
    wait(8000)
  ]);
  await logEvent('wa.destroy');
}

// Page-level errors are the only place a broken WhatsApp Web load shows itself.
function watchPage() {
  if (pageProbe) clearInterval(pageProbe);
  if (pageProbeStop) clearTimeout(pageProbeStop);
  pageProbe = setInterval(() => {
    const page = waClient?.pupPage;
    if (!page) return;
    clearInterval(pageProbe); pageProbe = null;
    if (page.__aiReplyWired) return;
    page.__aiReplyWired = true;
    try {
      page.on('pageerror', error => { void logError('page.error', error); });
      page.on('requestfailed', request => { void logEvent('page.requestfailed', { url: String(request.url()).slice(0, 200), error: request.failure()?.errorText || '' }); });
      page.on('console', message => { if (message.type() === 'error') void logEvent('page.console', { text: String(message.text()).slice(0, 300) }); });
      void logEvent('page.wired', { url: page.url() });
    } catch (error) { void logError('page.wire', error); }
  }, 700);
  pageProbe.unref?.();
  pageProbeStop = setTimeout(() => { if (pageProbe) { clearInterval(pageProbe); pageProbe = null; } }, 45000);
  pageProbeStop.unref?.();
}

async function startWhatsApp({ plan } = {}) {
  if (waClient) return waInfo();
  const { Client, LocalAuth } = require('whatsapp-web.js');
  const attempt = plan || WA_ATTEMPTS[0];
  const attemptIndex = Math.max(0, WA_ATTEMPTS.indexOf(attempt));
  if (attempt.wipe) await resetSession(); else await clearCache();
  const executablePath = attempt.browser === 'bundled' ? undefined : findBrowser();
  const cache = webVersionCache();
  emitWa({
    phase: 'starting', error: '', detail: 'بفتح نافذة واتساب…', loading: null, qrAt: 0, qrImage: '',
    browser: executablePath || 'puppeteer default', cache: cache.type, attempt: attemptIndex, startedAt: Date.now()
  });
  await logEvent('wa.start', { executablePath: executablePath || 'puppeteer default', cache: cache.type, authPath: authDir(), wipe: attempt.wipe, attempt: attemptIndex, version: app.getVersion() });
  waClient = new Client({
    authStrategy: new LocalAuth({ dataPath: authDir() }),
    webVersionCache: cache,
    puppeteer: {
      headless: false,
      executablePath,
      defaultViewport: null,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--start-maximized']
    }
  });
  waClient.on('loading_screen', (percent, message) => {
    emitWa({ phase: 'loading', loading: percent, detail: `بيفتح واتساب ويب… ${percent}%` });
    void logEvent('wa.loading', { percent, message: String(message || '').slice(0, 120) });
  });
  waClient.on('qr', () => {
    emitWa({ phase: 'waiting_qr', qrAt: Date.now(), loading: 100, detail: 'نافذة واتساب اتفتحت. امسح كود QR من تليفونك.' });
    void logEvent('qr.received', { attempt: waState.attempt });
    setTimeout(() => { void captureQr(); }, 800).unref?.();
  });
  waClient.on('authenticated', () => { emitWa({ phase: 'authenticated', qrImage: '', detail: 'تم تسجيل الدخول على واتساب.' }); void logEvent('wa.authenticated'); });
  waClient.on('ready', async () => {
    waReady = true;
    const current = await readConfig().catch(() => ({}));
    await resolveSelfIds().catch(error => logError('wa.identity', error));
    const ids = waInfo();
    await logEvent('wa.config', { monitorAtConnect: monitorEnabled, groups: current.selectedGroups || [], autoSend: current.autoSend === true, phone: normalizeDigits(current.phone), selfName: current.selfName || '', provider: current.provider || '', wid: ids.wid, lid: ids.lid, pushname: ids.name });
    clearTimeout(qrWatchdog); qrWatchdog = null;
    emitWa({ phase: 'ready', qrImage: '', detail: 'واتساب جاهز والرصد يقدر يبدأ.' });
    void logEvent('wa.ready', waInfo());
  });
  waClient.on('disconnected', reason => { waReady = false; monitorEnabled = false; emitWa({ phase: 'disconnected', error: `اتفصل واتساب: ${reason}` }); void logEvent('wa.disconnected', { reason: String(reason) }); });
  waClient.on('auth_failure', message => { waReady = false; emitWa({ phase: 'failed', error: `فشل تسجيل الدخول: ${message}` }); void logError('wa.auth', new Error(String(message))); });
  waClient.on('error', error => { emitWa({ error: `خطأ من واتساب: ${error?.message || error}` }); void logError('client.error', error); });
  waClient.on('message', message => { void handleIncoming(message, 'message'); });
  // Messages you write from your own phone (or the linked device) arrive as
  // message_create with fromMe set, not as message. Without this a mention you
  // make yourself from the phone never reaches the pipeline.
  waClient.on('message_create', message => {
    if (message?.fromMe !== true) return;
    if (message.author) selfLids.add(String(message.author));
    if (message.from) selfLids.add(String(message.from));
    if (lastDraft && String(message.from || '') === lastDraft.chatId && Date.now() - lastDraft.at < 30 * 60 * 1000) {
      const finalText = String(message.body || '').trim();
      if (finalText && finalText !== lastDraft.original.trim()) {
        instructionsLib.appendDraft(app.getPath('userData'), { chatId: lastDraft.chatId, edited: true, original: lastDraft.original, edited_text: finalText, draftAt: new Date(lastDraft.at).toISOString() });
        void logEvent('draft.edited', { length: finalText.length, originalLength: lastDraft.original.length });
      }
      lastDraft = null;
    }
    if (Date.now() - lastSelfSendAt < 5000) return;
    if (sentIds.has(String(message.id?.id || ''))) return;
    void handleIncoming(message, 'message_create');
  });
  armQrWatchdog();
  watchPage();
  try {
    await waClient.initialize();
  } catch (error) {
    clearTimeout(qrWatchdog); qrWatchdog = null;
    await logError('wa.initialize', error);
    const hint = /could not find|failed to launch|spawn|enoent/i.test(String(error?.message || ''))
      ? ' التطبيق مش لاقي متصفح. نزّل Chrome أو Edge، أو حدّد مساره في AI_REPLY_BROWSER_PATH.'
      : '';
    emitWa({ phase: 'failed', error: `تعذر فتح واتساب: ${error?.message || error}.${hint}` });
    await stopWhatsApp();
    throw new Error(`تعذر فتح واتساب: ${error?.message || error}.${hint}`);
  }
  return waInfo();
}

async function restartWhatsApp({ plan } = {}) {
  await stopWhatsApp();
  return startWhatsApp({ plan });
}

async function scanGroups() {
  if (!waClient || !waReady) throw new Error('افتح واتساب واستنى لحد ما يبقى جاهز الأول.');
  const chats = await waClient.getChats();
  return chats.filter(chat => chat.isGroup).map(chat => ({ name: chat.name, id: chat.id?._serialized || '', preview: '', mentionHint: false, groupHint: true }));
}

async function detectIdentity() {
  if (!waClient || !waReady) throw new Error('واتساب لسه مش جاهز.');
  return waInfo();
}

function normalizeDigits(value) { return String(value || '').replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/\D/g, ''); }

// Nothing about the account is hard coded: the wid comes from the library, and
// the LID is read at connect time through every path the library offers, then
// learned from the account's own messages as a safety net.
async function resolveSelfIds() {
  const info = waInfo();
  const tried = [];
  const add = value => { const id = String(value || ''); if (id.includes('@')) selfLids.add(id); };
  add(info.lid);
  const client = waClient;
  if (!client) return tried;
  const wid = info.wid;
  if (!wid) return tried;
  try {
    if (typeof client.getContactLidAndPhone === 'function') {
      const rows = await client.getContactLidAndPhone([wid]);
      const row = Array.isArray(rows) ? rows[0] : rows;
      tried.push({ via: 'getContactLidAndPhone', lid: String(row?.lid || ''), pn: String(row?.pn || '') });
      add(row?.lid);
    } else {
      tried.push({ via: 'getContactLidAndPhone', result: 'not available in this library version' });
    }
  } catch (error) { tried.push({ via: 'getContactLidAndPhone', error: String(error?.message || error) }); }
  try {
    const contact = await client.getContactById(wid);
    const lid = contact?.lid?._serialized || contact?.lid || '';
    tried.push({ via: 'getContactById', lid: String(lid), id: String(contact?.id?._serialized || '') });
    add(lid);
  } catch (error) { tried.push({ via: 'getContactById', error: String(error?.message || error) }); }
  await logEvent('wa.identity', { wid: info.wid, lidFromInfo: info.lid, selfLids: [...selfLids], tried });
  return tried;
}

async function mentionPhone(id) {
  const client = waClient;
  if (!client) return '';
  try {
    if (typeof client.getContactLidAndPhone === 'function') {
      const rows = await client.getContactLidAndPhone([String(id)]);
      const row = Array.isArray(rows) ? rows[0] : rows;
      const phone = row?.pn || row?.phone || row?.phoneNumber || '';
      if (phone) return normalizeDigits(phone);
    }
  } catch (error) { await logError('mention.lid', error); }
  try {
    const contact = await client.getContactById(String(id));
    const phone = contact?.number || contact?.id?.user || '';
    if (phone) return normalizeDigits(phone);
  } catch {}
  return '';
}

async function isOwnMention(message, identity, config) {
  const selfPhone = normalizeDigits(config.phone || identity.phone);
  const selfIds = new Set([identity.wid, identity.lid, ...selfLids].filter(Boolean).map(String));
  const mentioned = (message.mentionedIds || []).map(String);
  if (mentioned.some(id => selfIds.has(id))) return true;
  if (message.fromMe === true && mentioned.includes(String(message.author || ''))) return true;
  if (selfPhone) {
    if (mentioned.some(id => !String(id).includes('@lid') && normalizeDigits(id).includes(selfPhone))) return true;
    for (const id of mentioned) {
      if (!String(id).includes('@lid')) continue;
      const phone = await mentionPhone(id);
      if (phone && (phone === selfPhone || phone.endsWith(selfPhone) || selfPhone.endsWith(phone))) return true;
    }
  }
  const name = String(config.selfName || identity.name || '').trim();
  return Boolean(name) && String(message.body || '').includes(`@${name}`);
}

async function recentContext(chat, limit = 4) {
  try {
    const messages = await chat.fetchMessages({ limit });
    return messages.map(item => `${item.fromMe ? 'أنا' : 'عضو'}: ${item.body || ''}`).join('\n');
  } catch (error) { await logError('context.fetch', error); return ''; }
}

// WhatsApp Web runs its composer on a Lexical editor: React/Lexical ignore
// scripted innerText or execCommand writes, so the draft is typed with real
// keyboard events after the composer takes focus. The selector list is ordered
// from the current structure to the oldest one, and whatever matched is written
// to the log so a future change is visible instead of silent.
const COMPOSER_SELECTORS = [
  '#main footer div[contenteditable="true"]',
  'footer div[contenteditable="true"]',
  '#main div[contenteditable="true"][data-tab]',
  'footer div[contenteditable="true"][data-lexical-editor="true"]',
  'footer div[role="textbox"][contenteditable="true"]',
  'footer div[contenteditable="true"][data-tab]',
  'footer div[contenteditable="true"][aria-placeholder]',
  'footer div[contenteditable="true"][title]',
  'footer div[contenteditable="true"]',
  'div[contenteditable="true"][data-lexical-editor="true"]'
];

async function findComposer(page) {
  for (const selector of COMPOSER_SELECTORS) {
    try {
      const handle = await page.$(selector);
      if (handle) return { selector, handle };
    } catch {}
  }
  return null;
}

async function footerSnippet(page) {
  try {
    return await page.evaluate(() => {
      const footer = document.querySelector('footer') || document.querySelector('#main');
      return footer ? String(footer.outerHTML).slice(0, 600) : '';
    });
  } catch { return ''; }
}

// WhatsApp ids come in several shapes: groups (@g.us), phone numbers (@c.us,
// @s.whatsapp.net) and LIDs (@lid), sometimes with a device suffix (:12). The
// same person can be addressed by phone in one place and by LID in another, so
// ids are compared on their digits, with the LID/phone pairs the library knows
// folded in.
const CHAT_ID_PATTERN = /\d[\d-]*(?::\d+)?@(?:g\.us|c\.us|lid|s\.whatsapp\.net)/;
const lidAliases = new Map();

function chatIdParts(raw) {
  const value = String(raw || '');
  const found = value.match(CHAT_ID_PATTERN);
  const id = found ? found[0] : value.trim();
  const at = id.indexOf('@');
  const local = (at >= 0 ? id.slice(0, at) : id).split(':')[0];
  const suffix = at >= 0 ? id.slice(at + 1) : '';
  return { id, digits: local.replace(/\D/g, ''), suffix };
}

function rememberLidPair(one, two) {
  const left = chatIdParts(one);
  const right = chatIdParts(two);
  if (!left.digits || !right.digits || left.digits === right.digits) return;
  lidAliases.set(left.digits, right.digits);
  lidAliases.set(right.digits, left.digits);
}

function sameChatId(one, two) {
  const left = chatIdParts(one);
  const right = chatIdParts(two);
  if (!left.digits || !right.digits) return false;
  if (left.digits === right.digits) return true;
  const forward = lidAliases.get(left.digits);
  if (forward && forward === right.digits) return true;
  const backward = lidAliases.get(right.digits);
  return Boolean(backward && backward === left.digits);
}

// Ask the library for the LID/phone pair behind a direct chat so both forms of
// the same conversation compare equal. Groups have no pair.
async function learnLidPair(id) {
  const parts = chatIdParts(id);
  if (!parts.digits || !/^(lid|c\.us|s\.whatsapp\.net)$/.test(parts.suffix)) return;
  if (!waClient || typeof waClient.getContactLidAndPhone !== 'function') return;
  try {
    const pairs = await waClient.getContactLidAndPhone([parts.id]);
    for (const pair of pairs || []) {
      if (pair && pair.lid && pair.pn) rememberLidPair(pair.lid, pair.pn);
    }
  } catch (error) { await logError('chat.lid', error); }
}

async function messageVisible(page, messageId) {
  if (!messageId) return false;
  try { return await page.evaluate(id => Boolean(document.querySelector(`[data-id="${id}"]`)), String(messageId)); } catch { return false; }
}

async function scrollToMessage(page, messageId) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await messageVisible(page, messageId)) return true;
    try {
      await page.evaluate(() => {
        const pane = document.querySelector('#main div[data-tab="8"], #main .copyable-area div[role="application"]');
        const target = pane || document.querySelector('#main');
        if (target) target.scrollTop = Math.max(0, target.scrollTop - 400);
      });
    } catch {}
    await wait(400);
  }
  return messageVisible(page, messageId);
}

// Which conversation the page is really showing. This reads the DOM only: the
// URL hash is a way to open a chat, never proof that it opened, because writing
// the hash would otherwise make the check pass itself.
async function chatInfo(page) {
  try {
    const info = await page.evaluate(() => {
      /*chat-info*/
      const pattern = /\d[\d-]*(?::\d+)?@(?:g\.us|c\.us|lid|s\.whatsapp\.net)/;
      const pick = value => {
        const match = String(value || '').match(pattern);
        return match ? match[0] : '';
      };
      const main = document.querySelector('#main');
      const header = document.querySelector('#main header');
      const title = header ? String(header.innerText || '').trim().split('\n')[0].slice(0, 120) : '';
      let id = '';
      if (header) {
        for (const node of [header, ...header.querySelectorAll('[data-id]')]) {
          const found = node && node.getAttribute ? pick(node.getAttribute('data-id')) : '';
          if (found) { id = found; break; }
        }
      }
      if (!id) {
        const nodes = [...document.querySelectorAll('#main [data-id]')].slice(0, 80);
        for (const node of nodes) {
          const found = node && node.getAttribute ? pick(node.getAttribute('data-id')) : '';
          if (found) { id = found; break; }
        }
      }
      const footer = document.querySelector('#main footer');
      return {
        id,
        title,
        hasMain: Boolean(main),
        hasFooter: Boolean(footer),
        composers: main ? main.querySelectorAll('[contenteditable="true"]').length : 0
      };
    });
    if (!info || typeof info !== 'object') return { id: '', title: '', hasMain: false, hasFooter: false, composers: 0 };
    return info;
  } catch { return { id: '', title: '', hasMain: false, hasFooter: false, composers: 0 }; }
}

async function activeChatId(page) {
  const info = await chatInfo(page);
  return info.id || '';
}

function chatReadyTimeoutMs() {
  const override = Number(process.env.AI_REPLY_CHAT_POLL_MS || 0);
  return override > 0 ? override : 8000;
}

// A chat counts as open only when the conversation pane is there with a
// composer in it, and the id (or, when the DOM carries no id, the header name)
// is the chat we meant.
async function waitForChatReady(page, chatId, name, timeoutMs = chatReadyTimeoutMs()) {
  const deadline = Date.now() + timeoutMs;
  let info = { id: '', title: '', hasMain: false, hasFooter: false, composers: 0 };
  for (;;) {
    info = await chatInfo(page);
    const ready = info.hasFooter && info.composers > 0;
    const idOk = sameChatId(info.id, chatId);
    const nameOk = !info.id && Boolean(name) && String(info.title || '').includes(name);
    if (ready && (idOk || nameOk)) return { ok: true, ...info };
    if (Date.now() >= deadline) return { ok: false, ...info };
    await wait(250);
  }
}

// One diagnostic line per failed attempt: what the pane looks like, so the next
// log answers the question instead of leaving it to guesswork.
async function chatDiagnostics(page) {
  try {
    return await page.evaluate(() => {
      /*chat-diag*/
      const main = document.querySelector('#main');
      return {
        hasMain: Boolean(main),
        hasFooter: Boolean(document.querySelector('#main footer')),
        composersPage: document.querySelectorAll('[contenteditable="true"]').length,
        composersMain: main ? main.querySelectorAll('[contenteditable="true"]').length : 0,
        mainHtml: main ? String(main.outerHTML).slice(0, 400) : ''
      };
    }) || {};
  } catch { return {}; }
}

// Search the sidebar by the chat's own name. The id never appears in the UI, so
// the name is what a person would use, and the search result count is logged.
async function searchAndOpenByName(page, name) {
  const selectors = [
    '#side div[contenteditable="true"][data-tab="3"]',
    '#side [role="textbox"][contenteditable="true"]',
    '#side div[contenteditable="true"]',
    '#side input[type="text"]'
  ];
  for (const selector of selectors) {
    let box = null;
    try { box = await page.$(selector); } catch {}
    if (!box) continue;
    try {
      await box.click();
      await wait(200);
      await page.keyboard.type(name, { delay: 40 });
      await wait(900);
      const found = await page.evaluate(target => {
        const rows = [...document.querySelectorAll('#pane-side [role="listitem"], #pane-side [data-testid="cell-frame-container"], #pane-side [role="row"], #pane-side li')];
        const matching = rows.filter(row => String(row.innerText || '').includes(target));
        if (!matching.length) return { results: 0, clicked: false, html: '' };
        const row = matching[0];
        const inner = row.querySelector('[role="gridcell"]') || row.querySelector('[data-testid="cell-frame-container"]') || row;
        inner.click();
        row.click();
        return { results: matching.length, clicked: true, html: String(row.outerHTML).slice(0, 400) };
      }, name);
      const results = Number(found && found.results) || 0;
      const clicked = Boolean(found && found.clicked);
      return { ok: clicked, results, reason: clicked ? '' : 'no-result', selector, html: String((found && found.html) || '').slice(0, 400) };
    } catch (error) { await logError('chat.search', error); }
  }
  return { ok: false, results: 0, reason: 'no-search-box', selector: '', html: '' };
}

// The direct route: the page itself can be told which chat to show.
async function openByHash(page, chatId) {
  try {
    await page.evaluate(id => { location.hash = `#/chat/${id}`; return true; }, chatId);
  } catch (error) { await logError('chat.hash', error); return { ok: false, activeId: '' }; }
  await wait(600);
  const landed = await waitForChatReady(page, chatId, '');
  return { ok: landed.ok, activeId: landed.id || '' };
}

// The draft has to land in the conversation the message came from, and the id
// is not shown anywhere in the interface, so every step is tried and timed: the
// library's own open, then the name in the sidebar search, then direct routing.
async function openChatFor(chat) {
  const page = waPage();
  const chatId = String(chat?.id?._serialized || '');
  const targetId = chatId;
  const startedAt = Date.now();
  const note = async (step, extra = {}) => {
    await logEvent('chat.open.step', { chat: String(chat?.name || ''), step, ms: Date.now() - startedAt, ...extra });
  };
  if (!page) return { ok: false, reason: 'no-page', targetId, activeId: '', name: String(chat?.name || '') };
  if (!chatId) return { ok: false, reason: 'no-chat-id', targetId: '', activeId: '', name: String(chat?.name || '') };
  let name = String(chat?.name || '').trim();
  if (!name && waClient && typeof waClient.getChatById === 'function') {
    try {
      const fresh = await waClient.getChatById(chatId);
      if (fresh && fresh.name) name = String(fresh.name).trim();
    } catch (error) { await logError('chat.name', error); }
  }
  await learnLidPair(chatId);
  const before = await chatInfo(page);
  if (sameChatId(before.id, chatId) && before.hasFooter && before.composers > 0) {
    await note('already-open', { activeId: before.id, title: before.title });
    return { ok: true, already: true, targetId, activeId: before.id, name };
  }
  let active = before.id || '';
  try {
    if (typeof chat.open === 'function') {
      await chat.open();
      const opened = await waitForChatReady(page, chatId, name);
      await note('library-open', { ok: opened.ok, activeId: opened.id || '', title: opened.title || '', ready: opened.hasFooter === true });
      if (opened.ok) return { ok: true, via: 'chat.open', targetId, activeId: opened.id || '', name };
      active = opened.id || active;
    } else {
      await note('library-open', { ok: false, skipped: 'no-open-method' });
    }
  } catch (error) {
    await logError('chat.open', error);
    await note('library-open', { ok: false, error: String(error?.message || error) });
  }
  if (name) {
    const search = await searchAndOpenByName(page, name);
    let landed = { ok: false, id: '' };
    if (search.ok) landed = await waitForChatReady(page, chatId, name);
    await note('search', { ok: landed.ok, results: search.results, clicked: search.ok, reason: search.reason || '', activeId: landed.id || '', selector: search.selector || '', rowHtml: search.html || '' });
    if (landed.ok) return { ok: true, via: 'search', targetId, activeId: landed.id || '', name };
    active = landed.id || active;
  } else {
    await note('search', { ok: false, reason: 'no-name' });
  }
  const routed = await openByHash(page, chatId);
  await note('hash', { ok: routed.ok, activeId: routed.activeId || '' });
  if (routed.ok) return { ok: true, via: 'hash', targetId, activeId: routed.activeId, name };
  active = routed.activeId || active;
  const diag = await chatDiagnostics(page);
  await note('give-up', { activeId: active, name, targetId, ...diag });
  return { ok: false, reason: 'not-opened', targetId, activeId: active, name };
}

// Reply-to-message: the quoted chip only appears when the message is answered
// through WhatsApp's own Reply action, so the menu is used and the result is
// written to the log either way.
async function quoteMessage(page, messageId) {
  if (!messageId) return { ok: false, reason: 'no-message-id' };
  try {
    const box = await page.evaluateHandle(id => document.querySelector(`[data-id="${id}"]`), String(messageId));
    const element = box.asElement();
    if (!element) return { ok: false, reason: 'message-not-found' };
    await element.hover();
    await wait(250);
    await element.click({ button: 'right' });
    await wait(500);
    const picked = await page.evaluate(() => {
      const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"], div[aria-label][role="button"]')];
      const reply = items.find(item => /رد|reply/i.test(String(item.innerText || item.getAttribute('aria-label') || '')));
      const target = reply || items[0];
      if (!target) return '';
      target.click();
      return String(target.innerText || target.getAttribute('aria-label') || 'menu-item');
    });
    await wait(500);
    const quoted = await page.evaluate(() => Boolean(document.querySelector('footer div[data-testid="reply-box"], footer [data-icon="quoted-message"], footer [aria-label*="قتباس"], footer div[class*="quoted"]')));
    return quoted ? { ok: true, via: picked || 'menu' } : { ok: false, reason: 'no-quote-chip', via: picked || '' };
  } catch (error) { await logError('reply.quote', error); return { ok: false, reason: String(error?.message || error) }; }
}

async function typeDraft(chat, message, text, behavior = BEHAVIOR_DEFAULTS) {
  const page = waPage();
  if (!page) return { ok: false, error: 'نافذة واتساب مش مفتوحة.' };
  try {
    const opened = await openChatFor(chat);
    if (!opened.ok) {
      const target = opened.targetId || String(chat?.id?._serialized || '');
      const active = opened.activeId || '';
      // Both ids, exactly as the page reported them, so a mismatch can be read
      // instead of guessed at.
      await logEvent('draft.abort', {
        reason: 'wrong-chat',
        detail: opened.reason,
        chat: chat?.name || '',
        'chat.targetId': target,
        'chat.activeId': active,
        targetDigits: chatIdParts(target).digits,
        activeDigits: chatIdParts(active).digits
      });
      await noteAttention({
        chat: chat?.name || '',
        chatId: target,
        body: String(message?.body || ''),
        reason: 'wrong-chat',
        error: `target=${target || 'unknown'} active=${active || 'unknown'}`
      });
      return { ok: false, reason: 'wrong-chat', error: 'مقدرتش أفتح المحادثة الصح، فوقفت من غير ما أكتب في مكان غلط.' };
    }
    await logEvent('chat.opened', { chat: chat?.name || '', via: opened.via || (opened.already ? 'already-open' : ''), chatId: String(chat?.id?._serialized || ''), 'chat.targetId': opened.targetId || '', 'chat.activeId': opened.activeId || '' });
    const messageId = String(message?.id?.id || '');
    if (messageId) await scrollToMessage(page, messageId);
    const quote = await quoteMessage(page, messageId);
    await logEvent('reply.quote', { ok: quote.ok, via: quote.via || '', reason: quote.reason || '' });
    const found = await findComposer(page);
    if (!found) {
      const snippet = await footerSnippet(page);
      await logEvent('wa.composer', { found: false, snippet });
      return { ok: false, error: 'مش لاقي مربع الكتابة في واتساب. (اتسجل شكل الفوتر في اللوج)' };
    }
    await logEvent('wa.composer', { found: true, selector: found.selector });
    await found.handle.click();
    await chat.sendStateTyping?.().catch(() => {});
    const startedAt = Date.now();
    const typingBudget = Math.min(45000, Math.max(3000, [...text].length * (40 + Math.random() * 100)));
    let lastTyping = Date.now();
    let typed = 0;
    let nextPause = randomBetween(8, 15);
    for (const character of [...text]) {
      if (character === '\n') { await page.keyboard.down('Shift'); await page.keyboard.press('Enter'); await page.keyboard.up('Shift'); }
      else if (character.codePointAt(0) > 0xffff) await page.keyboard.sendCharacter(character);
      else await page.keyboard.type(character);
      if (Date.now() - lastTyping > 3000) { await chat.sendStateTyping?.().catch(() => {}); lastTyping = Date.now(); }
      typed += 1;
      if (behavior.humanMode !== false && typed >= nextPause) { await wait(randomBetween(200, 600)); typed = 0; nextPause = randomBetween(8, 15); }
      await wait(behavior.humanMode === false ? 0 : 40 + Math.random() * 100);
    }
    const typedMs = Date.now() - startedAt;
    if (behavior.humanMode !== false && typedMs < typingBudget) await wait(typingBudget - typedMs);
    await wait(behavior.humanMode === false ? 0 : randomBetween(1000, 2000));
    let verified = false;
    try {
      const written = await found.handle.evaluate(node => String(node.innerText || node.textContent || ''));
      verified = written.trim().length >= text.trim().length * 0.9;
      await logEvent('wa.draft', { selector: found.selector, expected: text.length, written: written.length, verified, quoted: quote.ok, ms: Date.now() - startedAt, typingBudget: Math.round(typingBudget) });
    } catch {}
    return { ok: true, sent: false, verified, quoted: quote.ok, selector: found.selector };
  } catch (error) { await logError('draft.type', error); return { ok: false, error: error.message }; }
}

function splitReply(text, limit) {
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('؟ '), window.lastIndexOf('\n'));
    const at = cut > limit * 0.5 ? cut + 1 : limit;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}

// One path for drafts and for auto-send: the chat is opened, the message is
// quoted, the composer is typed into with real key events, and only then does
// auto-send press Enter. The library call stays as a logged fallback.
// The fast route: nothing is typed in the window. The reply goes out through
// the library and is logged as its own route so the log never implies a
// visible send that did not happen.
async function sendFast(chat, message, text, via = 'fast') {
  let sentOk = false;
  const quoted = typeof message?.reply === 'function';
  try {
    const sent = quoted ? await message.reply(text) : await waClient.sendMessage(chat.id._serialized, text);
    if (sent?.id?.id) sentIds.add(String(sent.id.id));
    sentOk = true;
  } catch (error) { await logError('send.fast', error); }
  lastSelfSendAt = Date.now();
  await logEvent('send.via', { via, quoted, ok: sentOk });
  if (!sentOk) throw new Error('مقدرتش أبعت الرد.');
  return { ok: true, sent: true, via, quoted };
}

async function pressEnterAndVerify(page) {
  await page.keyboard.press('Enter');
  await wait(1200);
  const left = await page.evaluate(() => {
    const box = document.querySelector('footer div[contenteditable="true"][data-lexical-editor="true"], footer div[contenteditable="true"]');
    return box ? String(box.innerText || box.textContent || '').trim().length : 0;
  });
  return left === 0;
}

// A reply longer than the split limit goes out in parts, each one typed and
// sent on its own, with a pause between them. The quote rides on the first part.
async function deliverReply(chat, message, text, autoSend, behavior = BEHAVIOR_DEFAULTS) {
  if (autoSend && behavior.visibleTyping === false) return sendFast(chat, message, text);
  const limit = Number(behavior.splitAfterChars) || 0;
  const parts = autoSend && limit > 0 ? splitReply(text, limit) : [text];
  const startedAt = Date.now();
  const page = waPage();
  let via = 'ui';
  let quoted = false;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const composed = await typeDraft(chat, index === 0 ? message : null, part, behavior);
    if (!composed.ok) {
      // The conversation could not be opened, but the reply belongs to it: it
      // goes out through the direct route instead of being lost. Nothing is
      // typed anywhere else, so it can never land in the wrong chat.
      if (autoSend && composed.reason === 'wrong-chat') {
        await logEvent('reply.wrong_chat', { chat: chat?.name || '', chatId: String(chat?.id?._serialized || ''), via: 'store-fallback', part: index + 1, parts: parts.length });
        const rest = parts.slice(index).join('\n');
        const sent = await sendFast(chat, message, rest, 'store-fallback');
        if (parts.length > 1) await logEvent('reply.parts', { parts: parts.length, ms: Date.now() - startedAt, via: sent.via });
        return { ...sent, quoted };
      }
      return composed;
    }
    quoted = quoted || composed.quoted === true;
    if (!autoSend) return { ...composed, sent: false, via: 'ui' };
    await wait(randomBetween(behavior.postTypeMinMs ?? 1000, behavior.postTypeMaxMs ?? 2000));
    let sentOk = false;
    try {
      sentOk = await pressEnterAndVerify(page);
      if (!sentOk) throw new Error('الكومبوزر لسه فيه نص بعد Enter');
    } catch (error) {
      await logError('send.ui', error);
    }
    if (!sentOk) {
      via = 'api-fallback';
      const rest = parts.slice(index).join('\n');
      try {
        const sent = typeof message?.reply === 'function' ? await message.reply(rest) : await waClient.sendMessage(chat.id._serialized, rest);
        if (sent?.id?.id) sentIds.add(String(sent.id.id));
        sentOk = true;
      } catch (error) {
        await logError('send.api', error);
      }
      if (!sentOk) {
        await logEvent('send.via', { via, quoted, ok: false });
        throw new Error('مقدرتش أبعت الرد من الواجهة ولا من الـAPI.');
      }
      break;
    }
    if (index < parts.length - 1) await wait(randomBetween(behavior.partPauseMinMs ?? 1500, behavior.partPauseMaxMs ?? 4000));
  }
  if (parts.length > 1) await logEvent('reply.parts', { parts: parts.length, ms: Date.now() - startedAt, via });
  lastSelfSendAt = Date.now();
  await logEvent('send.via', { via, quoted, ok: true });
  return { ok: true, sent: true, via, quoted };
}

async function handleIncoming(message, origin = 'message') {
  try {
    const chatId = String(message.from || '');
    const isGroup = chatId.endsWith('@g.us');
    const mentioned = (message.mentionedIds || []).length;
    const fromMe = message.fromMe === true;
    await logEvent('message.seen', { origin, chatId: chatId.slice(0, 40), isGroup, fromMe, mentioned, bodyLength: String(message.body || '').length });
    if (!isGroup) { await logEvent('message.skip', { reason: 'not-group', origin }); return; }
    const config = await readConfig();
    const chat = await message.getChat().catch(error => { void logError('chat.get', error); return null; });
    const chatName = chat?.name || '';
    const identity = waInfo();
    const mine = await isOwnMention(message, identity, config);
    if (!monitorEnabled) {
      await logEvent('message.skip', { reason: 'monitor-off', chat: chatName, ownMention: mine });
      if (mine) await noteAttention({ chat: chatName, chatId, body: String(message.body || ''), reason: 'monitor-off' });
      if (mine) emit(`في منشن في ${chatName || 'جروب'} بس الرصد متوقف. اضغط «ابدأ الرصد».`);
      return;
    }
    const groups = (config.selectedGroups || []).map(value => String(value).trim()).filter(Boolean);
    if (!groups.length) {
      await logEvent('message.skip', { reason: 'no-groups-selected', chat: chatName, ownMention: mine });
      emit('في رسالة في جروب بس مفيش مجموعة مختارة. اعمل جرد المحادثات واختار المجموعات.');
      return;
    }
    const selected = groups.includes(chatName.trim()) || (config.selectedGroupIds || []).includes(chatId);
    if (!selected) {
      await logEvent('message.skip', { reason: 'group-not-selected', chat: chatName, selected: groups, ownMention: mine });
      if (mine) emit(`في منشن في «${chatName}» بس المجموعة دي مش مختارة في الرصد.`);
      return;
    }
    await logEvent('message.in', { chat: chatName, author: message.author, hasMentionIds: mentioned, origin, selfWid: identity.wid, selfLid: identity.lid, selfPhone: normalizeDigits(config.phone) });
    if (!mine) {
      const resolved = [];
      for (const id of (message.mentionedIds || [])) resolved.push({ id: String(id), phone: String(id).includes('@lid') ? await mentionPhone(id) : normalizeDigits(id) });
      await logEvent('message.skip', { chat: chatName, reason: 'not-own-mention', mentionedIds: (message.mentionedIds || []).map(String), resolved, selfWid: identity.wid, selfLid: identity.lid, selfLids: [...selfLids], selfPhone: normalizeDigits(config.phone), selfName: String(config.selfName || '') });
      return;
    }
    const behavior = behaviorOf(config);
    if (savingsOf(config).trivialSkip && instructionsLib.isTrivial(message.body)) {
      await logEvent('message.skip', { chat: chatName, reason: 'trivial', llmCalled: false });
      await noteAttention({ chat: chatName, chatId, body: String(message.body || ''), reason: 'trivial' });
      await logEvent('llm.called', { called: false, reason: 'trivial' });
      await logEvent('savings', { directFact: false, trivialSkip: true, cacheHit: false, ruleIntent: savingsOf(config).ruleIntent, shortContext: savingsOf(config).shortContext });
      return;
    }
    enqueueJob({ chatId, chat, chatName, message, body: String(message.body || ''), config, behavior, enteredAt: Date.now() });
    void runQueue();
    return;
  } catch (error) {
    emit(`تعذر معالجة الرسالة: ${error.message}`);
    await logError('message.handle', error);
  }
}

async function processJob(job) {
  const { chat, chatId, chatName, message, config, behavior } = job;
  currentJob = { chatName, enteredAt: job.enteredAt, startedAt: Date.now() };
  await logEvent('queue.start', { chat: chatName, waitedMs: Date.now() - job.enteredAt });
  try {
    if (savingsOf(config).trivialSkip && instructionsLib.isTrivial(message.body)) {
      await logEvent('message.skip', { chat: chatName, reason: 'trivial', llmCalled: false });
      await noteAttention({ chat: chatName, chatId, body: String(message.body || ''), reason: 'trivial' });
      await logEvent('llm.called', { called: false, reason: 'trivial' });
      await logEvent('savings', { directFact: false, trivialSkip: true, cacheHit: false, ruleIntent: savingsOf(config).ruleIntent, shortContext: savingsOf(config).shortContext });
      return;
    }
    const ageMinutes = message.timestamp ? (Date.now() / 1000 - Number(message.timestamp)) / 60 : 0;
    if (ageMinutes > behavior.staleAfterMinutes) {
      await logEvent('message.skip', { chat: chatName, reason: 'stale', ageMinutes: Math.round(ageMinutes) });
      await noteAttention({ chat: chatName, chatId, body: String(message.body || ''), reason: 'stale' });
      return;
    }
    const nowMs = Date.now();
    if (nowMs < restUntil) { await logEvent('message.skip', { chat: chatName, reason: 'resting', minutesLeft: Math.ceil((restUntil - nowMs) / 60000) }); return; }
    const perHour = replyTimes.filter(at => nowMs - at < 3600000).length;
    const perDay = replyTimes.filter(at => nowMs - at < 86400000).length;
    if (perHour >= behavior.maxPerHour || perDay >= behavior.maxPerDay) {
      restUntil = nowMs + behavior.restMinutes * 60000;
      await logEvent('reply.rate_limited', { perHour, perDay, restMinutes: behavior.restMinutes });
      await noteAttention({ chat: chatName, chatId, body: String(message.body || ''), reason: 'rate-limit' });
      emit(`وصلت لحد الردود (${perHour} في الساعة). هرتاح ${behavior.restMinutes} دقيقة.`);
      return;
    }
    if (Math.random() < behavior.skipRate) {
      await logEvent('reply.skipped', { chat: chatName, reason: 'random', skipRate: behavior.skipRate });
      await noteAttention({ chat: chatName, chatId, body: String(message.body || ''), reason: 'random-skip' });
      emit(`سكت على منشن في ${chatName} (تخطي عشوائي ${Math.round(behavior.skipRate * 100)}%).`);
      return;
    }
    const replyDelay = randomBetween(behavior.replyDelayMinMs, behavior.replyDelayMaxMs);
    await logEvent('message.mention', { chat: chatName, humanMode: behavior.humanMode, replyDelay, skipRate: behavior.skipRate, maxPerHour: behavior.maxPerHour, maxPerDay: behavior.maxPerDay });
    const blocked = String(config.blocked || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    const senderDigits = normalizeDigits(message.author);
    if (blocked.some(value => normalizeDigits(value) ? senderDigits.includes(normalizeDigits(value)) : String(message.author).includes(value))) {
      emit(`تخطيت رسالة في ${chat.name} حسب قائمة المنع.`);
      await logEvent('message.skip', { chat: chat.name, reason: 'blocked', author: message.author });
      await noteAttention({ chat: chat.name, chatId, body: String(message.body || ''), reason: 'blocked' });
      return;
    }
    emit(`منشن في ${chat.name}؛ هستنى ${Math.round(replyDelay / 1000)} ثانية قبل ما أبدأ.`);
    await wait(replyDelay);
    await wait(randomBetween(behavior.readPauseMinMs, behavior.readPauseMaxMs));
    const savingsForContext = savingsOf(config);
    const contextLimit = savingsForContext.shortContext ? Math.max(1, Math.min(20, Number(config.contextMessages ?? 4))) : 8;
    const context = await recentContext(chat, contextLimit);
    await logEvent('reply.request', { chat: chat.name, provider: config.provider, model: config.model, messageLength: String(message.body || '').length });
    let plan;
    try { plan = await composeReply(config, String(message.body || ''), context, chat.name); }
    catch (error) { await logError('reply.failed', error); emit(`تعذر تجهيز الرد: ${error.message}`); return; }
    await logEvent('reply.received', { chat: chat.name, length: plan.text.length, intent: plan.intent, fallback: plan.fallback === true });
    if (plan.fallback) await noteAttention({ chat: chat.name, chatId, body: String(message.body || ''), reason: 'fallback' });
    const draft = instructionsLib.appendDraft(app.getPath('userData'), { chat: chat.name, chatId: String(message.from || ''), intent: plan.intent, fallback: plan.fallback === true, incoming: String(message.body || '').slice(0, 500), original: plan.text });
    const result = await deliverReply(chat, message, plan.text, config.autoSend === true, behavior);
    replyTimes.push(Date.now());
    if (!result.sent) lastDraft = { id: draft.at, chatId: String(message.from || ''), original: plan.text, at: Date.now() };
    await logEvent('reply.delivered', { chat: chat.name, ...result });
    if (!result.ok) { emit(`تعذرت كتابة الرد في ${chat.name}: ${result.error || 'سبب غير معروف'}`); return; }
    emit(result.sent ? `اترسل الرد في ${chat.name}.` : `اتكتب رد كمسودة في ${chat.name}.`);
  } catch (error) {
    // A failure in our own code is not an answer. Log it in full, skip the
    // message, and never send anything to the group.
    await logEvent('reply.error', { chat: chatName, message: String(error?.message || error), stack: String(error?.stack || '').slice(0, 1200) });
    await logEvent('message.skip', { chat: chatName, reason: 'error', error: String(error?.message || error) });
    await noteAttention({ chat: chatName, chatId, body: String(message.body || ''), reason: 'error', error: String(error?.message || error) });
    emit(`حصل خطأ وأنا بجهز الرد في ${chatName}، فتخطيت الرسالة من غير ما أبعت حاجة. التفاصيل في اللوج.`);
  } finally {
    currentJob = null;
  }
}

async function runQueue() {
  if (processingQueue) return;
  processingQueue = true;
  try {
    while (replyQueue.length) {
      const job = replyQueue.shift();
      const behavior = job.behavior || BEHAVIOR_DEFAULTS;
      const waitedMs = Date.now() - job.enteredAt;
      if (waitedMs > behavior.staleAfterMinutes * 60000) {
        queueStats.skipped += 1;
        await logEvent('queue.skip', { chat: job.chatName, reason: 'stale', waitedMs });
        continue;
      }
      const nowMs = Date.now();
      const perMinute = replyTimes.filter(at => nowMs - at < 60000).length;
      if (perMinute >= behavior.maxPerMinute) {
        queueStats.skipped += 1;
        await logEvent('queue.skip', { chat: job.chatName, reason: 'rate-minute', perMinute });
        continue;
      }
      try { await processJob(job); queueStats.processed += 1; }
      catch (error) { await logError('queue.job', error); await logEvent('message.skip', { chat: job.chatName, reason: 'error' }); queueStats.skipped += 1; }
      await logEvent('queue.exit', { chat: job.chatName, queued: replyQueue.length });
    }
  } finally { processingQueue = false; }
}
ipcMain.handle('config:load', async () => { const config = await readConfig(); if (sessionApiKey) config.apiKey = sessionApiKey; return { ...config, providers }; });
ipcMain.handle('config:save', (_event, config) => saveConfig(config));
ipcMain.handle('whatsapp:open', async () => startWhatsApp());
ipcMain.handle('whatsapp:reload', async () => { if (!waClient) return startWhatsApp(); const page = waPage(); if (page) await page.reload(); return waInfo(); });
ipcMain.handle('whatsapp:reset', async () => { await resetSession(); await logEvent('wa.session.reset'); return { ok: true }; });
ipcMain.handle('whatsapp:restart', async () => restartWhatsApp({ plan: WA_ATTEMPTS[0] }));
ipcMain.handle('whatsapp:status', () => waStatus());
ipcMain.handle('whatsapp:scan', async () => scanGroups());
ipcMain.handle('whatsapp:identity', async () => detectIdentity());
ipcMain.handle('ai:test', (_event, config) => testApi(config));
ipcMain.handle('monitor:status', () => ({ active: monitorEnabled, ready: waReady }));
ipcMain.handle('queue:status', () => queueStatus());
ipcMain.handle('attention:list', async () => {
  const rows = await readAttention();
  return rows.filter(row => !row.resolved).slice(-200).reverse();
});
ipcMain.handle('attention:resolve', async (_event, at, action) => {
  const rows = await readAttention();
  const next = rows.map(row => (row.at === at ? { ...row, resolved: true, resolution: action } : row));
  await fs.writeFile(attentionPath(), next.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8');
  await logEvent('attention.resolve', { at, action });
  return { ok: true };
});
ipcMain.handle('attention:open', async (_event, chatId) => {
  const chat = waClient ? await waClient.getChatById(chatId).catch(() => null) : null;
  if (!chat) return { ok: false, error: 'المحادثة مش موجودة.' };
  const opened = await openChatFor(chat);
  return { ok: opened.ok, error: opened.ok ? '' : 'مقدرتش أفتح المحادثة.' };
});
ipcMain.handle('logs:path', () => ({ dir: logDirPath(), file: logFilePath() }));
ipcMain.handle('instructions:load', () => {
  const loaded = instructionsLib.load(app.getPath('userData'));
  return { ...loaded, path: instructionsLib.instructionsPath(app.getPath('userData')), defaults: instructionsLib.defaultInstructions() };
});
ipcMain.handle('instructions:save', async (_event, raw) => {
  const instructions = instructionsLib.save(app.getPath('userData'), raw);
  await logEvent('instructions.save', { facts: instructions.facts.length, forbidden: instructions.forbidden.length, examples: instructions.examples.length });
  return { ok: true, instructions };
});
ipcMain.handle('instructions:reset', async () => {
  const instructions = instructionsLib.reset(app.getPath('userData'));
  await logEvent('instructions.reset');
  return { ok: true, instructions };
});
ipcMain.handle('drafts:list', () => instructionsLib.readDrafts(app.getPath('userData')).slice(-200).reverse());
ipcMain.handle('drafts:export', async () => {
  const result = instructionsLib.exportDrafts(app.getPath('userData'), path.join(app.getPath('userData'), 'exports'));
  await logEvent('drafts.export', { total: result.total, edited: result.edited });
  return { ok: true, ...result };
});
ipcMain.handle('drafts:open', async () => { const dir = path.join(app.getPath('userData'), 'exports'); await fs.mkdir(dir, { recursive: true }); const error = await shell.openPath(dir); return { ok: !error, error, dir }; });
ipcMain.handle('logs:open', async () => { await fs.mkdir(logDirPath(), { recursive: true }); const error = await shell.openPath(logDirPath()); return { ok: !error, error }; });
ipcMain.handle('monitor:set', async (_event, enabled) => {
  if (!enabled) { monitorEnabled = false; emit('تم إيقاف الرصد.'); await logEvent('monitor.stop'); await logEvent('wa.state', { monitor: false, ready: waReady }); return { active: false }; }
  const config = await readConfig();
  if (!waClient || !waReady) throw new Error('افتح واتساب واستنى لحد ما يبقى جاهز الأول.');
  if (!config.selectedGroups?.length) throw new Error('اعمل جرد للمجموعات وحدد المجموعات المسموح بها.');
  if (!normalizeDigits(config.phone) && !String(config.selfName || '').trim()) {
    const identity = waInfo();
    const next = { ...config, phone: identity.phone || '', selfName: identity.name || '', selfWid: identity.wid || '' };
    if (!next.phone && !next.selfName) throw new Error('واتساب لسه مجابش هوية الحساب. استنى ثانية وجرب تاني.');
    await saveConfig(next);
  }
  await resolveSelfIds().catch(error => logError('wa.identity', error));
  const currentIdentity = waInfo();
  if (currentIdentity.lid && config.selfLid !== currentIdentity.lid) {
    await saveConfig({ selfLid: currentIdentity.lid }).catch(() => {});
  }
  monitorEnabled = true;
  if (!selfLids.size) emit('بدأ الرصد. معرّف LID لسه مش معروف وهيتعلم من أول رسالة تبعتها أو من أول منشن، واللوج بيسجل كل محاولة.');
  emit(`بدأ الرصد على ${config.selectedGroups.length} مجموعة.`);
  const behavior = behaviorOf(config);
  await logEvent('wa.behavior', { ...behavior, humanMode: behavior.humanMode, visibleTyping: behavior.visibleTyping !== false });
  await logEvent('wa.state', { monitor: monitorEnabled, ready: waReady, groups: (config.selectedGroups || []).length });
  await logEvent('monitor.start', { groups: config.selectedGroups, groupIds: config.selectedGroupIds || [], provider: config.provider, model: config.model, autoSend: config.autoSend === true, wid: waInfo().wid, lid: waInfo().lid, selfLids: [...selfLids], phone: normalizeDigits(config.phone), selfName: config.selfName || '' });
  return { active: true };
});

app.whenReady().then(() => {
  void logEvent('app.start', { version: app.getVersion(), userData: app.getPath('userData'), logs: logDirPath(), chrome: process.versions.chrome });
  createWindow();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

// Exported for the tests that check the chat-id matching rules.
module.exports = { sameChatId, chatIdParts, rememberLidPair };
