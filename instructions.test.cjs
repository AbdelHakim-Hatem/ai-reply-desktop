const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const lib = require('./instructions.cjs');

const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'tests', 'messages.json'), 'utf8'));
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-reply-ins-'));

test('the instructions file loads defaults and round-trips a save', () => {
  const first = lib.load(userData);
  assert.equal(first.source, 'default');
  assert.ok(first.instructions.identity.persona);
  assert.ok(first.instructions.forbidden.length >= 3);
  const saved = lib.save(userData, { ...first.instructions, facts: [{ service: 'الشحن', price: '50 جنيه', duration: '48 ساعة', notes: '' }] });
  assert.equal(saved.facts.length, 1);
  const again = lib.load(userData);
  assert.equal(again.source, 'file');
  assert.equal(again.instructions.facts[0].price, '50 جنيه');
  lib.reset(userData);
  assert.equal(lib.load(userData).instructions.facts.length, lib.defaultInstructions().facts.length);
});

test('the prompt is built from four separate layers', () => {
  const instructions = lib.defaultInstructions();
  const plan = lib.buildPlan({ instructions, message: 'بكام الشحن للقاهرة؟', context: 'عضو: سأل قبل كده', groupName: 'test' });
  assert.match(plan.system, /الهوية والنبرة/);
  assert.match(plan.system, /الممنوعات/);
  assert.match(plan.system, /أمثلة معتمدة/);
  assert.match(plan.factsBlock, /الشحن/);
  assert.equal(plan.system.includes('السعر: 50 جنيه'), false, 'facts never get glued into the system prompt');
  assert.ok(plan.examples.length >= 2, 'examples travel as their own messages');
  assert.match(plan.user, /الرسالة المطلوب الرد عليها/);
});

test('every fixed test message classifies and decides the fallback as expected', () => {
  for (const item of fixtures) {
    const instructions = lib.defaultInstructions();
    if (item.fact) instructions.facts = [item.fact];
    const plan = lib.buildPlan({ instructions, message: item.message, groupName: item.groupName || '' });
    assert.equal(plan.intent, item.intent, `${item.id}: intent`);
    assert.equal(Boolean(plan.fallback), item.expectFallback, `${item.id}: fallback`);
    if (item.expectFallback) assert.equal(plan.fallback, lib.FALLBACK_TEXT);
  }
});

test('drafts are recorded, edits are recorded next to the original, and both export', () => {
  lib.appendDraft(userData, { chat: 'test', chatId: '1@g.us', intent: 'price', incoming: 'بكام؟', original: 'الشحن 50 جنيه' });
  lib.appendDraft(userData, { chatId: '1@g.us', edited: true, original: 'الشحن 50 جنيه', edited_text: 'الشحن 50 جنيه ومجاني فوق 500' });
  const rows = lib.readDrafts(userData);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].edited, true);
  assert.equal(rows[1].original, 'الشحن 50 جنيه');
  const exported = lib.exportDrafts(userData, path.join(userData, 'exports'));
  assert.equal(exported.total, 2);
  assert.equal(exported.edited, 1);
  const payload = JSON.parse(fs.readFileSync(exported.file, 'utf8'));
  assert.equal(payload.drafts[1].edited_text, 'الشحن 50 جنيه ومجاني فوق 500');
});

test('Arabic matching ignores ال, hamza forms, ta marbuta and word order', () => {
  const instructions = lib.defaultInstructions();
  instructions.facts = [{ service: 'خدمة المطبخ', price: '500', duration: '', notes: '' }];
  for (const question of ['بكام خدمة المطبخ؟', 'بكام المطبخ', 'بكام خدمه المطبخ', 'المطبخ بكام', 'عايز اعرف سعر خدمة المطبخ']) {
    const plan = lib.buildPlan({ instructions, message: question });
    assert.equal(plan.intent, 'price', question);
    assert.equal(plan.fallback, '', `${question} must use the stored fact`);
    assert.ok(plan.matchedFacts.includes('خدمة المطبخ'), question);
  }
  const unknown = lib.buildPlan({ instructions, message: 'بكام التوصيل للأسكندرية؟' });
  assert.equal(unknown.fallback, lib.FALLBACK_TEXT);
});

test('a price written inside the service field still reaches the facts block', () => {
  const instructions = lib.defaultInstructions();
  instructions.facts = [{ service: 'خدمة المطبخ بـ 500', price: '', duration: '', notes: '' }];
  const block = lib.buildFactsBlock(instructions);
  assert.match(block, /خدمة المطبخ/);
  assert.match(block, /السعر: 500/);
});

test('the free knowledge text answers a price question on its own', () => {
  const instructions = lib.defaultInstructions();
  instructions.facts = [];
  const knowledge = 'خدمة المطبخ بـ 500 ج\nالشحن 30 جنيه للتجار';
  const plan = lib.buildPlan({ instructions, message: 'بكام خدمة المطبخ؟', knowledge });
  assert.equal(plan.intent, 'price');
  assert.equal(plan.fallback, '', 'the free text covers it, so no fallback');
  const direct = lib.directAnswer(instructions, 'بكام خدمة المطبخ؟', plan.intent, knowledge);
  assert.equal(direct.source, 'knowledge');
  assert.equal(direct.service, 'خدمة المطبخ');
  assert.equal(direct.text, 'خدمة المطبخ بـ 500 ج.', 'the line is used as written, with no invented unit');
  const unknown = lib.directAnswer(instructions, 'بكام التوصيل للأسكندرية؟', 'price', knowledge);
  assert.equal(unknown, null);
  assert.equal(lib.buildPlan({ instructions, message: 'بكام التوصيل للأسكندرية؟', knowledge }).fallback, lib.FALLBACK_TEXT);
});

test('a preposition stuck to the number is not part of the service name', () => {
  assert.equal(lib.cleanService('خدمة المطبخ ب'), 'خدمة المطبخ');
  assert.equal(lib.cleanService('خدمة المطبخ بـ'), 'خدمة المطبخ');
  assert.equal(lib.cleanService('خدمة المطبخ :'), 'خدمة المطبخ');
  assert.equal(lib.cleanService('الشحن -'), 'الشحن');
  assert.equal(lib.cleanService('الطلب'), 'الطلب', 'a letter inside the word is not touched');
  const rows = lib.parseKnowledge('خدمة المطبخ ب500\nالشحن - 50 جنيه');
  assert.equal(rows[0].service, 'خدمة المطبخ');
  assert.equal(rows[0].price, '500');
  assert.equal(rows[1].service, 'الشحن');
  assert.equal(lib.matchKnowledge('خدمة المطبخ ب500', 'بكام خدمة المطبخ؟').service, 'خدمة المطبخ');
  const instructions = lib.defaultInstructions();
  instructions.facts = [];
  const direct = lib.directAnswer(instructions, 'بكام خدمة المطبخ؟', 'price', 'خدمة المطبخ ب500');
  assert.equal(direct.service, 'خدمة المطبخ');
  assert.equal(direct.price, '500');
});
