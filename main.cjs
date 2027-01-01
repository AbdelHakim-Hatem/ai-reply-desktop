const { app, BrowserWindow, ipcMain, safeStorage, shell } = require('electron');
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
let mentionRetries = new Map();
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
function ensureWhatsApp() {
  if (whatsappWindow && !whatsappWindow.isDestroyed()) { whatsappWindow.show(); whatsappWindow.focus(); return whatsappWindow; }
  whatsappWindow = new BrowserWindow({ width: 1250, height: 850, title: 'WhatsApp Web', webPreferences: { partition: 'persist:whatsapp-web', contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const chromeVersion = process.versions.chrome;
  whatsappWindow.webContents.setUserAgent(`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`);
  whatsappWindow.webContents.on('did-start-loading', () => emit('WhatsApp Web بدأ التحميل.'));
  whatsappWindow.webContents.on('did-finish-load', () => emit(`WhatsApp Web اكتمل تحميله (${process.versions.chrome}).`));
  whatsappWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) emit(`فشل تحميل واتساب: ${errorDescription} (${errorCode}) — ${String(validatedURL).split('/').slice(0, 3).join('/')}`);
  });
  whatsappWindow.webContents.on('console-message', (_event, level, message) => {
    if (level >= 3 && /qr|socket|websocket|network|login|error|fail/i.test(message)) {
      const safeMessage = String(message).replace(/https?:\/\/\S+/gi, '[URL]').replace(/([?&](?:token|code|key)=)[^&\s]+/gi, '$1[redacted]').slice(0, 240);
      emit(`WhatsApp Web console: ${safeMessage}`);
    }
  });
  whatsappWindow.webContents.on('render-process-gone', (_event, details) => emit(`عملية عرض واتساب توقفت: ${details.reason} (${details.exitCode}).`));
  whatsappWindow.loadURL(process.env.AI_REPLY_WA_URL || 'https://web.whatsapp.com/');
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
  const model = config.model || provider.defaultModel;
  const signal = AbortSignal.timeout(AI_TIMEOUT_MS);
  if (config.provider === 'anthropic') {
    const data = await callProvider(provider, { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 900, system, messages: [{ role: 'user', content: user }] }) }, signal);
    const reply = data.content?.filter(item => item.type === 'text').map(item => item.text).join('\n').trim();
    if (!reply) throw new Error('المزود رجّع ردًا فارغًا.');
    return reply;
  }
  const data = await callProvider(provider, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, temperature: 0.65, max_tokens: 900, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) }, signal);
  const reply = data.choices?.[0]?.message?.content?.trim();
  if (!reply) throw new Error('المزود رجّع ردًا فارغًا.');
  return reply;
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

async function detectIdentity() {
  return waJS(`(()=>{
    const candidates=[];
    try { const s=window.Store; if(s) for(const v of [s.Me,s.Conn?.me,s.User?.getMaybeMeUser?.(),s.User?.getMeUser?.()]) if(v)candidates.push(v); } catch {}
    const out={name:'',username:'',phone:'',wid:''};
    for(const value of candidates){
      let x=value; try { if(typeof x.serialize==='function')x=x.serialize(); else if(typeof x.toJSON==='function')x=x.toJSON(); } catch {}
      let id=x?.id; try { if(typeof id?.toJSON==='function')id=id.toJSON(); } catch {}
      const wid=String(x?._serialized||id?._serialized||(id?.user&&id?.server?id.user+'@'+id.server:'')||x?.wid?._serialized||'');
      const digits=wid.match(/(?:^|[^0-9])(\\d{8,16})@s\\.whatsapp\\.net/i)?.[1]||String(x?.phone||x?.number||'').replace(/\\D/g,'');
      if(wid)out.wid=wid; if(digits)out.phone='+'+digits;
      out.name=String(x?.pushname||x?.name||x?.formattedName||x?.shortName||'').trim();
      out.username=String(x?.username||x?.handle||'').replace(/^@/,'').trim();
      if(out.phone||out.name||out.username)break;
    }
    return out;
  })()`);
}

