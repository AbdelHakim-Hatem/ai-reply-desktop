// End-to-end pipeline check for AI Reply Desktop.
//
// Runs the real main.cjs inside Electron, but points the WhatsApp window at a
// local page that mimics the parts of WhatsApp Web the app reads, stubs the AI
// provider at the network boundary, and lets the mock page capture the send
// click instead of sending anything. Nothing here touches a real account.
//
//   npm run test:e2e        (needs a display, e.g. xvfb-run on a headless machine)
//
// Exit code 0 means every check passed.

// Electron only. `node --test` also walks this folder, so bail out cleanly there.
if (!process.versions.electron) {
  console.log('pipeline.e2e.cjs needs Electron: run `npm run test:e2e` on a machine with a display.');
  process.exit(0);
}

const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-reply-e2e-'));
app.setPath('userData', userData);
process.env.AI_REPLY_WA_URL = 'file://' + path.join(__dirname, 'e2e-mock-whatsapp.html');

const CANNED_REPLY = 'أهلا بيك، سعر الخدمة 100 جنيه والمدة 3 أيام.';
const KNOWLEDGE = 'سعر الخدمة 100 جنيه. المدة 3 أيام. الدعم من 9 صباحًا لـ6 مساءً.';
const PERSONA = 'رد بالمصري، ودود ومختصر، بدون مقدمات طويلة.';
const OWN_PHONE = '+201014888600';

const providerCalls = [];
let providerMode = 'ok';

global.fetch = async (url, init) => {
  const body = init && init.body ? JSON.parse(init.body) : null;
  providerCalls.push({ url, body, hasSignal: Boolean(init && init.signal) });
  if (providerMode === 'error') {
    return new Response(JSON.stringify({ error: { message: 'rate limited by provider' } }), { status: 429 });
  }
  return new Response(JSON.stringify({ choices: [{ message: { content: CANNED_REPLY } }] }), { status: 200 });
};

