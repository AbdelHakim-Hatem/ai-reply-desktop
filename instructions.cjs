// AI reply instructions live outside the code: one JSON file the user edits from
// the app, four separate layers, and a deterministic intent step before any
// provider call. Nothing here touches Electron, so it is testable on its own.
const fs = require('node:fs');
const path = require('node:path');

const FALLBACK_TEXT = 'هتأكد وأرد عليك.';

const DEFAULT_INSTRUCTIONS = {
  version: 1,
  identity: {
    persona: 'أنت ممثل خدمة عملاء لمشروع صغير في مصر. بتكلم الناس بالمصري، بأسلوب بشري ومختصر، من غير فصحى ولا رسمية زيادة.',
    tone: 'بشري، ودود، مختصر',
    maxWords: 60
  },
  facts: [
    { service: 'الشحن', price: '50 جنيه داخل القاهرة', duration: '48 ساعة', notes: 'خارج القاهرة بيتم الاتفاق على السعر' }
  ],
  forbidden: [
    'متوعدش بسعر أو ميعاد مش موجود في الحقائق.',
    'متقولش إنك بوت أو ذكاء اصطناعي إلا لو حد سألك مباشرة.',
    'متتكلمش في مواضيع خارج شغل المشروع.',
    'متخترعش معلومات أو أسماء أو أرقام.'
  ],
  examples: [
    { message: 'بكام الشحن للقاهرة؟', reply: 'الشحن داخل القاهرة 50 جنيه، والتوصيل خلال 48 ساعة.' }
  ],
  intents: {
    price: 'سؤال عن سعر: ارد بالرقم من الحقائق بس. لو الرقم مش موجود، متخمنش.',
    complaint: 'شكوى: اعترف بالمشكلة، اعتذر باختصار، واطلب التفاصيل اللي تساعدك تحلها.',
    request: 'طلب خدمة: أكد إنك فهمت المطلوب واسأل عن الناقص بسؤال واحد.',
    smalltalk: 'كلام عام: رد قصير ودود وارجع للشغل لو مناسب.'
  }
};

function defaultInstructions() { return JSON.parse(JSON.stringify(DEFAULT_INSTRUCTIONS)); }

function normalize(raw) {
  const base = defaultInstructions();
  if (!raw || typeof raw !== 'object') return base;
  const identity = { ...base.identity, ...(raw.identity || {}) };
  const facts = Array.isArray(raw.facts)
    ? raw.facts.filter(item => item && (item.service || item.name || item.value)).map(item => ({
      service: String(item.service || item.name || '').trim(),
      price: String(item.price || (item.kind === 'price' ? item.value : '') || '').trim(),
      duration: String(item.duration || '').trim(),
      notes: String(item.notes || (item.kind !== 'price' ? item.value : '') || '').trim()
    }))
    : base.facts;
  const forbidden = Array.isArray(raw.forbidden) && raw.forbidden.length ? raw.forbidden.map(String).filter(Boolean) : base.forbidden;
  const examples = Array.isArray(raw.examples) ? raw.examples.filter(item => item && item.message && item.reply).map(item => ({ message: String(item.message), reply: String(item.reply) })) : base.examples;
  const intents = { ...base.intents, ...(raw.intents || {}) };
  return { version: 1, identity, facts, forbidden, examples, intents };
}

function instructionsPath(userData) { return path.join(userData, 'instructions.json'); }

function load(userData) {
  try {
    const raw = JSON.parse(fs.readFileSync(instructionsPath(userData), 'utf8'));
    return { instructions: normalize(raw), source: 'file' };
  } catch { return { instructions: defaultInstructions(), source: 'default' }; }
}

function save(userData, raw) {
  const instructions = normalize(raw);
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(instructionsPath(userData), JSON.stringify(instructions, null, 2), 'utf8');
  return instructions;
}

function reset(userData) {
  const instructions = defaultInstructions();
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(instructionsPath(userData), JSON.stringify(instructions, null, 2), 'utf8');
  return instructions;
}

function classifyIntent(text) {
  const body = String(text || '');
  if (/سعر|بكام|كام\b|تكلفة|تمن|price|cost|how much/i.test(body)) return 'price';
  if (/شكوى|زعلان|مش راضي|سيء|مشكلة|تأخير|متأخر|مش شغال|غلط|باظ|refund|استرجاع/i.test(body)) return 'complaint';
  if (/عايز|محتاج|أطلب|اطلب|احجز|أحجز|اشترك|أشترك|أشتري|اشتري|بعتلي|order/i.test(body)) return 'request';
  return 'smalltalk';
}

