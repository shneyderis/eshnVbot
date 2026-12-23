// Smoke test: runs the webhook handler end-to-end with fetch mocked.
const assert = require('node:assert');

process.env.TELEGRAM_BOT_TOKEN = 'T';
process.env.OPENAI_API_KEY = 'K';
process.env.TELEGRAM_WEBHOOK_SECRET = 'S';
process.env.ALLOWED_USER_IDS = '42';
process.env.ADMIN_USER_IDS = '1';
process.env.JOIN_PASSWORD = 'sesame';
process.env.KV_REST_API_URL = 'https://redis.example';
process.env.KV_REST_API_TOKEN = 'R';

const bot = require('./api/telegram.js');
const callResult = require('./api/call-result.js');
const callsLib = require('./lib/calls.js');

// --- unit helpers ---
assert.strictEqual(bot.uploadName('PTT-20250903-WA0001.opus'), 'audio.ogg');
assert.strictEqual(bot.uploadName('voice.ogg'), 'audio.ogg');
assert.strictEqual(bot.uploadName('a.m4a'), 'audio.m4a');
assert.strictEqual(bot.uploadName('noext', 'voice/file_1.oga'), 'audio.oga');
assert.strictEqual(bot.uploadName('weird.xyz'), 'audio.ogg');
assert.ok(bot.pickFile({ voice: { file_id: 'v' } }));
assert.strictEqual(bot.uploadName(bot.pickFile({ video: { file_id: 'x', mime_type: 'video/mp4' } }).name), 'audio.mp4');
assert.ok(bot.pickFile({ document: { file_id: 'd', file_name: 'x.opus', mime_type: 'application/octet-stream' } }));
assert.strictEqual(bot.pickFile({ document: { file_id: 'd', file_name: 'x.pdf', mime_type: 'application/pdf' } }), null);
assert.strictEqual(bot.pickFile({ text: 'hi' }), null);
assert.strictEqual(bot.pickImage({ photo: [{ file_id: 'small' }, { file_id: 'big' }] }).fileId, 'big');
assert.ok(bot.pickImage({ document: { file_id: 'd', file_name: 'scan.png', mime_type: 'image/png' } }));
assert.strictEqual(bot.pickImage({ document: { file_id: 'd', file_name: 'x.opus', mime_type: 'audio/ogg' } }), null);
assert.ok(bot.isAdmin(1) && !bot.isAdmin(42));
assert.strictEqual(bot.langName('ru'), 'Russian');
assert.strictEqual(bot.langName(' Иврит '), 'Hebrew');
assert.strictEqual(bot.langName('Spanish'), 'Spanish');
const long = 'слово '.repeat(2000).trim();
const parts = bot.chunk(long);
assert.ok(parts.length > 1 && parts.every((p) => p.length <= 4096));
assert.strictEqual(parts.join(' '), long);

// --- outbound calls: unit helpers ---
assert.strictEqual(callsLib.normalizeNumber('+81 (3) 1234-5678'), '+81312345678');
assert.strictEqual(callsLib.normalizeNumber('0034 931 234 567'), '+34931234567');
assert.strictEqual(callsLib.normalizeNumber('931234567'), ''); // no country code
assert.strictEqual(callsLib.normalizeNumber('112'), '');
assert.strictEqual(callsLib.leadingNumber('+34 931 234 567 запиши меня'), '+34931234567');
assert.strictEqual(callsLib.leadingNumber('запиши меня, номер +34931234567'), '');
{
  const body = '{"type":"x"}';
  const now = 1700000000;
  const header = callsLib.sign(body, 'whsec', now);
  assert.ok(callsLib.verifySignature(body, header, 'whsec', now));
  assert.ok(!callsLib.verifySignature(body + ' ', header, 'whsec', now)); // body changed
  assert.ok(!callsLib.verifySignature(body, header, 'other', now)); // wrong secret
  assert.ok(!callsLib.verifySignature(body, header, 'whsec', now + 3600)); // too old
  assert.ok(!callsLib.verifySignature(body, 't=1,v0=zz', 'whsec', now));
  assert.ok(!callsLib.verifySignature(body, undefined, 'whsec', now));
}
assert.strictEqual(
  callsLib.formatTranscript([{ role: 'agent', message: 'Hola' }, { role: 'user', message: ' Sí ' }, { role: 'agent', message: null }]),
  'Бот: Hola\nСобеседник: Sí',
);
assert.ok(!callsLib.heardAnyone([{ role: 'agent', message: 'Hola' }]));
// "..." turns are silence on the other side, not speech
assert.ok(!callsLib.heardAnyone([{ role: 'user', message: '...' }, { role: 'agent', message: 'Алло?' }, { role: 'user', message: '…' }]));
assert.strictEqual(callsLib.formatTranscript([{ role: 'user', message: '...' }, { role: 'agent', message: '[neutral] Алло, вы меня слышите?' }]),
  'Бот: Алло, вы меня слышите?');
assert.strictEqual(callsLib.formatTranscript([{ role: 'agent', message: 'Отлично, спасибо! [happy] Значит, связь хорошая.' }]),
  'Бот: Отлично, спасибо! Значит, связь хорошая.');
// a number copied from a contact card comes wrapped in invisible direction marks
assert.strictEqual(callsLib.normalizeNumber('\u202a+34 656 62 45 94\u202c'), '+34656624594');
assert.strictEqual(callsLib.leadingNumber('\u202a+34 656 62 45 94\u202c позвони'), '+34656624594');
// "/call" that starts with something invisible, or with a look-alike slash, is still a command
assert.strictEqual(bot.cleanCommandText('\u200b/call +34656624594 позвони'), '/call +34656624594 позвони');
assert.strictEqual(bot.cleanCommandText('\u200e \uff0fcall x'), '/call x');
assert.strictEqual(bot.cleanCommandText('  обычный текст '), 'обычный текст');
assert.strictEqual(
  callsLib.failureText({ failure_reason: 'busy', metadata: { type: 'sip', body: { sip_status_code: 486, sip_status: 'Busy here' } } }),
  'занято (SIP 486 Busy here)',
);

