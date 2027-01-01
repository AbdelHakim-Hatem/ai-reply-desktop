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
    if (!item.price) {
      const inline = String(item.service || '').match(/\d[\d.,]*/);
      if (inline) parts.push(`السعر: ${inline[0]}`);
    }
    if (item.price) parts.push(`السعر: ${item.price}`);
    if (item.duration) parts.push(`المدة: ${item.duration}`);
    if (item.notes) parts.push(`ملاحظات: ${item.notes}`);
    return `- ${parts.join(' — ')}`;
  }).join('\n');
}

// Two sources feed the same block, in this order: the free text the user wrote
// in قاعدة المعرفة, then the optional facts table. Both are always read.
function buildFactsBlock(instructions, knowledge = '') {
  const written = String(knowledge || '').trim();
  const rows = factLines(instructions);
  const parts = ['الحقائق المعتمدة (مصدرك الوحيد للأرقام والمواعيد):'];
  if (written) parts.push(`المعلومات المكتوبة:\n${written}`);
  parts.push(`الحقائق في الجدول:\n${rows || 'لا يوجد'}`);
  return parts.join('\n\n');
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

const AR_MARKS = /[\u064B-\u0652\u0670\u0640\u0653-\u065F]/g;

// Arabic matching has to survive ال, hamza forms, ta marbuta, diacritics and
// plurals, otherwise "بكام خدمة المطبخ؟" misses a fact called "خدمة المطبخ".
function normalizeArabic(text) {
  return String(text || '')
    .replace(AR_MARKS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const STOP_WORDS = new Set(['في', 'من', 'علي', 'الي', 'مع', 'هو', 'هي', 'انا', 'انت', 'لو', 'بس', 'عايز', 'محتاج', 'بكام', 'كام', 'ايه', 'ازاي', 'هل', 'عن', 'ده', 'دي']);

function stem(word) {
  let value = normalizeArabic(word);
  if (value.length > 4 && value.startsWith('وال')) value = value.slice(1);
  while (value.length > 3 && value.startsWith('ال')) value = value.slice(2);
  if (value.length > 2 && value.startsWith('و')) value = value.slice(1);
  value = value.replace(/(ات|ون|ين|ها|هم|نا|كم)$/u, '');
  if (value.length > 3 && value.endsWith('ه')) value = value.slice(0, -1);
  return value;
}

function tokens(text) {
  return normalizeArabic(text).split(' ').map(stem).filter(word => word.length >= 2 && !STOP_WORDS.has(word));
}

function significantWords(text) { return tokens(text); }

function factText(item) { return [item.service, item.price, item.duration, item.notes].filter(Boolean).join(' '); }

function factMatches(item, messageTokens) {
  if (!messageTokens.length) return false;
  const haystack = new Set(tokens(factText(item)));
  const hits = messageTokens.filter(word => haystack.has(word));
  if (hits.length) return true;
  // partial: a three letter prefix is enough for words like مطبخ/المطبخ/مطابخ
  for (const word of messageTokens) {
    for (const candidate of haystack) {
      if (word.length >= 3 && candidate.length >= 3 && word.slice(0, 3) === candidate.slice(0, 3)) return true;
    }
  }
  return false;
}

function matchFacts(instructions, message) {
  const words = tokens(message);
  return instructions.facts.filter(item => factMatches(item, words));
}

function decideFallback(instructions, message, intent, knowledge = '') {
  const words = tokens(message);
  if (!words.length) return FALLBACK_TEXT;
  if (intent !== 'price') return '';
  if (matchFacts(instructions, message).length) return '';
  return matchKnowledge(knowledge, message) ? '' : FALLBACK_TEXT;
}

// The free text in قاعدة المعرفة is a source too. Each line becomes a small
// record: the service on the left of a separator, the rest as written.
const KNOWLEDGE_SEPARATORS = [/\s+بـ\s+/, /\s*[:=]\s*/, /\s+ب\s+/, /\s+—\s+/, /\s+-\s+/];

// A line like "خدمة المطبخ ب500" leaves the preposition stuck to the service
// when there is no space before the number, so the tail is cleaned before the
// name is used or matched.
const SERVICE_TAIL = /[\s:،,.;\-–—=]+$/;
const DANGLING_PREPOSITION = /(^|\s)(ب|بـ|ل|لـ|من|بسعر|سعر|بقيمة)$/;

function cleanService(value) {
  let text = String(value || '').trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const before = text;
    text = text.replace(SERVICE_TAIL, '');
    text = text.replace(DANGLING_PREPOSITION, '').trim();
    if (text === before) break;
  }
  return text.trim();
}

function parseKnowledge(knowledge) {
  return String(knowledge || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      let service = '';
      let detail = '';
      for (const separator of KNOWLEDGE_SEPARATORS) {
        const match = line.match(separator);
        if (match && match.index > 0) {
          service = line.slice(0, match.index).trim();
          detail = line.slice(match.index + match[0].length).trim();
          break;
        }
      }
      if (!service) {
        const price = line.match(/\d[\d.,]*/);
        if (price) { service = line.slice(0, price.index).trim(); detail = line.slice(price.index).trim(); }
        else service = line;
      }
      const priceMatch = detail.match(/(\d[\d.,]*\s*(?:جنيه|ج\.?م?|EGP|ريال|دولار)?)/i) || detail.match(/(\d[\d.,]*)/);
      return { service: cleanService(service), detail, price: priceMatch ? priceMatch[1].trim() : '', raw: line };
    })
    .filter(item => item.service);
}

// The direct answer is only a saving when the question names the thing exactly.
// A partial word match is not enough: those questions go to the model.
function literalFact(instructions, message) {
  const text = normalizeArabic(message);
  if (!text) return null;
  return (instructions?.facts || []).find(row => {
    const service = normalizeArabic(row.service);
    return service.length >= 3 && text.includes(service);
  }) || null;
}

function literalKnowledge(knowledge, message) {
  const text = normalizeArabic(message);
  if (!text) return null;
  return parseKnowledge(knowledge).find(row => {
    const service = normalizeArabic(row.service);
    return service.length >= 3 && text.includes(service);
  }) || null;
}

function matchKnowledge(knowledge, message) {
  const words = tokens(message);
  if (!words.length) return null;
  const rows = parseKnowledge(knowledge);
  for (const row of rows) {
    const serviceTokens = tokens(row.service);
    if (!serviceTokens.length) continue;
    const hit = serviceTokens.some(word => words.includes(word)) || words.some(word => serviceTokens.some(candidate => word.length >= 3 && candidate.slice(0, 3) === word.slice(0, 3)));
    if (hit) return row;
  }
  return null;
}

const TRIVIAL_PATTERNS = [
  /^[\p{Emoji}\p{Emoji_Component}\s\p{P}]+$/u,
  /^(تمام|ماشي|اوك|أوك|ok|شكرا|شكرًا|متشكر|جزاك الله خير|جزاكم الله خير|ربنا يكرمك|تسلم|تسلمي|سلام|السلام عليكم|وعليكم السلام|صباح الخير|مساء الخير|باي|يلا سلام)[\s!.،؟]*$/u
];

function isTrivial(message) {
  const body = String(message || '').trim();
  if (!body) return true;
  if (body.length > 40) return false;
  return TRIVIAL_PATTERNS.some(pattern => pattern.test(body));
}

function questionKey(message) { return tokens(message).sort().join(' '); }

// A question the facts already answer never needs a model call: the reply is
// built from the stored row itself.
function directAnswer(instructions, message, intent, knowledge = '') {
  if (intent !== 'price' && intent !== 'request') return null;
  const row = literalFact(instructions, message);
  if (row) {
    if (intent === 'price' && !row.price && !/\d/.test(String(row.service || ''))) return null;
    const parts = [row.service];
    if (row.price) parts.push(`السعر ${row.price}`);
    if (row.duration) parts.push(`المدة ${row.duration}`);
    if (row.notes) parts.push(row.notes);
    return { text: `${parts.filter(Boolean).join(' — ')}.`, source: 'row', service: row.service, price: row.price || '' };
  }
  const fromText = literalKnowledge(knowledge, message);
  if (fromText) {
    // Written exactly as the user wrote it: no unit is invented.
    return { text: `${fromText.raw}.`, source: 'knowledge', service: fromText.service, price: fromText.price || '' };
  }
  return null;
}

function buildPlan({ instructions, message, context = '', groupName = '', knowledge = '' }) {
  const intent = classifyIntent(message);
  const fallback = decideFallback(instructions, message, intent, knowledge);
  const matched = matchFacts(instructions, message);
  const plan = {
    intent,
    fallback,
    matchedFacts: matched.map(item => item.service),
    system: buildSystemPrompt(instructions, intent),
    factsBlock: buildFactsBlock(instructions, knowledge),
    knowledgeChars: String(knowledge || '').trim().length,
    factsRows: instructions.facts.length,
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
  matchFacts,
  isTrivial,
  questionKey,
  directAnswer,
  parseKnowledge,
  cleanService,
  matchKnowledge,
  literalFact,
  literalKnowledge,
  normalizeArabic,
  tokens,
  buildPlan,
  draftsPath,
  appendDraft,
  readDrafts,
  exportDrafts
};