function factLines(instructions) {
  return instructions.facts.map(item => {
    const parts = [item.service];
    if (item.price) parts.push(`السعر: ${item.price}`);
    if (item.duration) parts.push(`المدة: ${item.duration}`);
    if (item.notes) parts.push(`ملاحظات: ${item.notes}`);
    return `- ${parts.join(' — ')}`;
  }).join('\n');
}

function buildFactsBlock(instructions) {
  return `الحقائق المعتمدة (مصدرك الوحيد للأرقام والمواعيد):\n${factLines(instructions) || 'لا يوجد'}`;
}

function buildSystemPrompt(instructions, intent) {
  const style = instructions.intents[intent] || instructions.intents.smalltalk;
  const forbidden = instructions.forbidden.map(item => `- ${item}`).join('\n');
  const examples = instructions.examples.length
    ? instructions.examples.map(item => `رسالة: ${item.message}\nرد: ${item.reply}`).join('\n\n')
    : 'لا يوجد';
  return [
    'الهوية والنبرة:',
    instructions.identity.persona,
    `الأسلوب: ${instructions.identity.tone}. أقصى طول ${instructions.identity.maxWords} كلمة.`,
    '',
    'الممنوعات:',
    forbidden,
    '',
    `أسلوب النية (${intent}):`,
    style,
    '',
    'أمثلة معتمدة:',
    examples,
    '',
    'أخرج نص الرد فقط، من غير أي شرح أو علامات.'
  ].join('\n');
}

function significantWords(text) {
  return String(text || '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(word => word.length >= 3 && !/^(في|من|على|عن|الى|إلى|مع|هو|هي|انا|أنا|انت|أنت|لو|بس|عايز|محتاج)$/.test(word));
}

// The fallback is the honest answer: a price or a detail that is not in the
// facts never gets invented, whatever the model would like to say.
function decideFallback(instructions, message, intent) {
  const body = String(message || '');
  const words = significantWords(body);
  if (!words.length) return FALLBACK_TEXT;
  // A price question is only answered when it names something the facts cover.
  const known = instructions.facts.some(item => {
    const names = significantWords(item.service);
    return names.length ? names.some(word => body.includes(word)) : false;
  });
  if (intent === 'price' && !known) return FALLBACK_TEXT;
  return '';
}

function buildPlan({ instructions, message, context = '', groupName = '' }) {
  const intent = classifyIntent(message);
  const fallback = decideFallback(instructions, message, intent);
  const plan = {
    intent,
    fallback,
    system: buildSystemPrompt(instructions, intent),
    factsBlock: buildFactsBlock(instructions),
    examples: instructions.examples.flatMap(item => ([{ role: 'user', content: item.message }, { role: 'assistant', content: item.reply }])),
    user: `المجموعة: ${groupName || 'غير محددة'}\nالسياق:\n${context || 'لا يوجد'}\n\nالرسالة المطلوب الرد عليها:\n${message}`
  };
  return plan;
}

function draftsPath(userData) { return path.join(userData, 'drafts.jsonl'); }

function appendDraft(userData, record) {
  const entry = { at: new Date().toISOString(), ...record };
  fs.mkdirSync(userData, { recursive: true });
  fs.appendFileSync(draftsPath(userData), `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

function readDrafts(userData) {
  try {
    return fs.readFileSync(draftsPath(userData), 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

function exportDrafts(userData, targetDir) {
  const rows = readDrafts(userData);
  fs.mkdirSync(targetDir, { recursive: true });
  const file = path.join(targetDir, `drafts-${new Date().toISOString().slice(0, 10)}.json`);
  const edited = rows.filter(row => row.edited);
  fs.writeFileSync(file, JSON.stringify({ exportedAt: new Date().toISOString(), total: rows.length, edited: edited.length, drafts: rows }, null, 2), 'utf8');
  return { file, total: rows.length, edited: edited.length };
}

module.exports = {
  FALLBACK_TEXT,
  DEFAULT_INSTRUCTIONS,
  defaultInstructions,
  normalize,
  instructionsPath,
  load,
  save,
  reset,
  classifyIntent,
  buildFactsBlock,
  buildSystemPrompt,
  decideFallback,
  buildPlan,
  draftsPath,
  appendDraft,
  readDrafts,
  exportDrafts
};