async function typeReply(text, sendAfter = false) {
  const encoded = JSON.stringify(text);
  const result = await waJS(`(async()=>{const text=${encoded};const c=document.querySelector('footer [contenteditable="true"][role="textbox"],footer [contenteditable="true"][data-tab]');if(!c)return {ok:false,error:'افتح المحادثة المطلوبة في واتساب أولًا.'};if(c.innerText.trim())return {ok:false,error:'خانة الكتابة فيها نص؛ امسحه أو أرسله قبل المتابعة.'};c.focus();const wait=ms=>new Promise(r=>setTimeout(r,ms));for(const ch of [...text]){document.execCommand('insertText',false,ch);c.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:ch}));await wait(25+Math.random()*65+(/[.!؟?،,؛;\\n]/.test(ch)?120+Math.random()*220:0));}if(!${sendAfter})return {ok:true,sent:false};const f=c.closest('footer');const icon=f?.querySelector('[data-icon="send"]');const b=icon?.closest('button')||f?.querySelector('button[aria-label*="Send" i],button[aria-label*="إرسال"]');if(!b)return {ok:false,error:'النص مكتوب كمسودة لكن زر الإرسال مش ظاهر.'};await wait(300);b.click();return {ok:true,sent:true};})()`);
  return result;
}
async function scanGroups() {
  return waJS(`(()=>{
    const selectors=['div[data-testid="chat-list"] div[data-testid="cell-frame-container"]','[data-testid="chat-list"] [data-testid*="list-item"]','div[aria-label="Chat list"] [role="row"]','div[id="side"] [data-testid*="list-item"]','[data-testid="cell-frame-container"]','[data-testid*="list-item"]','[role="listitem"]','[role="row"]'];
    const rows=[...new Set(selectors.flatMap(selector=>[...document.querySelectorAll(selector)]))];
    const seen=new Set();
    return rows.filter(row=>row.getClientRects().length).map(row=>{
      const titleNode=row.querySelector('span[title],[title]');
      const label=(titleNode?.getAttribute('title')||row.getAttribute('aria-label')||row.querySelector('[dir="auto"]')?.textContent||'').trim();
      const name=label.split(',')[0].trim();
      const text=(row.innerText||row.textContent||'').trim();
      const mentionHint=!!row.querySelector('[data-icon*="mention" i],[data-testid*="mention" i],[aria-label*="mention" i],[title*="mention" i]')||/@/.test(text);
      return {name,preview:text,mentionHint,groupHint:/group|مجموعة|أعضاء|members/i.test(text)};
    }).filter(x=>x.name&&!seen.has(x.name)&&seen.add(x.name));
  })()`);
}
function isOwnMention(item, config) {
  const phone = normalizeDigits(config.phone);
  const ownName = String(config.selfName || '').replace(/^@/, '').trim().toLocaleLowerCase();
  const ownUsername = String(config.selfUsername || '').replace(/^@/, '').trim().toLocaleLowerCase();
  const ownWid = String(config.selfWid || '').toLocaleLowerCase();
  return !!((phone && item.mentions.some(m => normalizeDigits(m.raw).includes(phone))) ||
    (ownWid && item.mentions.some(m => m.raw.toLocaleLowerCase().includes(ownWid))) ||
    (ownName && item.mentions.some(m => m.text.replace(/^@/, '').trim().toLocaleLowerCase() === ownName)) ||
    (ownUsername && item.mentions.some(m => m.text.replace(/^@/, '').trim().toLocaleLowerCase() === ownUsername)));
}
async function waitForConversation(timeoutMs = 8000) {
  const startedAt = Date.now();
  let last = { inNodes: 0, rows: 0, paneFound: false };
  while (Date.now() - startedAt < timeoutMs) {
    last = await waJS(`(()=>{const panes=[...document.querySelectorAll('#main, [role="application"]')];const pane=panes.find(node=>node.querySelector('.message-in, [data-id]'))||null;return {inNodes:document.querySelectorAll('.message-in').length,rows:pane?pane.querySelectorAll('[data-id]').length:0,paneFound:!!pane,title:document.title};})()`);
    if (last.inNodes > 0 || last.rows > 0) return { ...last, waitedMs: Date.now() - startedAt };
    await wait(300);
  }
  return { ...last, waitedMs: Date.now() - startedAt, timedOut: true };
}