require('./main.cjs');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
function check(step, label, ok, observed) {
  results.push({ step, label, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step.padEnd(6)} ${label}  ::  ${observed}`);
}

function windowFor(part) {
  return BrowserWindow.getAllWindows().find(item => item.webContents.getURL().includes(part));
}

async function main() {
  await sleep(1500);
  // The entry point for this harness lives in test/e2e, so Electron resolves the
  // app's own loadFile('index.html') against that folder. Load the real window
  // from the project root before driving it.
  const uiWindow = BrowserWindow.getAllWindows()[0];
  if (!uiWindow) throw new Error('the app window did not open');
  await uiWindow.loadFile(path.join(__dirname, 'index.html'));
  await sleep(800);
  const uiEval = code => uiWindow.webContents.executeJavaScript(code, true);

  await uiEval(`window.__logs = []; window.desktop.onMonitor(message => window.__logs.push(message)); 'ok'`);
  await uiEval('window.desktop.openWhatsApp()');
  await sleep(1500);
  const waWindow = windowFor('mock-whatsapp');
  if (!waWindow) throw new Error('the WhatsApp window did not open on the mock page');
  const waEval = code => waWindow.webContents.executeJavaScript(code, true);

  const baseConfig = {
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    apiKey: 'test-key',
    phone: OWN_PHONE,
    selfName: '',
    selfUsername: '',
    selfWid: '',
    knowledge: KNOWLEDGE,
    persona: PERSONA,
    blocked: '',
    autoSend: false
  };

  const ownMentionChat = {
    name: 'فريق الدعم',
    preview: 'أحمد: @+201014888600 محتاج أعرف سعر الخدمة',
    messages: [
      { dir: 'out', sender: 'أنا', text: 'صباح الخير يا جماعة' },
      { dir: 'in', sender: 'أحمد', text: '@+201014888600 محتاج أعرف سعر الخدمة', mentionId: '201014888600@s.whatsapp.net', mentionLabel: '@+201014888600' }
    ]
  };
  const otherMentionChat = {
    name: 'مجموعة الأصدقاء',
    preview: 'محمود: @Ahmed عامل ايه النهاردة',
    messages: [
      { dir: 'in', sender: 'محمود', text: '@Ahmed عامل ايه النهاردة', mentionId: '201111111111@s.whatsapp.net', mentionLabel: '@Ahmed' }
    ]
  };

  async function run({ chats, config, mode = 'ok', hideSend = false, waitMs = 5200 }) {
    providerMode = mode;
    providerCalls.length = 0;
    await uiEval('window.desktop.monitor(false)');
    await waEval('window.__reset()');
    if (hideSend) await waEval('window.hideSendButton()');
    await waEval(`window.renderChats(${JSON.stringify(chats)})`);
    await uiEval('window.__logs.length = 0');
    await uiEval(`window.desktop.save(${JSON.stringify({ ...baseConfig, ...config })})`);
    await uiEval('window.desktop.monitor(true)');
    await sleep(waitMs);
    const active = await uiEval('window.desktop.monitorStatus()');
    await uiEval('window.desktop.monitor(false)');
    return {
      activeWhileRunning: active.active,
      state: await waEval('window.__state'),
      composer: await waEval('window.readComposer()'),
      logs: await uiEval('window.__logs'),
      calls: providerCalls.slice()
    };
  }

  // ---------------------------------------------------------------- DETECT
  const detect = await run({
    chats: [otherMentionChat, ownMentionChat],
    config: { selectedGroups: ['مجموعة الأصدقاء', 'فريق الدعم'] }
  });

  check('DETECT', 'the group that mentions the account is the one opened for a reply',
    detect.state.openedChat === 'فريق الدعم', `openedChat=${detect.state.openedChat}`);
  check('DETECT', 'the group whose mention is for someone else is opened, checked and skipped',
    detect.state.openedChats.includes('مجموعة الأصدقاء') && detect.logs.some(m => m.includes('اتخطت رسالة في مجموعة الأصدقاء')),
    `openedChats=${JSON.stringify(detect.state.openedChats)}`);
  check('DETECT', 'a skipped group does not starve the real mention behind it in the same tick',
    detect.calls.length === 1 && detect.logs.some(m => m.includes('فريق الدعم')),
    `providerCalls=${detect.calls.length}`);

  const detectNegative = await run({
    chats: [otherMentionChat],
    config: { selectedGroups: ['مجموعة الأصدقاء'] }
  });
  check('DETECT', 'a message that mentions someone else never triggers a reply',
    detectNegative.calls.length === 0 && detectNegative.composer === '' && detectNegative.state.sent.length === 0,
    `providerCalls=${detectNegative.calls.length} composer=${JSON.stringify(detectNegative.composer)}`);

  // ----------------------------------------------------------------- WRITE
  const write = detect;
  const prompt = write.calls[0] ? write.calls[0].body.messages.map(part => part.content).join('\n') : '';
  check('WRITE', 'the request carries the knowledge base, the persona and the message itself',
    prompt.includes('100 جنيه') && prompt.includes('ودود ومختصر') && prompt.includes('محتاج أعرف سعر الخدمة'),
    `promptChars=${prompt.length}`);
  check('WRITE', 'the provider request carries a timeout signal',
    Boolean(write.calls[0] && write.calls[0].hasSignal), `hasSignal=${Boolean(write.calls[0] && write.calls[0].hasSignal)}`);
  check('WRITE', 'the provider answer is what gets written into the composer',
    write.composer === CANNED_REPLY, `composer=${JSON.stringify(write.composer).slice(0, 60)}`);

  const writeError = await run({
    chats: [ownMentionChat],
    config: { selectedGroups: ['فريق الدعم'] },
    mode: 'error'
  });
  check('WRITE', 'a provider error writes nothing and reports the provider reason',
    writeError.composer === '' && writeError.logs.some(m => m.includes('rate limited by provider')),
    `composer=${JSON.stringify(writeError.composer)} logs=${writeError.logs.filter(m => m.includes('rate limited')).length}`);
  check('WRITE', 'the monitor survives the failed request instead of hanging',
    writeError.activeWhileRunning === true, `active=${writeError.activeWhileRunning}`);

  const afterError = await run({
    chats: [ownMentionChat],
    config: { selectedGroups: ['فريق الدعم'] }
  });
  check('WRITE', 'the next mention after a failed one is still processed',
    afterError.composer === CANNED_REPLY, `composer=${JSON.stringify(afterError.composer).slice(0, 40)}`);

  // ------------------------------------------------------------------ SEND
  check('SEND', 'draft mode leaves the reply in the composer and sends nothing',
    detect.composer === CANNED_REPLY && detect.state.sent.length === 0,
    `sent=${detect.state.sent.length}`);

  const auto = await run({
    chats: [ownMentionChat],
    config: { selectedGroups: ['فريق الدعم'], autoSend: true }
  });
  check('SEND', 'auto-send clicks send in the right group with the generated text',
    auto.state.sent.length === 1 && auto.state.sent[0].chat === 'فريق الدعم' && auto.state.sent[0].text === CANNED_REPLY,
    `sent=${JSON.stringify(auto.state.sent).slice(0, 120)}`);

  const sendFailure = await run({
    chats: [ownMentionChat],
    config: { selectedGroups: ['فريق الدعم'], autoSend: true },
    hideSend: true
  });
  check('SEND', 'a send that cannot happen is reported, not swallowed',
    sendFailure.state.sent.length === 0 && sendFailure.logs.some(m => m.includes('تعذرت كتابة الرد في فريق الدعم')),
    `sent=${sendFailure.state.sent.length} log=${sendFailure.logs.filter(m => m.includes('تعذرت')).length}`);

  // --------------------------------------------------------------- summary
  const failed = results.filter(item => !item.ok);
  console.log('');
  for (const step of ['DETECT', 'WRITE', 'SEND']) {
    const rows = results.filter(item => item.step === step);
    const bad = rows.filter(item => !item.ok).length;
    console.log(`${step}: ${rows.length - bad}/${rows.length} ${bad ? 'FAILED' : 'passed'}`);
  }
  console.log(`total: ${results.length - failed.length}/${results.length} checks passed`);
  app.exit(failed.length ? 1 : 0);
}

app.whenReady().then(() => {
  main().catch(error => {
    console.error('HARNESS ERROR:', error && error.stack ? error.stack : error);
    app.exit(2);
  });
});
