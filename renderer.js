const $ = id => document.getElementById(id);
let config = {};
let knownChats = [];
let monitorActive = false;
const activityKey = 'activityLog';
let activityEntries = [];

function setStatus(id, text) { $(id).textContent = text || ''; }
function setState(mode, hint) {
  const pill = $('statePill');
  pill.textContent = mode === 'live' ? 'الرصد شغال' : mode === 'warn' ? 'محتاج ضبط' : 'الرصد متوقف';
  pill.className = `pill pill-${mode === 'live' ? 'live' : mode === 'warn' ? 'warn' : 'idle'}`;
  if (hint) $('stateHint').textContent = hint;
}
function renderActivity() {
  const list = $('activityLog');
  list.replaceChildren();
  if (!activityEntries.length) { const empty = document.createElement('li'); empty.className = 'empty-log'; empty.textContent = 'لسه مفيش نشاط. افتح واتساب وابدأ الرصد.'; list.append(empty); return; }
  for (const entry of activityEntries.slice(-300).reverse()) {
    const item = document.createElement('li');
    const time = document.createElement('time');
    const at = new Date(entry.at);
    const pad = value => String(value).padStart(2, '0');
    time.textContent = `${pad(at.getDate())}/${pad(at.getMonth() + 1)} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
    time.dateTime = at.toISOString();
    const text = document.createElement('span'); text.textContent = entry.message;
    item.append(time, text); list.append(item);
  }
}
function logActivity(message) {
  activityEntries.push({ at: new Date().toISOString(), message: String(message) });
  if (activityEntries.length > 5000) activityEntries = activityEntries.slice(-5000);
  try { localStorage.setItem(activityKey, JSON.stringify(activityEntries)); } catch {}
  renderActivity();
}
function setTab(name) {
  document.querySelectorAll('.tab').forEach(button => {
    const active = button.dataset.tab === name;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach(panel => { panel.hidden = panel.id !== `tab-${name}`; });
  try { localStorage.setItem('activeTab', name); } catch {}
}
document.querySelectorAll('.tab').forEach(button => button.addEventListener('click', () => setTab(button.dataset.tab)));
try { setTab(localStorage.getItem('activeTab') || 'monitoring'); } catch { setTab('monitoring'); }

function updateSendModeLabel() {
  const automatic = $('autoSend').checked;
  $('sendModeTitle').textContent = automatic ? 'الإرسال التلقائي' : 'وضع المسودة';
  $('sendModeText').textContent = automatic ? 'بعد المنشن، يكتب الرد ثم يضغط إرسال.' : 'بعد المنشن، يكتب الرد ويتركه في واتساب للمراجعة.';
}
function renderModels(providerId, preferred) {
  const provider = config.providers[providerId];
  const select = $('model'); select.replaceChildren();
  for (const model of provider.models) { const option = document.createElement('option'); option.value = model; option.textContent = model; select.append(option); }
  select.value = provider.models.includes(preferred) ? preferred : provider.defaultModel;
}
function renderGroups() {
  const root = $('groups'); root.replaceChildren();
  if (!knownChats.length) { root.innerHTML = '<p class="muted">مفيش محادثات في الجرد الحالي.</p>'; return; }
  for (const chat of knownChats) {
    const label = document.createElement('label'); label.className = 'group-option';
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = chat.name; checkbox.dataset.id = chat.id || ''; checkbox.checked = (config.selectedGroups || []).includes(chat.name);
    const name = document.createElement('span'); name.textContent = chat.name + (chat.groupHint ? ' · مجموعة محتملة' : '');
    label.append(checkbox, name); root.append(label);
  }
}
function collectConfig() {
  return {
    ...config,
    provider: $('provider').value,
    model: $('model').value,
    apiKey: $('apiKey').value.trim(),
    phone: $('phone').value.trim(),
    selfName: $('selfName').value.trim(),
    knowledge: $('knowledge').value.trim(),
    persona: $('persona').value.trim(),
    blocked: $('blocked').value,
    autoSend: $('autoSend').checked,
    humanMode: $('humanMode').checked,
    visibleTyping: $('visibleTyping').checked,
    savings: {
      directFact: $('saveDirectFact').checked,
      trivialSkip: $('saveTrivial').checked,
      cacheHit: $('saveCache').checked,
      ruleIntent: $('saveRuleIntent').checked,
      shortContext: $('saveShortContext').checked
    },
    behavior: {
      replyDelayMinMs: Math.round((Number($('delayMin').value) || 0) * 1000),
      replyDelayMaxMs: Math.round((Number($('delayMax').value) || 0) * 1000),
      skipRate: Math.min(0.5, Math.max(0, (Number($('skipRate').value) || 0) / 100)),
      maxPerHour: Number($('maxPerHour').value) || 12,
      maxPerDay: Number($('maxPerDay').value) || 60,
      restMinutes: Number($('restMinutes').value) || 60,
      splitAfterChars: Number($('splitAfterChars').value) || 220,
      staleAfterMinutes: Number($('staleAfterMinutes').value) || 10,
      keyMinMs: Number($('keyMinMs').value) || 40,
      keyMaxMs: Number($('keyMaxMs').value) || 140,
      pauseEveryMin: Number($('pauseEveryMin').value) || 8,
      pauseEveryMax: Number($('pauseEveryMax').value) || 15,
      pauseMinMs: Number($('pauseMinMs').value) || 200,
      pauseMaxMs: Number($('pauseMaxMs').value) || 600,
      typingMinMs: (Number($('typingMinS').value) || 3) * 1000,
      typingMaxMs: (Number($('typingMaxS').value) || 45) * 1000,
      postTypeMinMs: (Number($('postTypeMinS').value) || 1) * 1000,
      postTypeMaxMs: (Number($('postTypeMaxS').value) || 2) * 1000,
      maxPerMinute: Number($('maxPerMinute').value) || 3
    },
    contextMessages: Number($('contextMessages').value) || 4,
    cacheMinutes: Number($('cacheMinutes').value) || 0
  };
}
async function persistConfig() {
  config = collectConfig();
  return window.desktop.save(config);
}
async function load() {
  try {
    const savedLog = JSON.parse(localStorage.getItem(activityKey) || '[]');
    if (Array.isArray(savedLog)) activityEntries = savedLog.filter(entry => !String(entry?.message || '').toLocaleLowerCase().includes('was preloaded using link preload')).slice(-5000);
  } catch { activityEntries = []; }
  renderActivity();
  config = await window.desktop.load();
  for (const id of ['phone', 'selfName', 'knowledge', 'persona', 'blocked']) $(id).value = config[id] || '';
  $('apiKey').value = config.apiKey || '';
  $('autoSend').checked = config.autoSend === true;
  updateSendModeLabel();
  $('provider').replaceChildren();
  for (const [id, provider] of Object.entries(config.providers)) { const option = document.createElement('option'); option.value = id; option.textContent = provider.name; $('provider').append(option); }
  $('provider').value = config.provider || 'groq'; renderModels($('provider').value, config.model);
  knownChats = (config.selectedGroups || []).map(name => ({ name, groupHint: true })); renderGroups();
  try { const paths = await window.desktop.logPath(); $('logPath').textContent = paths.file; $('logPath').title = paths.dir; } catch {}
  void loadInstructions();
  renderBehavior(config);
  monitorActive = (await window.desktop.monitorStatus()).active;
  $('toggleMonitor').textContent = monitorActive ? 'إيقاف الرصد' : 'ابدأ الرصد';
  setStatus('monitorStatus', monitorActive ? 'الرصد شغال على واتساب.' : 'الرصد متوقف.');
  const groups = (config.selectedGroups || []).length;
  setState(monitorActive ? 'live' : groups ? 'idle' : 'warn', monitorActive ? `يتابع ${groups} مجموعة` : groups ? `جاهز على ${groups} مجموعة` : 'اختار مجموعة الأول');
}

function renderBehavior(current) {
  const behavior = current.behavior || {};
  const savings = current.savings || {};
  $('saveDirectFact').checked = savings.directFact !== false;
  $('saveTrivial').checked = savings.trivialSkip !== false;
  $('saveCache').checked = savings.cacheHit !== false;
  $('saveRuleIntent').checked = savings.ruleIntent !== false;
  $('saveShortContext').checked = savings.shortContext !== false;
  $('keyMinMs').value = behavior.keyMinMs ?? 40;
  $('keyMaxMs').value = behavior.keyMaxMs ?? 140;
  $('pauseEveryMin').value = behavior.pauseEveryMin ?? 8;
  $('pauseEveryMax').value = behavior.pauseEveryMax ?? 15;
  $('pauseMinMs').value = behavior.pauseMinMs ?? 200;
  $('pauseMaxMs').value = behavior.pauseMaxMs ?? 600;
  $('typingMinS').value = Math.round((behavior.typingMinMs ?? 3000) / 1000);
  $('typingMaxS').value = Math.round((behavior.typingMaxMs ?? 45000) / 1000);
  $('postTypeMinS').value = Math.round((behavior.postTypeMinMs ?? 1000) / 1000);
  $('postTypeMaxS').value = Math.round((behavior.postTypeMaxMs ?? 2000) / 1000);
  $('maxPerMinute').value = behavior.maxPerMinute ?? 3;
  $('contextMessages').value = current.contextMessages ?? 4;
  $('cacheMinutes').value = current.cacheMinutes ?? 60;
  $('humanMode').checked = current.humanMode !== false;
  $('visibleTyping').checked = current.visibleTyping !== false;
  $('delayMin').value = Math.round((behavior.replyDelayMinMs ?? 5000) / 1000);
  $('delayMax').value = Math.round((behavior.replyDelayMaxMs ?? 25000) / 1000);
  $('skipRate').value = Math.round((behavior.skipRate ?? 0.12) * 100);
  $('maxPerHour').value = behavior.maxPerHour ?? 12;
  $('maxPerDay').value = behavior.maxPerDay ?? 60;
  $('restMinutes').value = behavior.restMinutes ?? 60;
  $('splitAfterChars').value = behavior.splitAfterChars ?? 220;
  $('staleAfterMinutes').value = behavior.staleAfterMinutes ?? 10;
}

$('behaviorReset').addEventListener('click', async () => {
  const fresh = { humanMode: true, visibleTyping: true, savings: { directFact: true, trivialSkip: true, cacheHit: true, ruleIntent: true, shortContext: true }, behavior: {}, contextMessages: 4, cacheMinutes: 60 };
  config = { ...config, ...fresh };
  renderBehavior(config);
  try { await window.desktop.save(config); setStatus('saveStatus', 'رجعت الأرقام الافتراضية واتحفظت.'); } catch (error) { setStatus('saveStatus', `تعذر الحفظ: ${error.message}`); }
});

setInterval(async () => {
  try {
    const status = await window.desktop.queueStatus();
    $('queueWaiting').textContent = status.length;
    $('queueProcessed').textContent = status.processed;
    $('queueSkipped').textContent = status.skipped;
    $('queueCoalesced').textContent = status.coalesced;
    setStatus('queueState', status.current ? `بيعالج دلوقتي: ${status.current.chat}` : (status.length ? `${status.length} رسالة مستنية.` : 'الطابور فاضي.'));
  } catch {}
}, 2000);

$('provider').addEventListener('change', () => renderModels($('provider').value, config.providers[$('provider').value].defaultModel));
$('openWhatsApp').addEventListener('click', async () => {
  try { await window.desktop.openWhatsApp(); setStatus('monitorStatus', 'واتساب اتفتح. سجّل الدخول لو طلب منك.'); logActivity('اتفتحت نافذة واتساب.'); }
  catch (error) { setStatus('monitorStatus', error.message); }
});
function renderWaStatus(status) {
  if (!status) return;
  const phases = {
    idle: 'واتساب مقفول. اضغط «فتح واتساب».',
    starting: 'بفتح نافذة واتساب…',
    loading: `بيفتح واتساب ويب… ${status.loading ?? 0}%`,
    waiting_qr: 'مستني مسح كود QR من تليفونك.',
    authenticated: 'تم تسجيل الدخول، بجهّز الجلسة…',
    ready: 'واتساب جاهز والرصد يقدر يبدأ.',
    disconnected: 'واتساب اتفصل.',
    recovering: 'بحاول تاني بعد ما الكود مظهرش…',
    failed: 'واتساب مش قادر يوصل.'
  };
  const line = phases[status.phase] || status.detail || 'واتساب مقفول.';
  setStatus('waState', status.detail || line);
  const error = $('waError');
  if (status.error) { error.hidden = false; error.textContent = status.error; } else { error.hidden = true; error.textContent = ''; }
  const box = $('qrBox');
  const empty = $('waEmpty');
  if (status.qrImage) {
    $('qrImage').src = status.qrImage;
    box.hidden = false;
    empty.hidden = true;
  } else {
    box.hidden = true;
    $('qrImage').removeAttribute('src');
    empty.hidden = false;
    const message = status.phase === 'waiting_qr'
      ? 'الكود ظهر في نافذة واتساب. امسحه من تليفونك: الإعدادات ← الأجهزة المرتبطة.'
      : status.phase === 'starting' || status.phase === 'loading'
        ? 'بيفتح واتساب ويب…'
        : 'لسه مش متصل. دوس «فتح واتساب» وامسح الكود من تليفونك.';
    empty.querySelector('p').textContent = message;
  }
}

$('restartQr').addEventListener('click', async () => {
  try { await window.desktop.restartWhatsApp(); setStatus('waState', 'بمسح الجلسة والكاش وبعيد فتح واتساب…'); logActivity('طلب إعادة تحميل كود QR.'); }
  catch (error) { setStatus('waError', error.message); $('waError').hidden = false; logActivity(`فشلت إعادة تحميل QR: ${error.message}`); }
});
$('resetSession').addEventListener('click', async () => {
  try { await window.desktop.resetWhatsAppSession(); setStatus('waState', 'اتمسحت بيانات الجلسة. اضغط «إعادة تحميل QR» وبعدها امسح الكود.'); logActivity('اتمسحت جلسة واتساب.'); }
  catch (error) { setStatus('waError', error.message); $('waError').hidden = false; }
});

$('reloadWhatsApp').addEventListener('click', async () => {
  try { await window.desktop.reloadWhatsApp(); setStatus('monitorStatus', 'أعدت تحميل WhatsApp Web. انتظر ظهور QR أو شاشة المحادثات.'); logActivity('طلب إعادة تحميل WhatsApp Web.'); }
  catch (error) { setStatus('monitorStatus', error.message); logActivity(`فشلت إعادة تحميل واتساب: ${error.message}`); }
});
$('scanGroups').addEventListener('click', async () => {
  try { knownChats = await window.desktop.scanGroups(); renderGroups(); setStatus('groupsStatus', `ظهر ${knownChats.length} محادثة. علّم المجموعات المطلوبة واحفظ الاختيار.`); logActivity(`جرد المحادثات: ظهر ${knownChats.length} محادثة.`); }
  catch (error) { setStatus('groupsStatus', error.message); }
});
$('saveGroups').addEventListener('click', async () => {
  const checked = [...$('groups').querySelectorAll('input:checked')];
  config.selectedGroups = checked.map(el => el.value);
  config.selectedGroupIds = checked.map(el => el.dataset.id).filter(Boolean);
  try { await window.desktop.save(config); setStatus('groupsStatus', `اتحفظت ${config.selectedGroups.length} مجموعة.`); logActivity(`اتحفظ اختيار ${config.selectedGroups.length} مجموعة.`); }
  catch (error) { setStatus('groupsStatus', error.message); }
});
$('save').addEventListener('click', async () => {
  try {
    const result = await persistConfig();
    setStatus('saveStatus', result.encrypted ? 'اتحفظت الإعدادات ومفتاح API مشفر محليًا.' : 'اتحفظت الإعدادات. المفتاح سيتطلب إدخاله عند تشغيل البرنامج مرة أخرى.');
    logActivity('تم حفظ الإعدادات.');
  } catch (error) { setStatus('saveStatus', `تعذر الحفظ: ${error.message}`); }
});
$('detectIdentity').addEventListener('click', async () => {
  try {
    const identity = await window.desktop.detectIdentity();
    if (identity.phone) $('phone').value = identity.phone;
    if (identity.name) $('selfName').value = identity.name;
    if (identity.wid) config.selfWid = identity.wid;
    if (identity.username) config.selfUsername = identity.username;
    if (!identity.phone && !identity.name && !identity.wid && !identity.username) throw new Error('واتساب لم يعرض هوية الحساب. افتح ملفك الشخصي في واتساب أو أدخل الاسم والرقم يدويًا.');
    setStatus('saveStatus', `تم التقاط ${[identity.name, identity.phone, identity.username && `@${identity.username}`].filter(Boolean).join(' · ')}. اضغط حفظ الإعدادات.`);
    logActivity('تم التقاط هوية حساب واتساب.');
  } catch (error) { setStatus('saveStatus', error.message); }
});
$('testApi').addEventListener('click', async event => {
  const button = event.currentTarget; button.disabled = true; setStatus('saveStatus', 'جارٍ اختبار الاتصال بالمزود…');
  try {
    const result = await window.desktop.testApi({ provider: $('provider').value, model: $('model').value, apiKey: $('apiKey').value.trim() });
    setStatus('saveStatus', result.message);
    logActivity(result.message);
  } catch (error) { setStatus('saveStatus', `فشل الاختبار: ${error.message}`); logActivity(`فشل اختبار API: ${error.message}`); }
  finally { button.disabled = false; }
});

async function addFiles(inputId, targetId, statusId) {
  const input = $(inputId); const files = [...input.files]; if (!files.length) return;
  const additions = [];
  for (const file of files) {
    if (!/\.(txt|md|csv|json)$/i.test(file.name) || file.size > 500 * 1024) { setStatus(statusId, `اتخطى ${file.name}: النوع غير مدعوم أو أكبر من 500 KB.`); continue; }
    additions.push(`\n\n--- ملف: ${file.name} ---\n${await file.text()}`);
  }
  if (additions.length) { $(targetId).value = `${$(targetId).value.trimEnd()}${additions.join('')}`.trimStart(); setStatus(statusId, `اتضاف ${additions.length} ملف. احفظ إعدادات قاعدة المعرفة.`); }
  input.value = '';
}
$('knowledgeFiles').addEventListener('change', () => addFiles('knowledgeFiles', 'knowledge', 'knowledgeFileStatus'));
$('personaFiles').addEventListener('change', () => addFiles('personaFiles', 'persona', 'personaFileStatus'));
$('autoSend').addEventListener('change', async () => {
  updateSendModeLabel();
  try { await persistConfig(); const message = $('autoSend').checked ? 'وضع الإرسال التلقائي شغال.' : 'وضع المسودة شغال.'; setStatus('monitorStatus', message); logActivity(message); }
  catch (error) { setStatus('monitorStatus', error.message); }
});
// The human-mode switches save themselves: toggling one and walking away must
// not leave the old value in the file.
['humanMode', 'visibleTyping'].forEach(id => {
  $(id).addEventListener('change', async () => {
    try { await persistConfig(); setStatus('saveStatus', 'اتحفظ.'); }
    catch (error) { setStatus('saveStatus', `تعذر الحفظ: ${error.message}`); }
  });
});
document.querySelectorAll('.field-grid input').forEach(input => {
  input.addEventListener('change', async () => {
    try { await persistConfig(); setStatus('saveStatus', 'اتحفظ.'); }
    catch (error) { setStatus('saveStatus', `تعذر الحفظ: ${error.message}`); }
  });
});
$('toggleMonitor').addEventListener('click', async () => {
  try {
    const result = await window.desktop.monitor(!monitorActive);
    monitorActive = result.active;
    $('toggleMonitor').textContent = monitorActive ? 'إيقاف الرصد' : 'ابدأ الرصد';
    const message = monitorActive ? 'بدأ الرصد. واتساب والمجموعات المختارة تحت المتابعة.' : 'تم إيقاف الرصد.';
    setStatus('monitorStatus', message); logActivity(message);
    setState(monitorActive ? 'live' : 'idle', monitorActive ? 'بيتحقق من هوية كل منشن قبل الرد' : 'الرصد متوقف');
  } catch (error) { setStatus('monitorStatus', error.message); logActivity(`تعذر بدء الرصد: ${error.message}`); }
});
$('openLogs').addEventListener('click', async () => {
  try { const result = await window.desktop.openLogs(); if (!result.ok) setStatus('monitorStatus', `تعذر فتح مجلد اللوج: ${result.error || 'سبب غير معروف'}`); }
  catch (error) { setStatus('monitorStatus', error.message); }
});

window.desktop.onMonitor(message => {
  setStatus('monitorStatus', message);
  if (/منشن/.test(message)) $('lastMention').textContent = message;
  logActivity(message);
});
load().catch(error => setStatus('saveStatus', `تعذر تحميل الإعدادات: ${error.message}`));

window.desktop.onWaStatus(renderWaStatus);
window.desktop.waStatus().then(renderWaStatus).catch(() => {});

// ---------------------------------------------------------------- instructions
let instructionState = null;
let exampleDrafts = [];
let factRows = [];

function setInsTab(name) {
  document.querySelectorAll('.ins-tab').forEach(button => button.classList.toggle('active', button.dataset.ins === name));
  document.querySelectorAll('[data-ins-panel]').forEach(panel => { panel.hidden = panel.dataset.insPanel !== name; });
  if (name === 'drafts') void loadDrafts();
}
function renderFacts() {
  const root = $('factRows'); root.replaceChildren();
  factRows.forEach((row, index) => {
    const wrapper = document.createElement('div'); wrapper.className = 'fact-row';
    const fields = [['service', 'الخدمة'], ['price', 'السعر'], ['duration', 'المدة'], ['notes', 'ملاحظات']];
    for (const [key, label] of fields) {
      const input = document.createElement('input');
      input.value = row[key] || ''; input.placeholder = label; input.dataset.key = key;
      input.addEventListener('input', () => { factRows[index][key] = input.value; });
      wrapper.append(input);
    }
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'حذف';
    remove.addEventListener('click', () => { factRows.splice(index, 1); renderFacts(); });
    wrapper.append(remove); root.append(wrapper);
  });
}
function renderExamples() {
  const list = $('insExampleList'); list.replaceChildren();
  if (!exampleDrafts.length) { const empty = document.createElement('li'); empty.textContent = 'مفيش أمثلة لسه.'; list.append(empty); return; }
  exampleDrafts.forEach((item, index) => {
    const row = document.createElement('li');
    const text = document.createElement('span'); text.textContent = `${item.message} → ${item.reply}`;
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'حذف';
    remove.addEventListener('click', () => { exampleDrafts.splice(index, 1); renderExamples(); });
    row.append(text, remove); list.append(row);
  });
}
async function loadDrafts() {
  try {
    const rows = await window.desktop.listDrafts();
    const list = $('draftsList'); list.replaceChildren();
    const edited = rows.filter(row => row.edited).length;
    setStatus('draftsSummary', rows.length ? `${rows.length} مسودة، منهم ${edited} معدّلة.` : 'لسه مفيش مسودات.');
    for (const row of rows) {
      const item = document.createElement('li');
      const meta = document.createElement('span'); meta.className = 'meta';
      meta.textContent = `${new Date(row.at).toLocaleString('ar-EG')} · ${row.chat || row.chatId || ''} · ${row.intent || ''}${row.fallback ? ' · هتأكد وأرد عليك' : ''}`;
      const body = document.createElement('span');
      body.textContent = row.edited ? `الأصل: ${row.original}` : row.original;
      item.append(meta, body);
      if (row.edited) { const change = document.createElement('span'); change.className = 'edited'; change.textContent = `بعد التعديل: ${row.edited_text}`; item.append(change); }
      list.append(item);
    }
  } catch (error) { setStatus('draftsSummary', `تعذر تحميل السجل: ${error.message}`); }
}
function renderInstructions(payload) {
  instructionState = payload.instructions;
  exampleDrafts = [...(payload.instructions.examples || [])];
  factRows = (payload.instructions.facts || []).map(row => ({ service: row.service || '', price: row.price || '', duration: row.duration || '', notes: row.notes || '' }));
  $('insPersona').value = payload.instructions.identity.persona;
  $('insTone').value = payload.instructions.identity.tone || '';
  $('insMaxWords').value = payload.instructions.identity.maxWords;
  $('insForbidden').value = (payload.instructions.forbidden || []).join('\n');
  $('insPath').textContent = payload.path || '';
  $('insPath').title = payload.path || '';
  renderFacts(); renderExamples();
}
async function loadInstructions() {
  try { renderInstructions(await window.desktop.loadInstructions()); setStatus('insStatus', 'التعليمات اتحملت من الملف.'); }
  catch (error) { setStatus('insStatus', `تعذر تحميل التعليمات: ${error.message}`); }
}
function collectInstructions() {
  return {
    ...instructionState,
    identity: { ...instructionState.identity, persona: $('insPersona').value, tone: $('insTone').value, maxWords: Number($('insMaxWords').value) || 60 },
    facts: factRows.map(row => ({ service: row.service.trim(), price: row.price.trim(), duration: row.duration.trim(), notes: row.notes.trim() })).filter(row => row.service),
    forbidden: $('insForbidden').value.split('\n').map(line => line.trim()).filter(Boolean),
    examples: exampleDrafts
  };
}
document.querySelectorAll('.ins-tab').forEach(button => button.addEventListener('click', () => setInsTab(button.dataset.ins)));
$('addFact').addEventListener('click', () => { factRows.push({ service: '', price: '', duration: '', notes: '' }); renderFacts(); });
$('insAddExample').addEventListener('click', () => {
  const message = $('insExampleMessage').value.trim();
  const reply = $('insExampleReply').value.trim();
  if (!message || !reply) { setStatus('insStatus', 'اكتب الرسالة والرد قبل الإضافة.'); return; }
  exampleDrafts.push({ message, reply });
  $('insExampleMessage').value = ''; $('insExampleReply').value = '';
  renderExamples();
});
$('insSave').addEventListener('click', async () => {
  try {
    const result = await window.desktop.saveInstructions(collectInstructions());
    renderInstructions({ instructions: result.instructions, path: $('insPath').textContent });
    setStatus('insStatus', 'اتحفظ في الملف. التغيير بيسري على الرسالة الجاية.');
    logActivity('اتحفظت تعليمات الذكاء.');
  } catch (error) { setStatus('insStatus', `تعذر الحفظ: ${error.message}`); }
});
$('insReset').addEventListener('click', async () => {
  try {
    const result = await window.desktop.resetInstructions();
    renderInstructions({ instructions: result.instructions, path: $('insPath').textContent });
    setStatus('insStatus', 'رجعت التعليمات الافتراضية واتحفظت.');
    logActivity('استرجعت تعليمات الذكاء الافتراضية.');
  } catch (error) { setStatus('insStatus', `تعذر الاسترجاع: ${error.message}`); }
});
$('insExport').addEventListener('click', async () => {
  try {
    const result = await window.desktop.exportDrafts();
    setStatus('insStatus', `اتصدّر ${result.total} مسودة (منهم ${result.edited} معدّلة).`);
    logActivity('اتصدّرت المسودات.');
  } catch (error) { setStatus('insStatus', `تعذر التصدير: ${error.message}`); }
});
$('insOpenExports').addEventListener('click', async () => {
  try { const result = await window.desktop.openDraftExports(); if (!result.ok) setStatus('insStatus', `تعذر فتح المجلد: ${result.error || ''}`); }
  catch (error) { setStatus('insStatus', `تعذر فتح المجلد: ${error.message}`); }
});

async function loadAttention() {
  try {
    const rows = await window.desktop.attentionList();
    $('attentionCount').textContent = rows.length;
    setStatus('attentionState', rows.length ? `${rows.length} رسالة محتاجة نظرة.` : 'مفيش رسائل محتاجة نظرة.');
    const list = $('attentionList');
    list.replaceChildren();
    for (const row of rows) {
      const item = document.createElement('li');
      const meta = document.createElement('span'); meta.className = 'meta';
      meta.textContent = `${new Date(row.at).toLocaleString('ar-EG')} · ${row.chat || ''} · ${row.reason || ''}`;
      const body = document.createElement('span'); body.textContent = row.body || '(رسالة بدون نص)';
      const actions = document.createElement('span'); actions.className = 'row-actions';
      const open = document.createElement('button'); open.type = 'button'; open.textContent = 'افتح المحادثة';
      open.addEventListener('click', async () => {
        const result = await window.desktop.attentionOpen(row.chatId).catch(error => ({ ok: false, error: error.message }));
        if (!result.ok) setStatus('attentionState', `تعذر فتح المحادثة: ${result.error || ''}`);
      });
      const replied = document.createElement('button'); replied.type = 'button'; replied.textContent = 'رديت عليها';
      replied.addEventListener('click', async () => { await window.desktop.attentionResolve(row.at, 'replied'); void loadAttention(); });
      const ignore = document.createElement('button'); ignore.type = 'button'; ignore.textContent = 'تجاهل';
      ignore.addEventListener('click', async () => { await window.desktop.attentionResolve(row.at, 'ignored'); void loadAttention(); });
      actions.append(open, replied, ignore);
      item.append(meta, body, actions);
      list.append(item);
    }
  } catch (error) { setStatus('attentionState', `تعذر تحميل الرسائل: ${error.message}`); }
}
$('attentionRefresh').addEventListener('click', () => void loadAttention());
setInterval(() => { void loadAttention(); }, 15000);
void loadAttention();