async function processMention(name, config) {
  emit(`إشارة منشن في ${name}؛ بفتح المجموعة للتحقق من المستهدف.`);
  await logEvent('mention.start', { name });
  const safeName = JSON.stringify(name);
  const openResult = await waJS(`(()=>{const selectors=['div[data-testid="chat-list"] div[data-testid="cell-frame-container"]','[data-testid="chat-list"] [data-testid*="list-item"]','div[aria-label="Chat list"] [role="row"]','div[id="side"] [data-testid*="list-item"]','[data-testid="cell-frame-container"]','[data-testid*="list-item"]','[role="listitem"]','[role="row"]'];const rows=[...new Set(selectors.flatMap(s=>[...document.querySelectorAll(s)]))];const labelOf=row=>{const t=row.querySelector('span[title],[title]');return (t?.getAttribute('title')||row.getAttribute('aria-label')||row.querySelector('[dir="auto"]')?.textContent||'').split(',')[0].trim();};const row=rows.find(r=>labelOf(r)===${safeName});if(!row)return {found:false,rows:rows.length,labels:rows.slice(0,12).map(labelOf).filter(Boolean)};const target=row.querySelector('[role="button"],[tabindex="0"],div[title]')||row;const rect=row.getBoundingClientRect();const init={bubbles:true,cancelable:true,view:window,clientX:Math.round(rect.x+rect.width/2),clientY:Math.round(rect.y+rect.height/2)};for(const type of ['pointerdown','mousedown','pointerup','mouseup','click']){try{target.dispatchEvent(new MouseEvent(type,init));}catch{}}return {found:true,rows:rows.length,target:target.tagName+'.'+String(target.className||'').slice(0,48),rect:{x:Math.round(rect.x),y:Math.round(rect.y),w:Math.round(rect.width),h:Math.round(rect.height)},visible:rect.width>0&&rect.height>0};})()`);
  await logEvent('mention.open', { name, ...openResult });
  if (!openResult.found) {
    emit(`لم أجد صف المجموعة ${name} في القائمة وقت محاولة فتحها.`);
    return false;
  }
  const conversation = await waitForConversation();
  await logEvent('mention.conversation', { name, ...conversation });
  const read = await waJS(`(()=>{try{const diag={title:document.title,href:location.href,inNodes:document.querySelectorAll('.message-in').length,outNodes:document.querySelectorAll('.message-out').length};const panes=[...document.querySelectorAll('#main, [role="application"]')];const pane=panes.find(node=>node.querySelector('.message-in, [data-id]'))||panes[0]||document.body;diag.paneId=pane.id||pane.getAttribute('data-testid')||pane.tagName;diag.paneRows=pane.querySelectorAll('[data-id]').length;const all=[...document.querySelectorAll('.message-in')];let node=all.at(-1)||null;diag.usedFallback=false;if(!node){const rows=[...pane.querySelectorAll('[data-id]')].filter(n=>n.querySelector('.selectable-text'));node=rows.at(-1)||null;diag.usedFallback=!!node;}if(!node){diag.paneText=(pane.innerText||'').slice(0,180);diag.paneHtml=(pane.outerHTML||'').slice(0,900);return {diag};}const text=node.querySelector('.selectable-text')?.innerText?.trim()||node.innerText?.trim()||'';const raw=node.getAttribute('data-pre-plain-text')||node.querySelector('[data-pre-plain-text]')?.getAttribute('data-pre-plain-text')||'';const sender=raw.match(/\\]\\s*([^:]+):/)?.[1]?.trim()||'';const els=[...node.querySelectorAll('[data-mention-id],[data-testid*="mention" i],[aria-label*="mention" i],a[href*="@s.whatsapp.net"],span[title],button,[role="button"]')];const mentions=els.map(el=>{const attrs=[...el.attributes];const values=attrs.map(a=>a.value).join(' ');const label=(el.innerText||el.textContent||el.getAttribute('title')||'').trim();const marked=el.hasAttribute('data-mention-id')||attrs.some(a=>/mention|jid/i.test(a.name))||/\\d{8,16}@s\\.whatsapp\\.net/i.test(values)||label.startsWith('@');return {text:label,raw:values,marked};}).filter(m=>m.marked);const inline=[...text.matchAll(/@([+\\d][\\d\\s().-]{7,20})/g)].map(m=>({text:'@'+m[1].trim(),raw:m[1],marked:true}));const context=[...document.querySelectorAll('.message-in,.message-out')].slice(-8).map(n=>(n.classList.contains('message-out')?'أنا':'عضو')+': '+(n.querySelector('.selectable-text')?.innerText?.trim()||n.innerText?.trim()||'')).join('\\n');return {diag,item:{text,sender,context,mentions:[...mentions,...inline]}};}catch(error){return {error:String((error&&error.stack)||error)};}})()`);
  await logEvent('mention.read', { name, diag: read.diag, hasItem: !!read.item, textLength: read.item?.text?.length || 0 });
  const item = read.item;
  if (!item) { emit(`المجموعة ${name} اتفتحت لكن تعذر قراءة الرسالة الواردة الأخيرة.`); return false; }
  if (!isOwnMention(item, config)) {
    const identityKinds = [normalizeDigits(config.phone) && 'رقم', config.selfName && 'اسم', config.selfUsername && 'username', config.selfWid && 'معرّف'].filter(Boolean).join('، ') || 'غير مضبوطة';
    emit(`اتخطت رسالة في ${name}: الهدف لم يطابق هويتك المحفوظة (${identityKinds}). راجع الاسم/الرقم في الإعدادات.`);
    await logEvent('mention.skip', { name, reason: 'identity', identityKinds, mentions: item.mentions.map(m => m.text).slice(0, 6) });
    return false;
  }
  const blocked = String(config.blocked || '').split(/\r?\n/).map(v => v.trim()).filter(Boolean);
  if (blocked.some(v => normalizeDigits(v) ? normalizeDigits(item.sender).includes(normalizeDigits(v)) : item.sender.toLowerCase().includes(v.toLowerCase())) || (blocked.length && !item.sender)) {
    emit(`تخطيت رسالة في ${name} حسب قائمة المنع.`);
    await logEvent('mention.skip', { name, reason: 'blocked', sender: item.sender });
    return false;
  }
  emit(`وصل منشن في ${name}؛ بجهّز الرد…`);
  emit(`مطابقة الهوية نجحت في ${name}؛ جارٍ طلب صياغة الرد من ${config.provider || 'المزود المحدد'}.`);
  await logEvent('reply.request', { name, provider: config.provider, model: config.model, messageLength: item.text.length });
  let reply;
  try {
    reply = await generateReply(config, item.text, item.context, name);
  } catch (error) {
    await logError('reply.failed', error);
    throw error;
  }
  await logEvent('reply.received', { name, length: reply.length });
  const result = await typeReply(reply, config.autoSend === true);
  await logEvent('reply.typed', { name, ...result });
  if (!result.ok) { emit(`تعذرت كتابة الرد في ${name}: ${result.error || 'سبب غير معروف'}`); return true; }
  emit(result.sent ? `اترسل الرد في ${name}.` : `اتكتب رد كمسودة في ${name}.`);
  return true;
}