// --- end-to-end with mocked network ---
const calls = [];
let dialed = 0;
let spoken = 'Привет, это тест.\n'; // what the mocked speech recognition "hears"
let redisDown = false;
const unlocked = new Set(); // plan messages whose buttons were already removed
// in-memory fake of the two Redis structures the bot uses
const redisHashes = { users: {}, contacts: {}, calllessons: {} };
let learnAnswer = null; // what the mocked model writes into the notebook after a call; null: nothing new
let claudeAsked = []; // requests to the Anthropic API
let sentFiles = []; // documents the bot sent
const redisBanned = new Set();
const redisKV = {}; // plain keys used by /call
let tgMessageId = 1000; // ids of the messages the mocked Telegram "sends"
let planned = []; // what the mocked planner was asked: { system, user }
let strongModelDown = false; // the strong planning model is not available to this key
let dialFails = false; // the SIP trunk refuses the call
function fakeRedis([cmd, key, ...args]) {
  const redisUsers = redisHashes[key] || {};
  switch (cmd) {
    case 'SET':
      if (args.includes('NX') && key in redisKV) return null;
      redisKV[key] = args[0];
      return 'OK';
    case 'GET': return key in redisKV ? redisKV[key] : null;
    case 'GETDEL': { const v = key in redisKV ? redisKV[key] : null; delete redisKV[key]; return v; }
    case 'DEL': delete redisKV[key]; return 1;
    case 'HEXISTS': return args[0] in redisUsers ? 1 : 0;
    case 'HSET': redisUsers[args[0]] = args[1]; return 1;
    case 'HDEL': delete redisUsers[args[0]]; return 1;
    case 'HGETALL': return Object.entries(redisUsers).flat();
    case 'SISMEMBER': return redisBanned.has(args[0]) ? 1 : 0;
    case 'SADD': redisBanned.add(args[0]); return 1;
    case 'SREM': redisBanned.delete(args[0]); return 1;
    default: throw new Error('unexpected redis cmd ' + cmd);
  }
}
global.fetch = async (url, opts = {}) => {
  if (!opts.internal) calls.push({ url: String(url), opts });
  const json = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
  if (url === 'https://redis.example') {
    if (redisDown) throw new TypeError('fetch failed'); // e.g. the database was archived
    assert.strictEqual(opts.headers.authorization, 'Bearer R');
    return json({ result: fakeRedis(JSON.parse(opts.body)) });
  }
  if (url.includes('/getFile')) return json({ ok: true, result: { file_path: 'documents/file_0.opus' } });
  if (url.includes('/sendMessage')) return json({ ok: true, result: { message_id: ++tgMessageId } });
  if (url.includes('/sendChatAction') || url.includes('/setMyCommands')) return json({ ok: true, result: {} });
  if (url.includes('/editMessageText')) {
    // like Telegram: a message edited with buttons has buttons again
    const edit = JSON.parse(opts.body);
    if (edit.reply_markup && edit.reply_markup.inline_keyboard.length) unlocked.delete(edit.message_id);
    return json({ ok: true, result: {} });
  }
  if (url.includes('/answerCallbackQuery') || url.includes('/deleteMessage')) return json({ ok: true, result: {} });
  if (url.includes('/sendDocument')) {
    const file = opts.body.get('document');
    sentFiles.push({ chat_id: opts.body.get('chat_id'), name: file.name, text: await file.text(), caption: opts.body.get('caption') });
    return json({ ok: true, result: { message_id: ++tgMessageId } });
  }
  if (url.includes('/editMessageReplyMarkup')) {
    // like Telegram: removing buttons that are already gone is an error
    const id = JSON.parse(opts.body).message_id;
    if (unlocked.has(id)) return json({ ok: false, description: 'Bad Request: message is not modified' });
    unlocked.add(id);
    return json({ ok: true, result: {} });
  }
  if (url === 'https://api.openai.com/v1/responses') {
    const body = JSON.parse(opts.body);
    assert.deepStrictEqual(body.tools, [{ type: 'web_search' }]);
    assert.ok(body.input.includes('Place: Disfrutar') && body.input.includes('Location: Barcelona'));
    return json({ output: [
      { type: 'web_search_call', status: 'completed' },
      { type: 'message', content: [{ type: 'output_text', text: 'Here it is:\n{"name":"Disfrutar","phone":"+34 933 48 68 96","address":"C/ de Villarroel 163, Barcelona","source_url":"https://example.com/disfrutar"}' }] },
    ] });
  }
  if (url === 'https://api.anthropic.com/v1/messages') {
    const body = JSON.parse(opts.body);
    assert.ok(opts.headers['x-api-key'] === 'AK' && opts.headers['anthropic-version'] === '2023-06-01');
    claudeAsked.push(body);
    if (body.model === 'broken') return { ok: false, status: 404, text: async () => 'not_found_error', json: async () => ({}) };
    // the same answers as the OpenAI mock, wrapped the Anthropic way and with chatter around the JSON
    const viaOpenAI = await global.fetch('https://api.openai.com/v1/chat/completions', { internal: true, body: JSON.stringify({
      model: 'gpt-5.6-sol', reasoning_effort: 'low', response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: body.system.replace(/\nReply with the JSON object only.*$/, '') }, body.messages[0]] }) });
    const text = (await viaOpenAI.json()).choices[0].message.content;
    return json({ content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: `Here it is:\n${text}\nDone.` }] });
  }
  if (url.includes('elevenlabs.io')) {
    assert.strictEqual(opts.headers['xi-api-key'], 'EL');
    if (dialFails) return json({ success: false, message: 'dial failed with 403 Forbidden (SIP 403)', conversation_id: null });
    dialed += 1; // each started call gets its own conversation id, like the real API
    return json({ success: true, message: 'ok', conversation_id: `conv_${dialed}`, sip_call_id: `sip_${dialed}` });
  }
  if (url.includes('/file/bot')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  if (url.includes('chat/completions')) {
    const body = JSON.parse(opts.body);
    if (body.messages[0].content.startsWith('Summarize')) return json({ choices: [{ message: { content: '- тест' } }] });
    if (body.messages[0].content.startsWith('Extract all text')) {
      const img = body.messages[1].content.find((c) => c.type === 'image_url');
      assert.ok(img.image_url.url.startsWith('data:image/jpeg;base64,'));
      return json({ choices: [{ message: { content: img.image_url.url.endsWith('AQID') ? 'Текст с картинки' : 'NO_TEXT' } }] });
    }
    const thinking = /^(You check a brief|You prepare a phone call|Report on a phone call|You review a phone call)/.test(body.messages[0].content);
    if (thinking && body.model === 'gpt-5.6-sol') {
      // the thinking part of a call runs on the strong model, without a temperature
      assert.ok(!('temperature' in body) && body.reasoning_effort === 'low');
      if (strongModelDown) return { ok: false, status: 404, text: async () => 'model not found', json: async () => ({}) };
    } else if (thinking) {
      assert.ok(strongModelDown && body.model === 'gpt-4o-mini' && body.temperature === 0);
    }
    if (body.messages[0].content.startsWith('Report on a phone call')) {
      assert.ok(body.messages[1].content.includes('Собеседник: Sí, mañana a las 10.'));
      return json({ choices: [{ message: { content: 'Итог: цель достигнута.\n- Запись на завтра, 10:00' } }] });
    }
    assert.deepStrictEqual(body.response_format, { type: 'json_object' });
    if (body.messages[0].content.startsWith('You review a phone call')) {
      const notes = (title) => (new RegExp(`Notes so far, "${title}":\\n([\\s\\S]*?)(?:\\n\\n|$)`).exec(body.messages[1].content)[1]
        .split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2)));
      const now = { analysis_ru: [], place: notes('place'), general: notes('general'), planner: notes('planner') };
      return json({ choices: [{ message: { content: JSON.stringify(learnAnswer ? learnAnswer(now, body.messages[1].content) : now) } }] });
    }
    if (body.messages[0].content.startsWith('You check a brief')) {
      const user = body.messages[1].content;
      // a ticket without a date is the gap the reviewer must catch
      const noDate = user.includes('билет') && !user.includes('Уточнение:');
      return json({ choices: [{ message: { content: JSON.stringify({
        blockers_ru: noDate ? ['На какую дату билет?'] : [],
        warnings_ru: ['дата рождения'],
      }) } }] });
    }
    if (body.messages[0].content.startsWith('You prepare a phone call')) {
      planned.push({ system: body.messages[0].content, user: body.messages[1].content });
      const noNumber = !/\d{3}/.test(body.messages[1].content);
      const byName = body.messages[1].content.includes('Disfrutar');
      return json({ choices: [{ message: { content: JSON.stringify({
        place_name: byName ? 'Disfrutar' : '', place_location: byName ? 'Barcelona' : '',
        to_number: noNumber ? '' : '+34 931 234 567', language: 'es', language_name_ru: 'испанский', language_name_en: 'Spanish',
        callee_ru: 'клиника', goal_ru: 'Записаться к терапевту на завтра утром.',
        first_message: 'Hola, soy un asistente de IA y llamo de parte de Eugene.',
        task: 'Book a GP appointment for tomorrow morning.',
        card_allowed: !body.messages[1].content.includes('без карты'),
        // a saved card is used for a purchase, when the planner is told there is one
        use_saved_card: body.messages[0].content.includes('# Saved payment card') && body.messages[1].content.includes('купи'),
        playbook_ru: body.messages[1].content.includes('сценарий') ? '1. Автомату сказать "Agent".\n2. Назвать фамилию по буквам.' : '',
        limits_ru: body.messages[1].content.includes('рамки') ? ['время: с 9 до 12 (по умолчанию)', 'если ничего нет: вернуться с вариантами'] : [],
      }) } }] });
    }
    const target = /Target language: (\w+)\./.exec(body.messages[0].content)[1];
    const content = target === 'Russian'
      ? JSON.stringify({ source_language: 'Russian', already_target: true, translation: '' })
      : JSON.stringify({ source_language: 'Russian', already_target: false, translation: 'Hello, this is a test.' });
    return json({ choices: [{ message: { content } }] });
  }
  if (url.includes('openai.com')) {
    assert.ok(opts.body instanceof FormData);
    assert.strictEqual(opts.body.get('file').name, 'audio.ogg');
    assert.strictEqual(opts.body.get('model'), 'gpt-4o-transcribe');
    return { ok: true, status: 200, text: async () => spoken };
  }
  throw new Error('unexpected url ' + url);
};

