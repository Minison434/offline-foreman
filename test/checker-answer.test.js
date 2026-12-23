// checkers and reviewers on a local llama model. The answer is read tolerantly (fence, text around it),
// and the llama request asks for a JSON form in the system text instead of json_schema.
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseObject, shapeOf } = require('../src/main/jsonanswer');
const { CRITIC_SCHEMA, parseCritic } = require('../src/main/critic');
const { parseReview, parseArbiter } = require('../src/main/reviewer');
const { parseAgentReview, parseStrictReview, agentReviewReadable, strictReviewReadable } = require('../src/main/agentreview');
const { llamaChatStream } = require('../src/main/llamacpp');
const { chatStream } = require('../src/main/ollama');
const { defaults } = require('../src/main/settings');

const LLAMA = { ...defaults(), llamaServerUrl: 'http://127.0.0.1:8080' };

const sse = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;

/** A fake fetch that records the request body and answers with one streamed text. */
function fakeFetch(answer = '{}') {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(sse(answer), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  return { calls, fetchFn };
}

const FENCED = (obj) => `Вот мой ответ:\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\`\nГотово.`;

// ---- parseObject ----

test('parseObject: a clean object', () => {
  assert.deepEqual(parseObject('{"a":1,"b":"x"}'), { a: 1, b: 'x' });
});

test('parseObject: an object in a ``` fence', () => {
  assert.deepEqual(parseObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseObject('```\n{"a":1}\n```'), { a: 1 });
});

test('parseObject: an object with text around it', () => {
  assert.deepEqual(parseObject('Вот ответ: {"a":[1,2]} Надеюсь, помогло.'), { a: [1, 2] });
  assert.deepEqual(parseObject('Ответ:\n```json\n{"a":"b"}\n```\nвсё'), { a: 'b' });
});

test('parseObject: an invalid escape is repaired', () => {
  const r = parseObject('{"a":"C:\\users\\x"}');
  assert.equal(typeof r, 'object');
  assert.equal(typeof r.a, 'string');
});

test('parseObject: garbage, numbers, empty and non-string input give null and never throw', () => {
  assert.equal(parseObject('просто текст без json'), null);
  assert.equal(parseObject('42'), null);
  assert.equal(parseObject('null'), null);
  assert.equal(parseObject(''), null);
  assert.equal(parseObject(null), null);
  assert.equal(parseObject(undefined), null);
  assert.equal(parseObject(12345), null);
});

test('parseObject: an array is not an object', () => {
  assert.equal(parseObject('[1,2,3]'), null);
  assert.equal(parseObject('["a","b"]'), null);
  assert.equal(parseObject('```json\n[1]\n```'), null);
});

test('parseObject: a cut answer gives null', () => {
  assert.equal(parseObject('{"reason":"abc","missing":['), null);
  assert.equal(parseObject('```json\n{"reason":"abc","fulfilled":"ye'), null);
});

// ---- shapeOf ----

test('shapeOf: the critic schema gives the example form', () => {
  assert.equal(shapeOf(CRITIC_SCHEMA), '{"reason":"...","missing":["..."],"fulfilled":"yes|partly|no","score":0}');
});

test('shapeOf: boolean, number, nested object and array of objects', () => {
  assert.equal(shapeOf({ type: 'boolean' }), 'true');
  assert.equal(shapeOf({ type: 'number' }), '0');
  assert.equal(shapeOf({ type: 'integer' }), '0');
  assert.equal(
    shapeOf({ type: 'array', items: { type: 'object', properties: { requirement: { type: 'string' }, ok: { type: 'boolean' } } } }),
    '[{"requirement":"...","ok":true}]',
  );
});

// ---- the five parsers on a fenced answer with text around ----

test('parseCritic: fenced answer with text around', () => {
  const r = parseCritic(FENCED({ reason: 'всё сделано', missing: ['тест'], fulfilled: 'partly', score: 6 }));
  assert.deepEqual(r, { fulfilled: 'partly', score: 6, reason: 'всё сделано', missing: ['тест'] });
});

test('parseCritic: an unreadable answer is unknown', () => {
  assert.deepEqual(parseCritic('не JSON'), { fulfilled: 'unknown', score: 0, reason: '', missing: [] });
  assert.deepEqual(parseCritic(FENCED({ reason: 'x', fulfilled: 'maybe', score: 1 })), { fulfilled: 'unknown', score: 0, reason: '', missing: [] });
});

test('parseReview: fenced answer with text around', () => {
  assert.deepEqual(parseReview(FENCED({ verdict: 'ok', issues: [] })), { verdict: 'ok', issues: [] });
  assert.deepEqual(
    parseReview(FENCED({ verdict: 'problem', issues: ['нет проверки пустого ввода'] })),
    { verdict: 'problem', issues: ['нет проверки пустого ввода'] },
  );
  assert.deepEqual(parseReview('ответ без json'), { verdict: 'unclear', issues: [] });
});

test('parseArbiter: fenced answer with text around', () => {
  const r = parseArbiter(FENCED({
    reason: 'считаю вручную: 2+2=4',
    correct_value: '4',
    expected_is_correct: false,
    comparison_is_valid: true,
    fixed_line: '',
  }));
  assert.equal(r.correct, false);
  assert.equal(r.value, '4');
  assert.equal(r.comparisonValid, true);
  assert.equal(r.fixedLine, '');
  assert.deepEqual(parseArbiter('мусор'), { correct: null, reason: '', value: '' });
});

test('parseAgentReview: fenced answer with text around', () => {
  const r = parseAgentReview(FENCED({ unmet: [{ requirement: 'лимит 10', counterexample: 'ввод 11 -> ошибка' }] }));
  assert.deepEqual(r, [{ requirement: 'лимит 10', counterexample: 'ввод 11 -> ошибка' }]);
  assert.deepEqual(parseAgentReview('мусор'), []);
  assert.deepEqual(parseAgentReview('[1,2]'), []);
});

test('parseStrictReview: fenced answer with text around', () => {
  assert.deepEqual(parseStrictReview(FENCED({ ok: false, issues: ['при пустом вводе падает'] })), { ok: false, issues: ['при пустом вводе падает'] });
  assert.deepEqual(parseStrictReview(FENCED({ ok: true, issues: [] })), { ok: true, issues: [] });
  assert.deepEqual(parseStrictReview('мусор'), { ok: true, issues: [] });
  assert.deepEqual(parseStrictReview('[1]'), { ok: true, issues: [] });
});

// ---- readable checks ----

test('agentReviewReadable: an object with an unmet array', () => {
  assert.equal(agentReviewReadable(FENCED({ unmet: [] })), true);
  assert.equal(agentReviewReadable('{"unmet":"нет"}'), false);
  assert.equal(agentReviewReadable('мусор'), false);
});

test('strictReviewReadable: an object with issues array or a boolean ok', () => {
  assert.equal(strictReviewReadable(FENCED({ ok: true, issues: [] })), true);
  assert.equal(strictReviewReadable('{"ok":false}'), true);
  assert.equal(strictReviewReadable('{"issues":["a"]}'), true);
  assert.equal(strictReviewReadable('{"ok":"да"}'), false);
  assert.equal(strictReviewReadable('мусор'), false);
});

// ---- llamaChatStream: checker ----

const SHAPE_TEXT = 'Reply with JSON only. The reply is one JSON object of this form: ' + shapeOf(CRITIC_SCHEMA);

test('llamaChatStream with checker: no response_format, the form is in the system text', async () => {
  const f = fakeFetch('{}');
  const messages = [{ role: 'system', content: 'Ты критик.' }, { role: 'user', content: 'проверь' }];
  const snapshot = JSON.stringify(messages);
  await llamaChatStream({ model: 'llama:m', messages, format: CRITIC_SCHEMA, checker: true }, LLAMA, { fetchFn: f.fetchFn });
  const body = f.calls[0].body;
  assert.equal('response_format' in body, false);
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[0].content, 'Ты критик.\n' + SHAPE_TEXT);
  assert.equal(body.messages[1].content, 'проверь');
  assert.equal(JSON.stringify(messages), snapshot, 'the caller messages are not changed');
});