async function monitorTick() {
  if (monitorBusy) return;
  monitorBusy = true;
  try {
    const config = await readConfig();
    if (!config.selectedGroups?.length) return;
    const hasIdentity = Boolean(normalizeDigits(config.phone) || String(config.selfName || '').trim() || String(config.selfUsername || '').trim() || String(config.selfWid || '').trim());
    if (!hasIdentity) { logEvery30s('الرصد واقف: مفيش هوية محفوظة للحساب. اضغط «ابدأ الرصد» تاني أو «التقاط هويتي من واتساب».'); return; }
    const chats = await scanGroups();
    const selectedVisible = chats.filter(chat => config.selectedGroups.includes(chat.name));
    const ownPhone = normalizeDigits(config.phone);
    const possibleMentions = selectedVisible.filter(chat => chat.mentionHint || (ownPhone && normalizeDigits(chat.preview).includes(ownPhone)));
    logEvery30s(`فحص دوري: ${selectedVisible.length}/${config.selectedGroups.length} مجموعة ظاهرة، ${possibleMentions.length} معاينة فيها إشارة منشن.`);
    const now = Date.now();
    const due = possibleMentions.filter(chat => {
      if ((mentionRetries.get(chat.name) || 0) > now) return false;
      return lastPreviews.get(chat.name) !== chat.preview || mentionRetries.has(chat.name);
    });
    for (const chat of selectedVisible) lastPreviews.set(chat.name, chat.preview);
    for (const chat of due) {
      let handled = false;
      try { handled = await processMention(chat.name, config); mentionRetries.delete(chat.name); }
      catch (error) { mentionRetries.set(chat.name, Date.now() + 60000); throw error; }
      if (handled) break;
    }
  } catch (error) { emit(`تعذر الرصد: ${error.message}`); await logError('monitor.tick', error); }
  finally { monitorBusy = false; }
}

