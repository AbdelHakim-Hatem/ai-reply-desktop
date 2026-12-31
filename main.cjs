const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');

const providers = {
  groq: { name: 'Groq', endpoint: 'https://api.groq.com/openai/v1/chat/completions', models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'], defaultModel: 'openai/gpt-oss-120b' },
  openai: { name: 'OpenAI', endpoint: 'https://api.openai.com/v1/chat/completions', models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1', 'o3-mini'], defaultModel: 'gpt-4o-mini' },
  anthropic: { name: 'Anthropic', endpoint: 'https://api.anthropic.com/v1/messages', models: ['claude-sonnet-4-5', 'claude-opus-4-5', 'claude-haiku-4-5', 'claude-sonnet-4-20250514'], defaultModel: 'claude-sonnet-4-5' }
};
let mainWindow;
let whatsappWindow;
let monitorTimer;
let monitorBusy = false;
let lastPreviews = new Map();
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

function createWindow() {
  mainWindow = new BrowserWindow({ width: 1120, height: 850, minWidth: 900, minHeight: 680, title: 'AI Reply Desktop', backgroundColor: '#f3f7f4', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  mainWindow.loadFile('index.html');
}
function ensureWhatsApp() {
  if (whatsappWindow && !whatsappWindow.isDestroyed()) { whatsappWindow.show(); whatsappWindow.focus(); return whatsappWindow; }
  whatsappWindow = new BrowserWindow({ width: 1250, height: 850, title: 'WhatsApp Web', webPreferences: { partition: 'persist:whatsapp-web', contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const chromeVersion = process.versions.chrome;
  whatsappWindow.webContents.setUserAgent(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`);
  whatsappWindow.loadURL('https://web.whatsapp.com/');
  whatsappWindow.on('closed', () => { whatsappWindow = null; if (monitorTimer) { clearInterval(monitorTimer); monitorTimer = null; emit('اتقفل واتساب؛ الرصد متوقف.'); } });
  return whatsappWindow;
}
async function waJS(script) {
  if (!whatsappWindow || whatsappWindow.isDestroyed()) throw new Error('افتح WhatsApp Web الأول.');
  return whatsappWindow.webContents.executeJavaScript(script, true);
}
function normalizeDigits(value) { return String(value || '').replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/\D/g, ''); }

async function generateReply(config, message, context, groupName = '') {
  const provider = providers[config.provider] || providers.groq;
  const key = config.apiKey || sessionApiKey;
  if (!key) throw new Error('اكتب مفتاح API واحفظ الإعدادات.');
  if (!config.knowledge?.trim() || !config.persona?.trim()) throw new Error('أكمل مصدر المعلومات والشخصية في الإعدادات.');
  const system = `اكتب ردًا طبيعيًا ومختصرًا والتزم بمصدر المعلومات. لا تخترع تفاصيل. أخرج نص الرد فقط.\n\nمصدر المعلومات:\n${config.knowledge}\n\nالشخصية وطريقة الرد:\n${config.persona}`;
  const user = `المجموعة: ${groupName || 'غير محددة'}\nالسياق:\n${context || 'لا يوجد'}\n\nالرسالة المطلوب الرد عليها:\n${message}`;
  let response, data, reply;
  const model = config.model || provider.defaultModel;
  if (config.provider === 'anthropic') {
    response = await fetch(provider.endpoint, { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 900, system, messages: [{ role: 'user', content: user }] }) });
    data = await response.json(); reply = data.content?.filter(item => item.type === 'text').map(item => item.text).join('\n').trim();
  } else {
    response = await fetch(provider.endpoint, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, temperature: 0.65, max_tokens: 900, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
    data = await response.json(); reply = data.choices?.[0]?.message?.content?.trim();
  }
  if (!response.ok) throw new Error(data?.error?.message || `API error ${response.status}`);
  if (!reply) throw new Error('المزود رجّع ردًا فارغًا.');
  return reply;
}

async function typeReply(text, sendAfter = false) {
  const encoded = JSON.stringify(text);
  const result = await waJS(`(async()=>{const text=${encoded};const c=document.querySelector('footer [contenteditable="true"][role="textbox"],footer [contenteditable="true"][data-tab]');if(!c)return {ok:false,error:'افتح المحادثة المطلوبة في واتساب أولًا.'};if(c.innerText.trim())return {ok:false,error:'خانة الكتابة فيها نص؛ امسحه أو أرسله قبل المتابعة.'};c.focus();const wait=ms=>new Promise(r=>setTimeout(r,ms));for(const ch of [...text]){document.execCommand('insertText',false,ch);c.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:ch}));await wait(25+Math.random()*65+(/[.!؟?،,؛;\\n]/.test(ch)?120+Math.random()*220:0));}if(!${sendAfter})return {ok:true,sent:false};const f=c.closest('footer');const icon=f?.querySelector('[data-icon="send"]');const b=icon?.closest('button')||f?.querySelector('button[aria-label*="Send" i],button[aria-label*="إرسال"]');if(!b)return {ok:false,error:'النص مكتوب كمسودة لكن زر الإرسال مش ظاهر.'};await wait(300);b.click();return {ok:true,sent:true};})()`);
  return result;
}
async function scanGroups() {
  return waJS(`(()=>{const rows=[...document.querySelectorAll('[role="listitem"],[data-testid="cell-frame-container"]')];const seen=new Set();return rows.filter(row=>row.getClientRects().length).map(row=>{const name=(row.querySelector('span[title],[title]')?.getAttribute('title')||row.getAttribute('aria-label')?.split(',')[0]||'').trim();const text=row.innerText||'';return {name,preview:text,groupHint:/group|مجموعة|أعضاء|members/i.test(text)};}).filter(x=>x.name&&!seen.has(x.name)&&seen.add(x.name));})()`);
}
async function processMention(name, config) {
  const safeName = JSON.stringify(name);
  await waJS(`(()=>{const rows=[...document.querySelectorAll('[role="listitem"],[data-testid="cell-frame-container"]')];const row=rows.find(r=>(r.querySelector('span[title],[title]')?.getAttribute('title')||r.getAttribute('aria-label')?.split(',')[0]||'').trim()===${safeName});if(row)row.click();})()`);
  await wait(850);
  const item = await waJS(`(()=>{const all=[...document.querySelectorAll('.message-in')];const node=all.at(-1);if(!node)return null;const text=node.querySelector('.selectable-text')?.innerText?.trim()||node.innerText?.trim()||'';const raw=node.getAttribute('data-pre-plain-text')||node.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text')||'';const sender=raw.match(/\\]\\s*([^:]+):/)?.[1]?.trim()||'';const context=[...document.querySelectorAll('.message-in,.message-out')].slice(-8).map(n=>(n.classList.contains('message-out')?'أنا':'عضو')+': '+(n.querySelector('.selectable-text')?.innerText?.trim()||n.innerText?.trim()||'')).join('\\n');return {text,sender,context};})()`);
  if (!item) return;
  if (!normalizeDigits(item.text).includes(normalizeDigits(config.phone))) return;
  const blocked = String(config.blocked || '').split(/\r?\n/).map(v => v.trim()).filter(Boolean);
  if (blocked.some(v => normalizeDigits(v) ? normalizeDigits(item.sender).includes(normalizeDigits(v)) : item.sender.toLowerCase().includes(v.toLowerCase())) || (blocked.length && !item.sender)) { emit(`تخطيت رسالة في ${name} حسب قائمة المنع.`); return; }
  emit(`وصل منشن في ${name}؛ بجهّز الرد…`);
  const reply = await generateReply(config, item.text, item.context, name);
  const result = await typeReply(reply, config.autoSend === true);
  emit(result.sent ? `اترسل الرد في ${name}.` : `اتكتب رد كمسودة في ${name}.`);
}
async function monitorTick() {
  if (monitorBusy) return;
  monitorBusy = true;
  try {
    const config = await readConfig();
    if (!config.selectedGroups?.length || !normalizeDigits(config.phone)) return;
    const chats = await scanGroups();
    for (const chat of chats) {
      if (!config.selectedGroups.includes(chat.name)) continue;
      const old = lastPreviews.get(chat.name);
      lastPreviews.set(chat.name, chat.preview);
      if (old !== undefined && old !== chat.preview && normalizeDigits(chat.preview).includes(normalizeDigits(config.phone))) {
        await processMention(chat.name, config);
        break;
      }
    }
  } catch (error) { emit(`تعذر الرصد: ${error.message}`); }
  finally { monitorBusy = false; }
}

ipcMain.handle('config:load', async () => { const config = await readConfig(); if (sessionApiKey) config.apiKey = sessionApiKey; return { ...config, providers }; });
ipcMain.handle('config:save', (_event, config) => saveConfig(config));
ipcMain.handle('whatsapp:open', () => { ensureWhatsApp(); return { ok: true }; });
ipcMain.handle('whatsapp:scan', async () => scanGroups());
ipcMain.handle('ai:draft', async (_event, payload) => {
  const config = await readConfig();
  const sender = String(payload.sender || '').trim();
  const blocked = String(config.blocked || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
  if (blocked.length && !sender) throw new Error('اكتب اسم أو رقم المرسل عشان أتحقق من قائمة المنع.');
  const senderDigits = normalizeDigits(sender);
  const isBlocked = blocked.some(item => {
    const itemDigits = normalizeDigits(item);
    return itemDigits ? senderDigits.includes(itemDigits) : sender.toLocaleLowerCase().includes(item.toLocaleLowerCase());
  });
  if (isBlocked) throw new Error('المرسل موجود في قائمة المنع؛ لم أجهز ردًا.');
  return { reply: await generateReply(config, payload.message, payload.context, payload.groupName) };
});
ipcMain.handle('whatsapp:write', (_event, payload) => typeReply(payload.reply, payload.send === true));
ipcMain.handle('monitor:set', async (_event, enabled) => {
  if (!enabled) { if (monitorTimer) clearInterval(monitorTimer); monitorTimer = null; return { active: false }; }
  const config = await readConfig();
  if (!whatsappWindow || whatsappWindow.isDestroyed()) throw new Error('افتح WhatsApp Web وسجّل الدخول الأول.');
  if (!config.selectedGroups?.length) throw new Error('اعمل جرد للمجموعات وحدد المجموعات المسموح بها.');
  if (!normalizeDigits(config.phone)) throw new Error('أدخل رقمك من إعدادات البرنامج.');
  lastPreviews = new Map((await scanGroups()).map(chat => [chat.name, chat.preview]));
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = setInterval(() => { void monitorTick(); }, 1800);
  return { active: true };
});

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
