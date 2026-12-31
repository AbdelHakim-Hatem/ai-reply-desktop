const $ = id => document.getElementById(id);
let config = {};
let knownChats = [];
let monitorActive = false;
function setStatus(id, text) { $(id).textContent = text || ''; }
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
try { setTab(localStorage.getItem('activeTab') || 'reply'); } catch { setTab('reply'); }
function updateSendModeLabel() {
  const automatic = $('autoSend').checked;
  $('sendModeText').textContent = automatic ? 'مفتوح: يكتب الرد ثم يضغط إرسال تلقائيًا.' : 'مقفول: يكتب الرد في واتساب كمسودة للمراجعة.';
  $('writeDraft').textContent = automatic ? 'اكتب وأرسل في واتساب' : 'اكتب كمسودة في واتساب';
}
function renderModels(providerId, preferred) {
  const provider = config.providers[providerId];
  const select = $('model'); select.replaceChildren();
  for (const model of provider.models) { const option = document.createElement('option'); option.value = model; option.textContent = model; select.append(option); }
  select.value = provider.models.includes(preferred) ? preferred : provider.defaultModel;
}
function renderGroups() {
  const root = $('groups'); root.replaceChildren();
  if (!knownChats.length) { root.innerHTML = '<p class="muted">اعمل جرد للمحادثات الظاهرة.</p>'; return; }
  for (const chat of knownChats) {
    const label = document.createElement('label'); label.className = 'group-option';
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = chat.name; checkbox.checked = (config.selectedGroups || []).includes(chat.name);
    const name = document.createElement('span'); name.textContent = chat.name + (chat.groupHint ? ' · مجموعة محتملة' : '');
    label.append(checkbox, name); root.append(label);
  }
}
async function load() {
  config = await window.desktop.load();
  for (const id of ['phone', 'knowledge', 'persona', 'blocked']) $(id).value = config[id] || '';
  $('apiKey').value = config.apiKey || '';
  $('autoSend').checked = config.autoSend === true;
  updateSendModeLabel();
  $('provider').replaceChildren();
  for (const [id, provider] of Object.entries(config.providers)) { const option = document.createElement('option'); option.value = id; option.textContent = provider.name; $('provider').append(option); }
  $('provider').value = config.provider || 'groq'; renderModels($('provider').value, config.model);
  knownChats = (config.selectedGroups || []).map(name => ({ name, groupHint: true })); renderGroups();
}
$('provider').addEventListener('change', () => renderModels($('provider').value, config.providers[$('provider').value].defaultModel));
$('openWhatsApp').addEventListener('click', async () => { await window.desktop.openWhatsApp(); setStatus('monitorStatus', 'فتحت واتساب. سجّل الدخول ثم اعمل جرد للمحادثات.'); });
$('scanGroups').addEventListener('click', async () => {
  try { knownChats = await window.desktop.scanGroups(); renderGroups(); setStatus('monitorStatus', `ظهر ${knownChats.length} محادثة في الجرد.`); }
  catch (error) { setStatus('monitorStatus', error.message); }
});
$('saveGroups').addEventListener('click', async () => {
  config.selectedGroups = [...$('groups').querySelectorAll('input:checked')].map(el => el.value);
  await window.desktop.save(config); setStatus('monitorStatus', `اتحفظت ${config.selectedGroups.length} مجموعة.`);
});
$('save').addEventListener('click', async () => {
  config = { ...config, provider: $('provider').value, model: $('model').value, apiKey: $('apiKey').value.trim(), phone: $('phone').value.trim(), knowledge: $('knowledge').value.trim(), persona: $('persona').value.trim(), blocked: $('blocked').value, autoSend: $('autoSend').checked };
  try { const result = await window.desktop.save(config); setStatus('saveStatus', result.encrypted ? 'اتحفظت الإعدادات والمفتاح مشفر محليًا.' : 'اتحفظت الإعدادات. المفتاح محفوظ لهذه الجلسة فقط لأن تشفير النظام غير متاح.'); }
  catch (error) { setStatus('saveStatus', `تعذر الحفظ: ${error.message}`); }
});
async function addFiles(inputId, targetId, statusId) {
  const input = $(inputId); const files = [...input.files]; if (!files.length) return;
  const additions = [];
  for (const file of files) {
    if (!/\.(txt|md|csv|json)$/i.test(file.name) || file.size > 500 * 1024) { setStatus(statusId, `اتخطى ${file.name}: النوع غير مدعوم أو أكبر من 500 KB.`); continue; }
    additions.push(`\n\n--- ملف: ${file.name} ---\n${await file.text()}`);
  }
  if (additions.length) { $(targetId).value = `${$(targetId).value.trimEnd()}${additions.join('')}`.trimStart(); setStatus(statusId, `اتضاف ${additions.length} ملف. احفظ الإعدادات.`); }
  input.value = '';
}
$('knowledgeFiles').addEventListener('change', () => addFiles('knowledgeFiles', 'knowledge', 'knowledgeFileStatus'));
$('personaFiles').addEventListener('change', () => addFiles('personaFiles', 'persona', 'personaFileStatus'));
$('generate').addEventListener('click', async () => {
  const message = $('message').value.trim(); if (!message) return setStatus('draftStatus', 'اكتب نص الرسالة الأول.');
  $('generate').disabled = true; setStatus('draftStatus', 'جاري تجهيز المسودة…');
  try { const result = await window.desktop.makeDraft({ message, context: $('context').value, groupName: $('groupName').value, sender: $('sender').value }); $('reply').value = result.reply; setStatus('draftStatus', 'المسودة جاهزة. راجعها قبل كتابتها في واتساب.'); }
  catch (error) { setStatus('draftStatus', `تعذر تجهيز الرد: ${error.message}`); }
  finally { $('generate').disabled = false; }
});
$('writeDraft').addEventListener('click', async () => {
  if (!$('reply').value.trim()) return setStatus('draftStatus', 'جهّز ردًا الأول.');
  try { const result = await window.desktop.writeReply({ reply: $('reply').value, send: $('autoSend').checked }); setStatus('draftStatus', result.sent ? 'اتكتب الرد واتضغط إرسال.' : 'اتكتب الرد في واتساب كمسودة.'); }
  catch (error) { setStatus('draftStatus', error.message); }
});
$('copyReply').addEventListener('click', async () => { await navigator.clipboard.writeText($('reply').value); setStatus('draftStatus', 'اتنسخ الرد.'); });
$('autoSend').addEventListener('change', async () => {
  config.autoSend = $('autoSend').checked;
  updateSendModeLabel();
  await window.desktop.save(config);
});
$('toggleMonitor').addEventListener('click', async () => {
  try { const result = await window.desktop.monitor(!monitorActive); monitorActive = result.active; $('toggleMonitor').textContent = monitorActive ? 'أوقف الرصد' : 'ابدأ رصد المجموعات'; setStatus('monitorStatus', monitorActive ? 'الرصد شغال. اترك واتساب مفتوحًا.' : 'الرصد متوقف.'); }
  catch (error) { setStatus('monitorStatus', error.message); }
});
window.desktop.onMonitor(message => setStatus('monitorStatus', message));
load().catch(error => setStatus('saveStatus', `تعذر تحميل الإعدادات: ${error.message}`));