ipcMain.handle('config:load', async () => { const config = await readConfig(); if (sessionApiKey) config.apiKey = sessionApiKey; return { ...config, providers }; });
ipcMain.handle('config:save', (_event, config) => saveConfig(config));
ipcMain.handle('whatsapp:open', () => { ensureWhatsApp(); return { ok: true }; });
ipcMain.handle('whatsapp:reload', () => {
  if (!whatsappWindow || whatsappWindow.isDestroyed()) throw new Error('افتح واتساب الأول.');
  whatsappWindow.webContents.reload();
  whatsappWindow.show(); whatsappWindow.focus();
  return { ok: true };
});
ipcMain.handle('whatsapp:scan', async () => scanGroups());
ipcMain.handle('whatsapp:identity', () => detectIdentity());
ipcMain.handle('ai:test', (_event, config) => testApi(config));
ipcMain.handle('monitor:status', () => ({ active: !!monitorTimer }));
ipcMain.handle('logs:path', () => ({ dir: logDirPath(), file: logFilePath() }));
ipcMain.handle('logs:open', async () => { await fs.mkdir(logDirPath(), { recursive: true }); const error = await shell.openPath(logDirPath()); return { ok: !error, error }; });
ipcMain.handle('monitor:set', async (_event, enabled) => {
  if (!enabled) { if (monitorTimer) clearInterval(monitorTimer); monitorTimer = null; return { active: false }; }
  let config = await readConfig();
  if (!whatsappWindow || whatsappWindow.isDestroyed()) throw new Error('افتح WhatsApp Web وسجّل الدخول الأول.');
  if (!config.selectedGroups?.length) throw new Error('اعمل جرد للمجموعات وحدد المجموعات المسموح بها.');
  if (!normalizeDigits(config.phone) && !String(config.selfName || '').trim() && !String(config.selfUsername || '').trim() && !String(config.selfWid || '').trim()) {
    const identity = await detectIdentity();
    config = { ...config, phone: identity.phone || '', selfName: identity.name || '', selfUsername: identity.username || '', selfWid: identity.wid || '' };
    if (!config.phone && !config.selfName && !config.selfUsername && !config.selfWid) throw new Error('واتساب لم يكشف هوية الحساب تلقائيًا. استخدم زر «التقاط هويتي من واتساب» أو أدخل رقمك واسمك.');
    await saveConfig(config);
  }
  lastPreviews = new Map();
  mentionRetries = new Map();
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = setInterval(() => { void monitorTick(); }, 1800);
  lastScanLogAt = 0;
  emit(`بدأ الرصد على ${config.selectedGroups.length} مجموعة. هيتحقق من هوية كل منشن قبل الرد.`);
  await logEvent('monitor.start', { groups: config.selectedGroups, provider: config.provider, model: config.model, autoSend: config.autoSend === true, phone: normalizeDigits(config.phone) ? 'set' : 'empty' });
  void monitorTick();
  return { active: true };
});

app.whenReady().then(() => {
  void logEvent('app.start', { version: app.getVersion(), userData: app.getPath('userData'), logs: logDirPath(), chrome: process.versions.chrome });
  createWindow();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