test('llamaChatStream with checker and no system message: the form goes in front', async () => {
  const f = fakeFetch('{}');
  await llamaChatStream({ model: 'llama:m', messages: [{ role: 'user', content: 'проверь' }], format: CRITIC_SCHEMA, checker: true }, LLAMA, { fetchFn: f.fetchFn });
  const body = f.calls[0].body;
  assert.equal('response_format' in body, false);
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[0].content, SHAPE_TEXT);
  assert.equal(body.messages[1].content, 'проверь');
});

test('llamaChatStream without checker: response_format is sent as before', async () => {
  const f = fakeFetch('{}');
  const messages = [{ role: 'system', content: 'Ты критик.' }, { role: 'user', content: 'проверь' }];
  await llamaChatStream({ model: 'llama:m', messages, format: CRITIC_SCHEMA }, LLAMA, { fetchFn: f.fetchFn });
  const body = f.calls[0].body;
  assert.deepEqual(body.response_format, { type: 'json_schema', json_schema: { name: 'answer', schema: CRITIC_SCHEMA } });
  assert.equal(body.messages[0].content, 'Ты критик.');
});

// ---- chatStream passes checker to llama ----

test('chatStream with a llama model passes checker through', async () => {
  const f = fakeFetch('{}');
  const messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
  await chatStream({ model: 'llama:m', messages, format: CRITIC_SCHEMA, checker: true }, LLAMA, { fetchFn: f.fetchFn });
  const body = f.calls[0].body;
  assert.equal('response_format' in body, false);
  assert.equal(body.messages[0].content, 'S\n' + SHAPE_TEXT);
});

test('chatStream with a llama model and no checker keeps response_format', async () => {
  const f = fakeFetch('{}');
  const messages = [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }];
  await chatStream({ model: 'llama:m', messages, format: CRITIC_SCHEMA }, LLAMA, { fetchFn: f.fetchFn });
  assert.ok(f.calls[0].body.response_format);
});