function mockRes() {
  const res = { statusCode: 0, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.send = (b) => { res.body = b; return res; };
  return res;
}

(async () => {
  // wrong secret
  let res = mockRes();
  await bot({ method: 'POST', headers: {}, body: {} }, res);
  assert.strictEqual(res.statusCode, 401);

  // forwarded WhatsApp voice as document
  const update = { message: { message_id: 10, chat: { id: 42 }, from: { id: 42 },
    document: { file_id: 'd1', file_name: 'PTT-20250903-WA0001.opus', mime_type: 'audio/ogg' } } };
  res = mockRes();
  await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' }, body: update }, res);
  assert.strictEqual(res.statusCode, 200);
  const sent = calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].text, 'Привет, это тест.');
  assert.strictEqual(sent[0].reply_parameters.message_id, 10);

  // translation enabled: original + translation
  process.env.TRANSLATE_TO = 'English';
  calls.length = 0;
  res = mockRes();
  await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' }, body: update }, res);
  let msgs = calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body).text);
  assert.deepStrictEqual(msgs, ['🎤 Привет, это тест.', '🌐 Hello, this is a test.']);

  // already in target language: no translation message
  process.env.TRANSLATE_TO = 'ru';
  calls.length = 0;
  await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' }, body: update }, mockRes());
  msgs = calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body).text);
  assert.deepStrictEqual(msgs, ['🎤 Привет, это тест.']);
  delete process.env.TRANSLATE_TO;

  // /tr as a reply
  calls.length = 0;
  await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' },
    body: { message: { message_id: 3, chat: { id: 42 }, from: { id: 42 }, text: '/tr en',
      reply_to_message: { message_id: 2, text: '🎤 Привет, это тест.' } } } }, mockRes());
  msgs = calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body).text);
  assert.deepStrictEqual(msgs, ['Hello, this is a test.']);

  // summary: only for long transcripts
  process.env.SUMMARY = '1';
  calls.length = 0;
  await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' }, body: update }, mockRes());
  msgs = calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body).text);
  assert.deepStrictEqual(msgs, ['Привет, это тест.']); // short: no summary
  process.env.SUMMARY_MIN_CHARS = '5';
  calls.length = 0;
  await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' }, body: update }, mockRes());
  msgs = calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body).text);
  assert.deepStrictEqual(msgs, ['🎤 Привет, это тест.', '📝 - тест']);
  delete process.env.SUMMARY; delete process.env.SUMMARY_MIN_CHARS;

  // /sum as a reply
  calls.length = 0;
  await bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' },
    body: { message: { message_id: 4, chat: { id: 42 }, from: { id: 42 }, text: '/sum',
      reply_to_message: { message_id: 2, text: '🎤 Привет, это тест.' } } } }, mockRes());
  msgs = calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body).text);
  assert.deepStrictEqual(msgs, ['📝 - тест']);

  const send = (from, extra) => {
    calls.length = 0;
    return bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' },
      body: { message: { message_id: 1, chat: { id: from.id }, from, ...extra } } }, mockRes())
      .then(() => calls.filter((c) => c.url.includes('/sendMessage')).map((c) => JSON.parse(c.opts.body).text));
  };
  const stranger = { id: 7, first_name: 'Ivan', username: 'ivan' };

  // unknown user: denied, OpenAI never called
  let out = await send(stranger, { voice: { file_id: 'v' } });
  assert.ok(out[0].startsWith('Нет доступа'));
  assert.ok(!calls.some((c) => c.url.includes('openai.com')));

  // wrong / right password
  out = await send(stranger, { text: '/join wrong' });
  assert.deepStrictEqual(out, ['Неверное кодовое слово.']);
  out = await send(stranger, { text: '/join sesame' });
  assert.deepStrictEqual(out, ['Доступ открыт. Присылай голосовые.']);
  out = await send(stranger, { voice: { file_id: 'v' } });
  assert.strictEqual(out[0], 'Привет, это тест.');

  // admin commands
  out = await send(stranger, { text: '/users' });
  assert.deepStrictEqual(out, ['Только для админа.']);
  out = await send({ id: 1 }, { text: '/users' });
  assert.ok(out[0].startsWith('Пользователи (1):') && out[0].includes('7 — Ivan (@ivan)'));
  out = await send({ id: 1 }, { text: '/ban 7' });
  assert.deepStrictEqual(out, ['7 удалён и заблокирован.']);
  out = await send(stranger, { text: '/join sesame' });
  assert.deepStrictEqual(out, ['Доступ закрыт.']);
  out = await send({ id: 1 }, { text: '/unban 7' });
  assert.ok(out[0].startsWith('7 разблокирован'));
  out = await send(stranger, { text: '/join sesame' });
  assert.deepStrictEqual(out, ['Доступ открыт. Присылай голосовые.']);
  out = await send({ id: 1 }, { text: '/ban abc' });
  assert.deepStrictEqual(out, ['Использование: /ban <id>']);

  // photo: text is read from the image, then translated like a voice note
  process.env.TRANSLATE_TO = 'English';
  out = await send({ id: 42 }, { photo: [{ file_id: 'small' }, { file_id: 'big' }] });
  assert.deepStrictEqual(out, ['🖼 Текст с картинки', '🌐 Hello, this is a test.']);
  delete process.env.TRANSLATE_TO;

  // /help: admin sees admin section, others don't; command menu registered
  out = await send({ id: 1 }, { text: '/help' });
  assert.ok(out[0].includes('/tr <язык>') && out[0].includes('/ban <id>') && out[0].includes('id: 1'));
  assert.ok(calls.some((c) => c.url.includes('/setMyCommands')));
  // the admin's own chat gets /call and friends in the menu; the default menu stays without them
  let menus = calls.filter((c) => c.url.includes('/setMyCommands')).map((c) => JSON.parse(c.opts.body));
  assert.strictEqual(menus.length, 2);
  assert.ok(!menus.find((m) => !m.scope).commands.some((c) => c.command === 'call'));
  const adminMenu = menus.find((m) => m.scope);
  assert.deepStrictEqual(adminMenu.scope, { type: 'chat', chat_id: 1 });
  assert.deepStrictEqual(adminMenu.commands.slice(0, 6).map((c) => c.command), ['call', 'profile', 'card', 'lessons', 'contacts', 'forget']);
  out = await send(stranger, { text: '/start' });
  assert.ok(out[0].includes('/join') && !out[0].includes('/ban'));
  menus = calls.filter((c) => c.url.includes('/setMyCommands')).map((c) => JSON.parse(c.opts.body));
  assert.ok(menus.length === 1 && !menus[0].scope);

  // oversized file is rejected before download
  out = await send({ id: 42 }, { video: { file_id: 'x', file_size: 30 * 1024 * 1024 } });
  assert.ok(out[0].startsWith('Файл больше 20 МБ'));
  assert.ok(!calls.some((c) => c.url.includes('/getFile')));

  // static allowlist still works without touching Redis
  out = await send({ id: 42 }, { voice: { file_id: 'v' } });
  assert.strictEqual(out[0], 'Привет, это тест.');

  // ---------- /call ----------
  const tgCalls = (method) => calls.filter((c) => c.url.includes('/' + method)).map((c) => JSON.parse(c.opts.body));
  let planMessageId = 100;
  const press = (from, data, text, messageId = ++planMessageId) => {
    calls.length = 0;
    return bot({ method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'S' },
      body: { callback_query: { id: 'cb', from, data,
        message: { message_id: messageId, chat: { id: from.id }, text, reply_to_message: { message_id: 5 } } } } }, mockRes());
  };

  // only the admin may call
  out = await send({ id: 42 }, { text: '/call +34931234567 запиши меня к терапевту' });
  assert.deepStrictEqual(out, ['Только для админа.']);

  // not configured yet
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту' });
  assert.ok(out[0].startsWith('Звонки не настроены') && out[0].includes('ELEVENLABS_API_KEY'));
  process.env.ELEVENLABS_API_KEY = 'EL';
  process.env.ELEVENLABS_AGENT_ID = 'agent_1';
  process.env.ELEVENLABS_PHONE_NUMBER_ID = 'phnum_1';
  process.env.ELEVENLABS_WEBHOOK_SECRET = 'whsec';
  process.env.CALL_ON_BEHALF_OF = 'Eugene';

  out = await send({ id: 1 }, { text: '/call' });
  assert.ok(out[0].startsWith('Напиши задание с номером или названием места'));
  out = await send({ id: 1 }, { text: '/call запиши меня к терапевту' });
  assert.ok(out[0].startsWith('Не нашёл номер'));

  // plan is shown with buttons; nothing is dialed before the tap
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром' });
  assert.ok(out[0].includes('Номер: +34931234567') && out[0].includes('Язык: испанский') && out[0].includes('• дата рождения'));
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  const buttons = tgCalls('sendMessage')[0].reply_markup.inline_keyboard[0];
  assert.deepStrictEqual(buttons.map((b) => b.text), ['✅ Звонить', '❌ Отмена']);
  const goData = buttons[0].callback_data;
  assert.strictEqual(goData, 'call:go');
  assert.ok(out[0].includes('Задание агенту:\nBook a GP appointment for tomorrow morning.'));

  // a non-admin cannot press the button
  await press({ id: 42 }, goData, out[0]);
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  assert.strictEqual(tgCalls('answerCallbackQuery')[0].text, 'Только для админа.');

  // admin confirms: ElevenLabs is asked to dial with the plan read back from the message
  await press({ id: 1 }, goData, out[0], 500);
  const dial = calls.filter((c) => c.url.includes('elevenlabs.io'));
  assert.strictEqual(dial.length, 1);
  assert.strictEqual(dial[0].url, 'https://api.elevenlabs.io/v1/convai/sip-trunk/outbound-call');
  const dialBody = JSON.parse(dial[0].opts.body);
  assert.strictEqual(dialBody.agent_id, 'agent_1');
  assert.strictEqual(dialBody.agent_phone_number_id, 'phnum_1');
  assert.strictEqual(dialBody.to_number, '+34931234567');
  const override = dialBody.conversation_initiation_client_data.conversation_config_override.agent;
  assert.strictEqual(override.language, 'es');
  assert.ok(!('first_message' in override)); // not available on every ElevenLabs plan: the opening is in the prompt
  assert.ok(override.prompt.prompt.includes('Hola, soy un asistente de IA y llamo de parte de Eugene.'));
  assert.ok(override.prompt.prompt.includes('Book a GP appointment') && override.prompt.prompt.includes('on behalf of Eugene'));
  assert.ok(override.prompt.prompt.includes('Never give or take payment card details'));
  assert.ok(override.prompt.prompt.includes('Never end the call because of silence'));
  assert.deepStrictEqual(dialBody.conversation_initiation_client_data.dynamic_variables, {
    tg_chat_id: '1', tg_reply_to: '5', call_number: '+34931234567', call_task: 'Book a GP appointment for tomorrow morning.',
    call_language: 'es',
  });
  assert.ok(override.prompt.prompt.includes('inside them you decide on your own') && !override.prompt.prompt.includes('# Earlier call'));
  // while the number rings the plan already says so: its buttons are gone and it must not look dead
  assert.ok(tgCalls('editMessageText')[0].text.endsWith('⏳ Набираю номер…'));
  assert.ok(tgCalls('editMessageText').slice(-1)[0].text.endsWith('Звоню. Итог и расшифровку пришлю сюда.') && !tgCalls('editMessageText').slice(-1)[0].text.includes('Набираю'));

  // second tap on the same message does not dial again
  await press({ id: 1 }, goData, out[0], 500);
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  assert.strictEqual(tgCalls('answerCallbackQuery')[0].text, 'Уже обработано.');

  // a message that is not a plan is never dialed
  await press({ id: 1 }, goData, 'Номер: +34931234567\nпросто текст');
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  assert.ok(tgCalls('editMessageText').slice(-1)[0].text.endsWith('Не смог прочитать план. Отправь /call ещё раз.'));

  // cancel
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту' });
  await press({ id: 1 }, tgCalls('sendMessage')[0].reply_markup.inline_keyboard[0][1].callback_data, out[0]);
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  assert.ok(tgCalls('editMessageText').slice(-1)[0].text.endsWith('Отменено.'));

  // /call as a reply to a transcribed voice note takes the brief from that message
  out = await send({ id: 1 }, { text: '/call', reply_to_message: { message_id: 5, text: '🎤 Позвони в клинику +34 931 234 567 и запиши меня' } });
  assert.ok(out[0].includes('Номер: +34931234567'));

  // ---------- call brief by voice ----------
  const hasPlan = () => tgCalls('sendMessage').some((m) => m.reply_markup);
  spoken = 'Позвони в клинику +34 931 234 567 и запиши меня к терапевту.\n';
  out = await send({ id: 1 }, { voice: { file_id: 'v' } });
  assert.strictEqual(out[0], '🎤 Позвони в клинику +34 931 234 567 и запиши меня к терапевту.');
  assert.ok(out[1].includes('Номер: +34931234567') && hasPlan());
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io'))); // still waits for the button

  // a forwarded voice note is somebody else's words: transcript only
  out = await send({ id: 1 }, { voice: { file_id: 'v' }, forward_origin: { type: 'user' } });
  assert.deepStrictEqual(out, ['Позвони в клинику +34 931 234 567 и запиши меня к терапевту.']);
  assert.ok(!hasPlan());

  // not the admin: transcript only
  out = await send({ id: 42 }, { voice: { file_id: 'v' } });
  assert.ok(out.length === 1 && !hasPlan());

  // an uploaded audio file is not a brief either
  out = await send({ id: 1 }, { audio: { file_id: 'v', file_name: 'audio.ogg' } });
  assert.ok(out.length === 1 && !hasPlan());

  // the admin's ordinary voice note is transcribed as before
  spoken = 'Привет, это тест.\n';
  out = await send({ id: 1 }, { voice: { file_id: 'v' } });
  assert.deepStrictEqual(out, ['Привет, это тест.']);
  assert.ok(bot.isCallBrief({ voice: {}, from: { id: 1 } }, 'набери ресторан'));
  assert.ok(!bot.isCallBrief({ voice: {}, from: { id: 1 } }, 'Мне позвонили из банка'));
  assert.ok(!bot.isCallBrief({ voice: {}, from: { id: 1 } }, 'called him yesterday'));

  // "/call" with an invisible character in front still plans a call
  out = await send({ id: 1 }, { text: '\u200b/call +34931234567 запиши меня к терапевту' });
  assert.ok(out[0].includes('Номер: +34931234567') && hasPlan());

  // the admin can write the brief as plain text, without /call; others cannot
  out = await send({ id: 1 }, { text: 'Позвони в клинику +34 931 234 567 и запиши меня' });
  assert.ok(out[0].includes('Номер: +34931234567') && hasPlan());
  out = await send({ id: 42 }, { text: 'Позвони в клинику +34 931 234 567 и запиши меня' });
  assert.deepStrictEqual(out, ['Пришли голосовое, аудиофайл, видео или картинку с текстом.']);
  out = await send({ id: 1 }, { text: 'зачем ?' });
  assert.deepStrictEqual(out, ['Пришли голосовое, аудиофайл, видео или картинку с текстом.']);

  // the strong model is not available: the call is still planned, and the plan says by what
  strongModelDown = true;
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром' });
  assert.ok(out[0].includes('Номер: +34931234567') && out[0].includes('• План составила запасная, слабая модель'));
  strongModelDown = false;
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром' });
  assert.ok(!out[0].includes('запасная'));

  // ---------- check before the plan ----------
  const fromBot = (id, text) => ({ message_id: id, from: { id: 99, is_bot: true }, text });
  out = await send({ id: 1 }, { text: '/call +34931234567 купи билет на поезд на 8.24' });
  assert.ok(out.length === 1 && out[0].startsWith('⚠️ Перед звонком нужно уточнить:\n1. На какую дату билет?'));
  assert.ok(out[0].endsWith('Задание как есть:\n+34931234567 купи билет на поезд на 8.24'));
  assert.deepStrictEqual(tgCalls('sendMessage')[0].reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['call:asis', 'call:no']);
  const question = out[0];

  // the answer is added to the brief, and now there is a plan; the old question loses its buttons
  planned = [];
  out = await send({ id: 1 }, { text: '23 декабря', reply_to_message: fromBot(700, question) });
  assert.ok(out[0].startsWith('📞 Позвонить?') && hasPlan());
  assert.strictEqual(planned[0].user, '+34931234567 купи билет на поезд на 8.24\n\nУточнение: 23 декабря');
  assert.strictEqual(tgCalls('editMessageReplyMarkup')[0].message_id, 700);

  // the answer can be a voice note
  spoken = 'На двадцать третье декабря.\n';
  out = await send({ id: 1 }, { voice: { file_id: 'v' }, reply_to_message: fromBot(701, question) });
  assert.strictEqual(out[0], '🎤 На двадцать третье декабря.');
  assert.ok(out[1].startsWith('📞 Позвонить?'));
  spoken = 'Привет, это тест.\n';

  // "show the plan as it is": the open question becomes a note on the plan
  await press({ id: 1 }, 'call:asis', question);
  out = tgCalls('sendMessage').map((m) => m.text);
  assert.ok(out[0].startsWith('📞 Позвонить?') && out[0].includes('• Не уточнено: На какую дату билет?') && hasPlan());
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));

  // somebody else's reply to a question is not an answer
  out = await send({ id: 42 }, { text: '23 декабря', reply_to_message: fromBot(702, question) });
  assert.deepStrictEqual(out, ['Пришли голосовое, аудиофайл, видео или картинку с текстом.']);

  // a reply to a plan redoes it with the correction
  planned = [];
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром' });
  out = await send({ id: 1 }, { text: 'не утром, а после 16:00', reply_to_message: fromBot(703, out[0]) });
  assert.ok(out[0].startsWith('📞 Позвонить?'));
  assert.ok(planned[1].user.startsWith('Позвонить на +34931234567 (клиника).\nBook a GP appointment for tomorrow morning.'));
  assert.ok(planned[1].user.endsWith('Поправка: не утром, а после 16:00'));

  // limits are part of the task: shown in the plan, read back from it and sent to the agent
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром, рамки на твоё усмотрение' });
  assert.ok(out[0].includes('Book a GP appointment for tomorrow morning.\nРамки (в них бот решает сам, не возвращаясь к тебе):\n- время: с 9 до 12 (по умолчанию)\n- если ничего нет: вернуться с вариантами\n\n'));
  assert.ok(callsLib.parsePlan(out[0]).task.endsWith('- если ничего нет: вернуться с вариантами'));
  assert.ok(callsLib.agentPrompt(callsLib.parsePlan(out[0])).includes('- время: с 9 до 12 (по умолчанию)'));
  planned.pop();

  // the card never reaches the planner model or the chat: it waits in the store for the tap
  const leaked = () => calls.some((c) => c.url !== 'https://redis.example' && /4111|02\/29|cvv 123/.test(String(c.opts.body)));
  const cardKeys = () => Object.keys(redisKV).filter((k) => k.startsWith('callcard:'));
  out = await send({ id: 1 }, { text: '/call +34931234567 оплати бронь, карта 4111 1111 1111 1111 02/29 cvv 123' });
  assert.ok(out[0].includes('Карта: •••• 1111 (бот продиктует её по телефону, если оплату по ссылке не дают)'));
  assert.ok(!leaked());
  assert.ok(planned[2].user.includes('[номер карты скрыт] [срок скрыт] [CVV скрыт]'));
  assert.deepStrictEqual(cardKeys(), [`callcard:1:${tgMessageId}`]);

  // a correction of the plan carries the card over to the new plan
  let cardPlan = await send({ id: 1 }, { text: 'и попроси чек на почту', reply_to_message: fromBot(tgMessageId, out[0]) });
  assert.ok(cardPlan[0].includes('Карта: •••• 1111') && !leaked());
  // the correction is added to the owner's own words, not to the planner's retelling of them
  assert.strictEqual(planned[3].user, '+34931234567 оплати бронь, карта [номер карты скрыт] [срок скрыт] [CVV скрыт]\n\nПоправка: и попроси чек на почту');
  assert.deepStrictEqual(cardKeys(), [`callcard:1:${tgMessageId}`]);

  // confirmed: only the voice agent gets the card, and it is gone from the store
  await press({ id: 1 }, 'call:go', cardPlan[0], tgMessageId);
  let paid = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body).conversation_initiation_client_data;
  assert.ok(paid.conversation_config_override.agent.prompt.prompt.includes('# Payment card\nNumber: 4111 1111 1111 1111\nExpires (month/year): 02/29\nSecurity code: 123'));
  assert.ok(!paid.conversation_config_override.agent.prompt.prompt.includes('Never give or take payment card details'));
  // the agent also gets the brief in the owner's words, cards cut out
  assert.ok(paid.conversation_config_override.agent.prompt.prompt.includes('# What the person asked, in their own words'));
  assert.ok(paid.conversation_config_override.agent.prompt.prompt.includes('оплати бронь, карта [номер карты скрыт] [срок скрыт] [CVV скрыт]\n\nПоправка: и попроси чек на почту'));
  assert.ok(!JSON.stringify(paid.dynamic_variables).includes('4111'));
  assert.ok(!calls.some((c) => c.url.includes('api.telegram.org') && String(c.opts.body).includes('4111')));
  // until the call has taken place the card waits under the call itself, for a retry
  assert.deepStrictEqual(cardKeys(), [`callcard:1:conv_${dialed}`]);
  assert.ok(!redisKV[`calllog:conv_${dialed}`].includes('4111'));
  const paidCall = `conv_${dialed}`;

  // ---------- "Перезвонить": one tap dials the same call again ----------
  // the trunk refused the call at once: the plan gets the button back and keeps its card
  out = await send({ id: 1 }, { text: '/call +34931234567 оплати бронь, карта 4111 1111 1111 1111 02/29 cvv 123' });
  const refusedId = tgMessageId;
  dialFails = true;
  await press({ id: 1 }, 'call:go', out[0], refusedId);
  let failed = tgCalls('editMessageText').slice(-1)[0];
  assert.ok(failed.text.endsWith('Не удалось начать звонок: ElevenLabs 200: dial failed with 403 Forbidden (SIP 403)'));
  assert.deepStrictEqual(failed.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['call:go', 'call:no']);
  assert.ok(cardKeys().includes(`callcard:1:${refusedId}`));
  // a second failure replaces the note instead of piling it up
  await press({ id: 1 }, 'call:go', failed.text, refusedId);
  assert.strictEqual(tgCalls('editMessageText').slice(-1)[0].text, failed.text);
  // the trunk works again: the same plan, the same card
  dialFails = false;
  await press({ id: 1 }, 'call:go', failed.text, refusedId);
  assert.ok(tgCalls('editMessageText').slice(-1)[0].text.endsWith('Звоню. Итог и расшифровку пришлю сюда.'));
  assert.ok(String(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body).includes('4111 1111 1111 1111'));
  assert.ok(!cardKeys().includes(`callcard:1:${refusedId}`) && cardKeys().includes(`callcard:1:conv_${dialed}`));
  delete redisKV[`callcard:1:conv_${dialed}`];

  // the card is gone (an hour passed, or the store is off): nothing is dialed
  out = await send({ id: 1 }, { text: '/call +34931234567 оплати бронь, карта 4111 1111 1111 1111 02/29 cvv 123' });
  delete redisKV[`callcard:1:${tgMessageId}`];
  await press({ id: 1 }, 'call:go', out[0]);
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  assert.ok(tgCalls('editMessageText').slice(-1)[0].text.endsWith('Отправь задание с картой ещё раз.'));

  // "no card on the phone": the card is dropped and the agent keeps the strict rule
  out = await send({ id: 1 }, { text: '/call +34931234567 оплати бронь без карты по телефону, карта 4111 1111 1111 1111 02/29 cvv 123' });
  assert.ok(!out[0].includes('Карта: ••••') && out[0].includes('• Карта в звонок не передаётся'));
  assert.deepStrictEqual(cardKeys(), [`callcard:1:${paidCall}`]); // only the card of the call still under way
  planned.length = 3;

  // a handover to the owner is visible in the transcript, though nothing was said
  assert.strictEqual(callsLib.formatTranscript([
    { role: 'user', message: 'Amtrak, this is Kim.' },
    { role: 'agent', message: 'One moment please, I am putting Eugene on the line.', tool_calls: [{ tool_name: 'transfer_to_number' }] },
  ]), 'Собеседник: Amtrak, this is Kim.\nБот: One moment please, I am putting Eugene on the line.\n[бот переводит звонок на владельца]');
  assert.ok(callsLib.agentPrompt({ task: 'T' }).includes('transfer_to_number'));
  // a card number said on the call is cut from the transcript; phone numbers stay
  assert.strictEqual(callsLib.formatTranscript([
    { role: 'agent', message: 'The number is four one one one, one one one one, one one one one, one one one one.' },
    { role: 'user', message: 'So 4111 1111 1111 1111, and your phone is two zero two, five zero seven, seven two six six?' },
  ]), 'Бот: The number is [номер карты скрыт].\nСобеседник: So [номер карты скрыт], and your phone is two zero two, five zero seven, seven two six six?');
  assert.deepStrictEqual(callsLib.redactCards('5555 5555 5555 4444\n12/27\n321').card, { number: '5555555555554444', expiry: '12/27', cvv: '321' });
  assert.deepStrictEqual(callsLib.redactCards('тел +34 637 752 493, поезд 12/23 в 8.24, паспорт 60522041W'),
    { text: 'тел +34 637 752 493, поезд 12/23 в 8.24, паспорт 60522041W', found: false, card: null });
  assert.strictEqual(callsLib.redactCards('amex 378282246310005, 04/2028, 1234').text, 'amex [номер карты скрыт], [срок скрыт], [CVV скрыт]');

  // ---------- saved details and saved card: nothing to repeat in a brief ----------
  out = await send({ id: 42 }, { text: '/profile Я: Yevhen' });
  assert.deepStrictEqual(out, ['Только для админа.']);
  out = await send({ id: 1 }, { text: '/profile' });
  assert.ok(out[0].startsWith('Профиль пуст.') && out[0].endsWith('Сохранённой карты нет.'));
  out = await send({ id: 1 }, { text: '/profile карта 4111 1111 1111 1111 02/29' });
  assert.ok(out[0].includes('карту не сохраняю') && !redisKV.callprofile);
  await send({ id: 1 }, { text: '/profile Я: Yevhen Shneyderis, email shneyderis@example.com' });
  out = await send({ id: 1 }, { text: '/profile + Сын: Daniil Shneyderis' });
  assert.strictEqual(redisKV.callprofile, 'Я: Yevhen Shneyderis, email shneyderis@example.com\nСын: Daniil Shneyderis');

  // the planner, the reviewer and the voice agent all get the saved details
  planned = [];
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши сына к терапевту завтра утром' });
  assert.ok(planned[0].system.includes('# Saved details of the person\n') && planned[0].system.includes('Сын: Daniil Shneyderis'));
  assert.ok(!planned[0].system.includes('# Saved payment card') && !out[0].includes('Карта:'));
  await press({ id: 1 }, 'call:go', out[0], tgMessageId);
  let known = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body)
    .conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.ok(known.includes('# Saved details of Eugene') && known.includes('Сын: Daniil Shneyderis'));

  // a card saved in the environment: used for a purchase, shown by its last digits only
  Object.assign(process.env, { CALL_CARD_NUMBER: '5555 5555 5555 4444', CALL_CARD_EXPIRY: '12/27', CALL_CARD_CVV: '321',
    CALL_CARD_NAME: 'YEVHEN SHNEYDERIS', CALL_CARD_BILLING: 'Carrer 1, Barcelona' });
  out = await send({ id: 1 }, { text: '/profile' });
  assert.ok(out[0].endsWith('Сохранённая карта: •••• 4444.') && !out[0].includes('5555'));
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши сына к терапевту завтра утром' });
  assert.ok(!out[0].includes('Карта:')); // nothing to pay: the card stays out
  planned = [];
  out = await send({ id: 1 }, { text: '/call +34931234567 купи сыну абонемент' });
  assert.ok(planned[0].system.includes('# Saved payment card'));
  // the planner is told what is on file with the card, so nobody asks for the cardholder's name
  assert.ok(planned[0].system.includes("On file with it: the number, the expiry date, the security code, the cardholder's name, the billing address."));
  assert.ok(out[0].includes('Карта: •••• 4444, сохранённая (бот продиктует'));
  assert.ok(!calls.some((c) => /5555|12\/27|321/.test(String(c.opts.body))));
  assert.ok(!redisKV[`callcard:1:${tgMessageId}`]); // a saved card is never copied into the store
  await press({ id: 1 }, 'call:go', out[0], tgMessageId);
  known = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body)
    .conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.ok(known.includes('# Payment card\nNumber: 5555 5555 5555 4444\nExpires (month/year): 12/27\nSecurity code: 321\nName on card: YEVHEN SHNEYDERIS\nBilling address: Carrer 1, Barcelona\n'));
  assert.ok(!calls.some((c) => c.url.includes('api.telegram.org') && String(c.opts.body).includes('5555')));
  assert.ok(!redisKV[`callcard:1:conv_${dialed}`]);

  // a card written in the brief wins over the saved one; "без карты" keeps both out
  out = await send({ id: 1 }, { text: '/call +34931234567 купи абонемент, карта 4111 1111 1111 1111 02/29 cvv 123' });
  assert.ok(out[0].includes('Карта: •••• 1111 (бот продиктует'));
  out = await send({ id: 1 }, { text: '/call +34931234567 купи абонемент без карты по телефону' });
  assert.ok(!out[0].includes('Карта: ••••'));
  for (const k of ['CALL_CARD_NUMBER', 'CALL_CARD_EXPIRY', 'CALL_CARD_CVV', 'CALL_CARD_NAME', 'CALL_CARD_BILLING']) delete process.env[k];

  // /card: the card is set from the chat, kept encrypted, and its message is deleted
  out = await send({ id: 42 }, { text: '/card 4111 1111 1111 1111 02/29 123 IVAN IVANOV' });
  assert.deepStrictEqual(out, ['Только для админа.']);
  out = await send({ id: 1 }, { text: '/card' });
  assert.ok(out[0].startsWith('Сохранённой карты нет.'));
  out = await send({ id: 1 }, { text: '/card 4111 1111 1111 1111 02/29 123 IVAN IVANOV\nbilling: Carrer 1, Barcelona' });
  assert.ok(out[0].startsWith('Карта •••• 1111 сохранена (IVAN IVANOV). Сообщение с картой удалил из чата.'));
  assert.strictEqual(tgCalls('deleteMessage').length, 1);
  assert.ok(redisKV.callcardsaved.startsWith('v1:') && !/4111|IVAN/.test(redisKV.callcardsaved));
  assert.ok(!calls.some((c) => c.url.includes('api.telegram.org') && String(c.opts.body).includes('4111')));
  assert.ok(!calls.some((c) => c.url.includes('openai.com')));
  assert.deepStrictEqual(await callsLib.savedCard(),
    { number: '4111111111111111', expiry: '02/29', cvv: '123', name: 'IVAN IVANOV', billing: 'Carrer 1, Barcelona', saved: true });
  out = await send({ id: 1 }, { text: '/card' });
  assert.ok(out[0].startsWith('Сохранённая карта: •••• 1111, IVAN IVANOV. Срок есть, код есть, billing-адрес есть.') && !out[0].includes('4111 1111'));
  // it is used like any saved card
  out = await send({ id: 1 }, { text: '/call +34931234567 купи сыну абонемент' });
  assert.ok(out[0].includes('Карта: •••• 1111, сохранённая'));
  await press({ id: 1 }, 'call:go', out[0], tgMessageId);
  assert.ok(String(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body).includes('Number: 4111 1111 1111 1111\\nExpires (month/year): 02/29\\nSecurity code: 123\\nName on card: IVAN IVANOV\\nBilling address: Carrer 1, Barcelona'));
  // another key (the bot token changed): the stored value is useless, as if nothing were saved
  const realToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = 'other';
  assert.strictEqual(await callsLib.savedCard(), null);
  process.env.TELEGRAM_BOT_TOKEN = realToken;
  // not a card: nothing is saved, the message still goes away
  out = await send({ id: 1 }, { text: '/card моя виза' });
  assert.ok(out[0].startsWith('Не распознал номер карты, ничего не сохранил.') && tgCalls('deleteMessage').length === 1);
  assert.strictEqual((await callsLib.savedCard()).number, '4111111111111111');
  out = await send({ id: 1 }, { text: '/card clear' });
  assert.ok(out[0] === 'Карта стёрта.' && !redisKV.callcardsaved);
  await send({ id: 1 }, { text: '/profile clear' });
  assert.ok(!redisKV.callprofile);

  // ---------- /call by name ----------
  const usedWebSearch = () => calls.some((c) => c.url === 'https://api.openai.com/v1/responses');
  out = await send({ id: 1 }, { text: '/call позвони в ресторан Disfrutar в Барселоне, стол на двоих' });
  assert.ok(usedWebSearch());
  assert.ok(out[0].includes('Номер: +34933486896') && out[0].includes('Номер найден в интернете, проверь: Disfrutar, C/ de Villarroel 163, Barcelona'));
  assert.ok(out[0].includes('Источник: https://example.com/disfrutar'));
  assert.deepStrictEqual(redisHashes.contacts, {}); // nothing is remembered before the call is confirmed

  // confirmed: dials through Twilio when configured so, and remembers the number
  process.env.ELEVENLABS_TELEPHONY = 'twilio';
  await press({ id: 1 }, tgCalls('sendMessage')[0].reply_markup.inline_keyboard[0][0].callback_data, out[0]);
  const byName = calls.filter((c) => c.url.includes('elevenlabs.io'));
  assert.strictEqual(byName[0].url, 'https://api.elevenlabs.io/v1/convai/twilio/outbound-call');
  assert.strictEqual(JSON.parse(byName[0].opts.body).to_number, '+34933486896');
  delete process.env.ELEVENLABS_TELEPHONY;
  assert.strictEqual(JSON.parse(redisHashes.contacts.disfrutar).number, '+34933486896');

  // next time the number comes from the saved contacts, without a web search
  out = await send({ id: 1 }, { text: '/call позвони в Disfrutar, перенеси бронь' });
  assert.ok(!usedWebSearch());
  assert.ok(out[0].includes('Номер: +34933486896 (из базы: Disfrutar)'));

  out = await send({ id: 1 }, { text: '/contacts' });
  assert.deepStrictEqual(out, ['Номера (1):\nDisfrutar — +34933486896 — C/ de Villarroel 163, Barcelona']);
  out = await send({ id: 42 }, { text: '/contacts' });
  assert.deepStrictEqual(out, ['Только для админа.']);
  out = await send({ id: 1 }, { text: '/forget disfrutar' });
  assert.deepStrictEqual(out, ['Забыл: Disfrutar — +34933486896.']);
  out = await send({ id: 1 }, { text: '/contacts' });
  assert.deepStrictEqual(out, ['Пока ничего не запомнил.']);

  // ---------- result webhook ----------
  const { Readable } = require('node:stream');
  const hook = (payload, signature) => {
    calls.length = 0;
    const raw = JSON.stringify(payload);
    const req = Readable.from([Buffer.from(raw)]);
    req.method = 'POST';
    req.headers = { 'elevenlabs-signature': signature === undefined ? callsLib.sign(raw, 'whsec') : signature };
    const r = mockRes();
    return callResult(req, r).then(() => ({ status: r.statusCode, body: r.body, texts: tgCalls('sendMessage').map((m) => m.text) }));
  };
  const done = { type: 'post_call_transcription', event_timestamp: 1, data: {
    agent_id: 'agent_1', conversation_id: 'conv_1', status: 'done',
    transcript: [
      { role: 'agent', message: 'Hola, soy un asistente de IA y llamo de parte de Eugene.' },
      { role: 'user', message: 'Sí, mañana a las 10.' },
    ],
    metadata: { call_duration_secs: 75 },
    conversation_initiation_client_data: { dynamic_variables: {
      tg_chat_id: '1', tg_reply_to: '5', call_number: '+34931234567', call_task: 'Записаться к терапевту.', system__agent_id: 'agent_1',
    } },
  } };

  let hooked = await hook(done, 't=1,v0=' + '0'.repeat(64));
  assert.strictEqual(hooked.status, 401);
  assert.deepStrictEqual(hooked.texts, []);

  hooked = await hook(done);
  assert.strictEqual(hooked.status, 200);
  // one message: the report. The transcript is not poured into the chat, a button sends it as a file
  assert.strictEqual(hooked.texts.length, 1);
  const reportId = tgMessageId;
  const reportText = hooked.texts[0];
  assert.ok(reportText.endsWith('Перезвонить с поправкой: ответь на это сообщение.'));
  assert.ok(hooked.texts[0].startsWith('📞 Звонок на +34931234567 завершён, 1:15.') && hooked.texts[0].includes('Итог: цель достигнута.'));
  assert.deepStrictEqual(tgCalls('sendMessage')[0].reply_markup.inline_keyboard, [[{ text: '📄 Расшифровка файлом', callback_data: 'call:tx:conv_1' }]]);
  assert.strictEqual(tgCalls('sendMessage')[0].chat_id, '1');
  assert.strictEqual(tgCalls('sendMessage')[0].reply_parameters.message_id, 5);
  sentFiles = [];
  await press({ id: 42 }, 'call:tx:conv_1', reportText, reportId);
  assert.strictEqual(sentFiles.length, 0);
  await press({ id: 1 }, 'call:tx:conv_1', reportText, reportId);
  assert.ok(sentFiles.length === 1 && sentFiles[0].name === 'call-34931234567.txt' && sentFiles[0].chat_id === '1');
  assert.ok(sentFiles[0].text.startsWith('Звонок на +34931234567') && sentFiles[0].text.includes('Задание агенту:\nBook a GP appointment for tomorrow morning.'));
  assert.ok(sentFiles[0].text.includes('Расшифровка:\nБот: Hola') && sentFiles[0].text.includes('Собеседник: Sí, mañana a las 10.'));
  assert.strictEqual(tgCalls('editMessageReplyMarkup').length, 0); // the button stays for another time
  await press({ id: 1 }, 'call:tx:conv_none', reportText, reportId);
  assert.strictEqual(sentFiles.length, 1);

  // ElevenLabs retry of the same event is not reported twice
  hooked = await hook(done);
  assert.strictEqual(hooked.body, 'duplicate');
  assert.deepStrictEqual(hooked.texts, []);

  // nobody spoke: no model call, plain note
  hooked = await hook({ ...done, data: { ...done.data, conversation_id: 'conv_unknown', transcript: [done.data.transcript[0]] } });
  assert.ok(hooked.texts[0].includes('Собеседника не было слышно'));
  assert.ok(!calls.some((c) => c.url.includes('chat/completions')));

  // a result without our variables goes to the first admin
  hooked = await hook({ ...done, data: { ...done.data, conversation_id: 'conv_foreign', conversation_initiation_client_data: {} } });
  assert.strictEqual(tgCalls('sendMessage')[0].chat_id, '1');
  assert.ok(hooked.texts[0].startsWith('📞 Звонок завершён, 1:15.'));

  // call never connected
  hooked = await hook({ type: 'call_initiation_failure', event_timestamp: 1, data: { agent_id: 'agent_1', conversation_id: 'conv_busy',
    failure_reason: 'busy', metadata: { type: 'sip', body: { to_number: '+34931234567', sip_status_code: 486, sip_status: 'Busy here' } } } });
  assert.deepStrictEqual(hooked.texts, ['📞 Не дозвонился на +34931234567: занято (SIP 486 Busy here).']);

  // ---------- follow-up call: a reply to the result ----------
  // the log keeps the full task from the start of the call and what the webhook added
  const log = JSON.parse(redisKV['calllog:conv_1']);
  assert.strictEqual(log.task, 'Book a GP appointment for tomorrow morning.');
  assert.ok(log.summary.includes('Запись на завтра') && log.transcript.includes('Собеседник: Sí, mañana a las 10.'));

  planned = [];
  out = await send({ id: 1 }, { text: 'скажи, что в 10 не могу, пусть будет 12:00', reply_to_message: fromBot(reportId, reportText) });
  assert.ok(out[0].startsWith('📞 Позвонить?') && hasPlan());
  // the number is the one that was called, though the reply does not name it
  assert.ok(out[0].includes('Номер: +34931234567') && out[0].includes('Продолжение звонка: conv_1'));
  assert.strictEqual(planned[0].user, 'скажи, что в 10 не могу, пусть будет 12:00');
  assert.ok(planned[0].system.includes('# Earlier calls about the same matter'));
  assert.ok(planned[0].system.includes('Book a GP appointment for tomorrow morning.') && planned[0].system.includes('Собеседник: Sí, mañana a las 10.'));

  // confirmed: the agent knows what was said on the earlier call
  await press({ id: 1 }, 'call:go', out[0], tgMessageId);
  const again = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body);
  assert.strictEqual(again.to_number, '+34931234567');
  const againPrompt = again.conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.ok(againPrompt.includes('# Earlier calls about the same matter') && againPrompt.includes('Собеседник: Sí, mañana a las 10.'));
  // the earlier task and the new words are there verbatim, whatever the planner made of them
  assert.ok(againPrompt.includes('Task given to the assistant:\nBook a GP appointment for tomorrow morning.'));
  assert.ok(againPrompt.includes('# What the person asked, in their own words') && againPrompt.includes('скажи, что в 10 не могу, пусть будет 12:00'));
  const second = JSON.parse(redisKV[`calllog:conv_${dialed}`]);
  assert.ok(second.previous === 'conv_1' && second.brief === 'скажи, что в 10 не могу, пусть будет 12:00');

  // a follow-up of the follow-up still knows the first call
  const secondId = `conv_${dialed}`;
  hooked = await hook({ ...done, data: { ...done.data, conversation_id: secondId } });
  out = await send({ id: 1 }, { text: 'и спроси про парковку', reply_to_message: fromBot(tgMessageId, hooked.texts[0]) });
  assert.ok(out[0].includes(`Продолжение звонка: ${secondId}`));
  await press({ id: 1 }, 'call:go', out[0], tgMessageId);
  const third = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body)
    .conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.ok(third.includes('## Call 1') && third.includes('## The latest call'));
  assert.ok(third.includes('Book a GP appointment for tomorrow morning.') && third.includes('скажи, что в 10 не могу, пусть будет 12:00') && third.includes('и спроси про парковку'));

  // a result from before the log existed: its text becomes the record, and the agent gets it
  const oldResult = '📞 Звонок на +34931234567 завершён, 10:00.\n\nИтог: достигнуто\n- Пассажир: Daniil. Номер бронирования: ACF2CD.';
  out = await send({ id: 1 }, { text: 'закончи бронь', reply_to_message: fromBot(55, oldResult) });
  assert.ok(out[0].includes('Номер: +34931234567') && out[0].includes('Продолжение звонка: m55'));
  await press({ id: 1 }, 'call:go', out[0], tgMessageId);
  const fromOld = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body)
    .conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.ok(fromOld.includes('Пассажир: Daniil. Номер бронирования: ACF2CD.') && fromOld.includes('закончи бронь'));

  // the same with /call as a reply, and by voice
  out = await send({ id: 1 }, { text: '/call перенеси на среду', reply_to_message: fromBot(reportId, reportText) });
  assert.ok(out[0].includes('Продолжение звонка: conv_1'));
  spoken = 'Перенеси на среду.\n';
  out = await send({ id: 1 }, { voice: { file_id: 'v' }, reply_to_message: fromBot(reportId, reportText) });
  assert.ok(out[0] === '🎤 Перенеси на среду.' && out[1].includes('Продолжение звонка: conv_1'));
  spoken = 'Привет, это тест.\n';

  // an ordinary transcribed voice note is not a call: a reply to it is nothing special
  out = await send({ id: 1 }, { text: 'перенеси на среду', reply_to_message: fromBot(5, '🎤 Привет, это тест.') });
  assert.deepStrictEqual(out, ['Пришли голосовое, аудиофайл, видео или картинку с текстом.']);
  // and only the admin can follow up
  out = await send({ id: 42 }, { text: 'перенеси на среду', reply_to_message: fromBot(reportId, reportText) });
  assert.deepStrictEqual(out, ['Пришли голосовое, аудиофайл, видео или картинку с текстом.']);

  // a follow-up that lacks something is asked about first, and the answer keeps the earlier call
  out = await send({ id: 1 }, { text: 'купи ещё билет', reply_to_message: fromBot(reportId, reportText) });
  assert.ok(out[0].startsWith('⚠️ Перед звонком') && out[0].includes('Продолжение звонка: conv_1\nЗадание как есть:\nкупи ещё билет'));
  out = await send({ id: 1 }, { text: 'на 23 декабря', reply_to_message: fromBot(710, out[0]) });
  assert.ok(out[0].startsWith('📞 Позвонить?') && out[0].includes('Продолжение звонка: conv_1'));

  // a call that never connected can be retried by a reply
  const failedId = tgMessageId + 1;
  hooked = await hook({ type: 'call_initiation_failure', event_timestamp: 1, data: { agent_id: 'agent_1', conversation_id: `conv_${dialed}`,
    failure_reason: 'no-answer', metadata: { type: 'sip', body: { to_number: '+34931234567' } } } });
  planned = [];
  out = await send({ id: 1 }, { text: 'попробуй ещё раз', reply_to_message: fromBot(failedId, hooked.texts[0]) });
  assert.ok(out[0].includes('Номер: +34931234567') && out[0].includes(`Продолжение звонка: conv_${dialed}`));
  assert.ok(planned[0].system.includes('Не дозвонился: не ответили.'));

  // ---------- "Перезвонить" under a call that did not connect ----------
  // the call was accepted but never connected: the message about it carries the button
  hooked = await hook({ type: 'call_initiation_failure', event_timestamp: 1, data: { agent_id: 'agent_1', conversation_id: paidCall,
    failure_reason: 'unknown', metadata: { type: 'sip', body: { to_number: '+34931234567', sip_status_code: 403, error_reason: 'Forbidden' } } } });
  const redialMarkup = tgCalls('sendMessage')[0].reply_markup;
  assert.deepStrictEqual(redialMarkup.inline_keyboard[0].map((b) => b.callback_data), [`call:re:${paidCall}`]);
  assert.ok(redisKV[`callcard:1:${paidCall}`]); // a call that did not happen keeps its card for the retry
  await press({ id: 42 }, `call:re:${paidCall}`, hooked.texts[0]);
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  await press({ id: 1 }, `call:re:${paidCall}`, hooked.texts[0]);
  const again2 = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body);
  const again2Prompt = again2.conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.strictEqual(again2.to_number, '+34931234567');
  // the same task, the same words of the owner, the same card
  assert.ok(again2Prompt.includes('Book a GP appointment for tomorrow morning.') && again2Prompt.includes('Поправка: и попроси чек на почту'));
  assert.ok(again2Prompt.includes('Number: 4111 1111 1111 1111'));
  assert.ok(tgCalls('editMessageText').slice(-1)[0].text.endsWith('Звоню ещё раз. Итог и расшифровку пришлю сюда.'));
  assert.ok(!redisKV[`callcard:1:${paidCall}`] && redisKV[`callcard:1:conv_${dialed}`]);
  // when that call takes place, its card is dropped
  await hook({ ...done, data: { ...done.data, conversation_id: `conv_${dialed}` } });
  assert.ok(!redisKV[`callcard:1:conv_${dialed}`]);
  // a call with no record cannot be redialled
  await press({ id: 1 }, 'call:re:conv_nope', '📞 Не дозвонился на +34931234567: занято.');
  assert.ok(!calls.some((c) => c.url.includes('elevenlabs.io')));
  assert.ok(tgCalls('editMessageText').slice(-1)[0].text.includes('Не нашёл данные этого звонка'));

  // ---------- the hidden half of a plan: the script for the agent ----------
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром, сценарий нужен' });
  const scripted = tgMessageId;
  assert.ok(!out[0].includes('Автомату сказать')); // the plan stays short: the script is not in it
  let rows = tgCalls('sendMessage')[0].reply_markup.inline_keyboard;
  assert.deepStrictEqual(rows.map((r) => r.map((b) => b.callback_data)), [['call:go', 'call:no'], ['call:show']]);
  // the hidden half comes as a file: word for word what the agent will get. Looking does not use up the plan
  sentFiles = [];
  await press({ id: 1 }, 'call:show', out[0], scripted);
  assert.ok(sentFiles.length === 1 && sentFiles[0].name === 'agent-instructions.txt');
  assert.ok(sentFiles[0].text.includes('# Script for this call') && sentFiles[0].text.includes('2. Назвать фамилию по буквам.'));
  assert.ok(sentFiles[0].text.includes('# What the person asked, in their own words') && sentFiles[0].text.includes('# Rules'));
  assert.strictEqual(tgCalls('editMessageReplyMarkup').length, 0);
  await press({ id: 1 }, 'call:go', out[0], scripted);
  let scriptedPrompt = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body)
    .conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.ok(scriptedPrompt.includes('# Script for this call') && scriptedPrompt.includes('2. Назвать фамилию по буквам.'));
  // the file showed exactly that
  assert.ok(sentFiles[0].text.endsWith(scriptedPrompt));
  assert.ok(JSON.parse(redisKV[`calllog:conv_${dialed}`]).playbook.startsWith('1. Автомату'));
  // with a card in the plan the file shows where it goes, never the card itself
  out = await send({ id: 1 }, { text: '/call +34931234567 купи абонемент, карта 4111 1111 1111 1111 02/29 cvv 123' });
  sentFiles = [];
  const cardPlanId = tgMessageId;
  await press({ id: 1 }, 'call:show', out[0], cardPlanId);
  assert.ok(sentFiles[0].text.includes('Number: •••• •••• •••• 1111') && !/4111|02\/29/.test(sentFiles[0].text));
  assert.ok(redisKV[`callcard:1:${cardPlanId}`]); // and the card still waits for "Звонить"
  delete redisKV[`callcard:1:${cardPlanId}`];
  // "с нуля" in a brief: the earlier calls to this number are not attached
  planned = [];
  out = await send({ id: 1 }, { text: '/call +34931234567 новая задача: запиши меня к терапевту завтра утром' });
  assert.ok(!planned[0].system.includes('# Earlier calls') && !out[0].includes('Продолжение звонка'));

  // ---------- lessons: what calls teach, and the owner's own rules ----------
  redisHashes.calllessons = {};
  out = await send({ id: 1 }, { text: '/lessons' });
  assert.ok(out[0].startsWith('Уроков пока нет.'));
  // after a call the model writes down what it learned, and the owner is told
  learnAnswer = (now, asked) => ({
    // the reviewer sees the whole chain: the owner's words, the task and the script
    analysis_ru: [asked.includes("Brief, in the person's words:") && asked.includes('Script the assistant had:\n1. Автомату') && asked.includes('The assistant represents: Eugene')
      ? 'Задание: не было данных провожающего, оператор спросил их, агенту нечего было сказать.' : 'нет цепочки'],
    place: [...now.place, 'Автомату сразу говорить «Agent», иначе он задаёт десять вопросов.', 'Перезвонить на 931 234 567 доб. 12'],
    general: [...now.general, 'Имена диктовать по буквам, не дожидаясь просьбы.'],
    planner: [...now.planner, 'Если задание ссылается на «те же данные», а их нет, спросить их у пользователя до звонка.'],
  });
  hooked = await hook({ ...done, data: { ...done.data, conversation_id: `conv_${dialed}` } });
  // the report, then one message with the review of the call and what was written down
  assert.strictEqual(hooked.texts.length, 2);
  assert.ok(hooked.texts[1].startsWith('🔎 Разбор звонка:\n• Задание: не было данных провожающего, оператор спросил их, агенту нечего было сказать.\n\n📓 Запомнил на будущее:\n• Автомату сразу говорить «Agent»'));
  assert.ok(hooked.texts[1].includes('• Имена диктовать по буквам') && hooked.texts[1].includes('• Если задание ссылается на «те же данные»'));
  // a note that carries a phone number is personal data and is not kept
  assert.ok(!hooked.texts[1].includes('931 234 567') && !JSON.stringify(redisHashes.calllessons).includes('931 234 567'));
  // the notebook is kept under the last digits of the number, so any spelling of it finds the notes
  assert.deepStrictEqual(Object.keys(redisHashes.calllessons).sort(), ['931234567', 'general', 'planner']);
  assert.deepStrictEqual((await callsLib.loadLessons('0034 931 234 567')).place, ['Автомату сразу говорить «Agent», иначе он задаёт десять вопросов.']);

  // the owner's own rules: general, and about one number
  out = await send({ id: 42 }, { text: '/lesson всегда проси чек' });
  assert.deepStrictEqual(out, ['Только для админа.']);
  out = await send({ id: 1 }, { text: '/lesson всегда проси чек на почту' });
  assert.ok(out[0].startsWith('Запомнил для всех звонков: всегда проси чек на почту'));
  out = await send({ id: 1 }, { text: '/lesson +34 931 234 567 записываться только к доктору Гарсия' });
  assert.ok(out[0].startsWith('Запомнил для +34931234567: записываться только к доктору Гарсия'));
  out = await send({ id: 1 }, { text: '/lesson план: цены всегда писать с валютой' });
  assert.ok(out[0].startsWith('Запомнил для составления планов: цены всегда писать с валютой'));
  out = await send({ id: 1 }, { text: '/lesson карта 4111 1111 1111 1111' });
  assert.ok(out[0].includes('Урок не сохранил') && !JSON.stringify(redisHashes.calllessons).includes('4111'));
  out = await send({ id: 1 }, { text: '/lessons' });
  assert.strictEqual(out[0], [
    'Для всех звонков:', '1. ★ всегда проси чек на почту', '2. Имена диктовать по буквам, не дожидаясь просьбы.', '',
    'Как составлять план и сценарий:', '3. ★ цены всегда писать с валютой', '4. Если задание ссылается на «те же данные», а их нет, спросить их у пользователя до звонка.', '',
    'Для +34931234567:', '5. ★ записываться только к доктору Гарсия', '6. Автомату сразу говорить «Agent», иначе он задаёт десять вопросов.', '',
    '★ — твои правила. Удалить: /lessons del <номер>. Добавить: /lesson <текст>, для плана: /lesson план: <текст>.'].join('\n'));

  // the next plan and the next agent get them
  planned = [];
  out = await send({ id: 1 }, { text: '/call +34 931 234 567 запиши меня к терапевту на пятницу' });
  assert.ok(planned[0].system.includes('# Lessons from earlier calls') && planned[0].system.includes('- ★ записываться только к доктору Гарсия'));
  assert.ok(planned[0].system.includes('For any call:\n- ★ всегда проси чек на почту'));
  // a fresh brief about a number called in the last days gets those calls by itself:
  // "the same details as before" then has something behind it
  assert.ok(planned[0].system.includes('# Earlier calls to the same number') && planned[0].system.includes('the person did not say whether this brief continues them'));
  assert.ok(planned[0].system.includes('Собеседник: Sí, mañana a las 10.') && /Продолжение звонка: conv_\d+/.test(out[0]));
  // rules for composing plans go to the planner, not to the voice agent
  assert.ok(planned[0].system.includes('For composing the plan and the script:\n- ★ цены всегда писать с валютой'));
  await press({ id: 1 }, 'call:go', out[0], tgMessageId);
  scriptedPrompt = JSON.parse(calls.find((c) => c.url.includes('elevenlabs.io')).opts.body)
    .conversation_initiation_client_data.conversation_config_override.agent.prompt.prompt;
  assert.ok(scriptedPrompt.includes('# Lessons from earlier calls') && scriptedPrompt.includes('- Автомату сразу говорить «Agent»'));
  assert.ok(!scriptedPrompt.includes('цены всегда писать с валютой'));
  // a number the notebook has nothing on gets the general notes only
  planned = [];
  await send({ id: 1 }, { text: '/call +34 600 000 000 спроси, открыты ли они' });
  assert.ok(planned[0].system.includes('- ★ всегда проси чек на почту') && !planned[0].system.includes('Гарсия'));
  assert.ok(!planned[0].system.includes('# Earlier calls')); // nothing was said to that number before

  // the model may rewrite its own notes, but not the owner's rules
  learnAnswer = () => ({ analysis_ru: [], place: ['Запись только по телефону, сайт не работает.'], general: [], planner: [] });
  hooked = await hook({ ...done, data: { ...done.data, conversation_id: `conv_${dialed}` } });
  assert.deepStrictEqual((await callsLib.loadLessons('+34931234567')).place,
    ['★ записываться только к доктору Гарсия', 'Запись только по телефону, сайт не работает.']);
  assert.deepStrictEqual((await callsLib.loadLessons('+34931234567')).general, ['★ всегда проси чек на почту']);
  // nothing new learned: nothing is announced
  learnAnswer = null;
  hooked = await hook({ ...done, data: { ...done.data, conversation_id: 'conv_1' } });
  assert.strictEqual(hooked.texts.length, 0); // conv_1 was reported before: a duplicate
  // several at once, by the numbers the list shows
  out = await send({ id: 1 }, { text: '/lessons del 3, 1 9' });
  assert.strictEqual(out[0], 'Удалил:\n• ★ всегда проси чек на почту\n• ★ записываться только к доктору Гарсия');
  assert.deepStrictEqual((await callsLib.loadLessons('+34931234567')).place, ['Запись только по телефону, сайт не работает.']);
  out = await send({ id: 1 }, { text: '/lessons del 9' });
  assert.ok(out[0].startsWith('Нет уроков с такими номерами.'));
  out = await send({ id: 1 }, { text: '/lessons clear' });
  assert.ok(out[0] === 'Все уроки стёрты.');
  redisHashes.calllessons = {};

  // ---------- the thinking part on Claude, when there is a key for it ----------
  process.env.ANTHROPIC_API_KEY = 'AK';
  claudeAsked = [];
  planned = [];
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром, сценарий нужен' });
  assert.ok(out[0].startsWith('📞 Позвонить?') && out[0].includes('Номер: +34931234567') && !out[0].includes('запасная'));
  // the check and the plan both went to Claude, and its chatter around the JSON did no harm
  assert.strictEqual(claudeAsked.length, 2);
  assert.ok(claudeAsked.every((b) => b.model === 'claude-fable-5-2' && !('temperature' in b) && b.system.endsWith('with no text before or after it.')));
  assert.ok(!calls.some((c) => c.url.includes('openai.com')));
  // Claude does not answer: the same request goes to OpenAI and the call is still planned
  process.env.CALL_CLAUDE_MODEL = 'broken';
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром' });
  assert.ok(out[0].startsWith('📞 Позвонить?') && calls.some((c) => c.url.includes('openai.com')));
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CALL_CLAUDE_MODEL;

  // ---------- the store is down (archived database): calls still work ----------
  redisDown = true;
  // a follow-up then works from the result message alone: number from its first line, summary from its text
  planned = [];
  out = await send({ id: 1 }, { text: 'пусть будет 12:00', reply_to_message: fromBot(reportId, reportText) });
  assert.ok(out[0].includes('Номер: +34931234567') && !out[0].includes('Продолжение звонка: conv'));
  assert.ok(planned[0].user.startsWith('Продолжение звонка на +34931234567.\nЧто было на прошлом звонке:'));
  assert.ok(planned[0].user.includes('Итог: цель достигнута.') && planned[0].user.endsWith('Новое: пусть будет 12:00'));
  out = await send({ id: 1 }, { text: '/call +34931234567 запиши меня к терапевту завтра утром' });
  assert.ok(out[0].includes('Номер: +34931234567') && hasPlan());
  await press({ id: 1 }, 'call:go', out[0]);
  assert.strictEqual(calls.filter((c) => c.url.includes('elevenlabs.io')).length, 1);
  out = await send({ id: 1 }, { text: '/call позвони в ресторан Disfrutar в Барселоне' });
  assert.ok(usedWebSearch() && out[0].includes('Номер: +34933486896'));
  hooked = await hook({ ...done, data: { ...done.data, conversation_id: 'conv_down' } });
  assert.strictEqual(hooked.texts.length, 2);
  redisDown = false;

  // other event types are acknowledged and ignored
  hooked = await hook({ type: 'post_call_audio', data: { conversation_id: 'conv_1' } });
  assert.strictEqual(hooked.body, 'ignored');

  // without the secret nothing is processed
  delete process.env.ELEVENLABS_WEBHOOK_SECRET;
  hooked = await hook(done);
  assert.strictEqual(hooked.status, 503);

  console.log('all tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
