// ElevenLabs post-call webhook: a call started with /call has ended (or never connected).
// Sends the outcome and the transcript to the Telegram chat that asked for the call.
//
// Set it up in ElevenLabs: Agents -> Settings -> Post-call webhook,
// URL https://<project>.vercel.app/api/call-result, events "transcript" and "call initiation failure".
// Put the webhook secret into ELEVENLABS_WEBHOOK_SECRET.

const bot = require('./telegram');
const calls = require('../lib/calls');

// The signature covers the exact bytes ElevenLabs sent, so the parsed req.body is not enough.
// Vercel has already consumed the stream to fill req.body, but replays it to 'data'/'end' listeners.
function readRawBody(req) {
  if (typeof req.rawBody === 'string' || Buffer.isBuffer(req.rawBody)) return Promise.resolve(String(req.rawBody));
  if (typeof req.on !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve(chunks.length ? Buffer.concat(chunks).toString('utf8') : null), 5000);
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', () => { clearTimeout(timer); resolve(null); });
  });
}

function duration(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Where to send the result: the chat that travelled with the call, else the first admin.
// A failure event carries no such variables, so it always goes to the first admin.
function destination(data) {
  const context = calls.callContext(data);
  if (context) return context;
  const chatId = bot.idList('ADMIN_USER_IDS')[0];
  return chatId ? { chatId } : null;
}

// Keeps what a follow-up call needs and ties the bot's messages to the call,
// so that a reply to any of them can start that follow-up. Best effort.
// Keeps what a follow-up call needs. Best effort; returns whether the record is really there.
async function remember(data, to, fields) {
  const id = data.conversation_id;
  const old = (await calls.loadCallLog(id)) || {};
  await calls.saveCallLog(id, {
    // The task saved when the call started is complete; the one echoed by ElevenLabs is cut.
    number: old.number || to.number || '',
    task: old.task || to.task || '',
    language: old.language || to.language || '',
    ...fields,
  });
  return Boolean(await calls.loadCallLog(id));
}

// Ties the bot's messages to the call, so that a reply to any of them can start a follow-up.
async function link(data, to, messages) {
  for (const m of messages) {
    if (m && m.message_id) await calls.linkMessage(to.chatId, m.message_id, data.conversation_id);
  }
}

// One tap dials the same call again from its record (see redial in telegram.js).
function redialButton(data) {
  const id = data.conversation_id;
  if (!id || !/^[\w-]{1,48}$/.test(id)) return undefined;
  return { inline_keyboard: [[{ text: '🔁 Перезвонить', callback_data: `call:re:${id}` }]] };
}

// The transcript is not poured into the chat: a button sends it as a file (see "tx" in telegram.js).
function transcriptButton(data) {
  return { text: '📄 Расшифровка файлом', callback_data: `call:tx:${data.conversation_id}` };
}

// Sends a long text, with buttons under its last part.
async function sendWithButtons(chatId, text, replyTo, markup) {
  const parts = bot.chunk(text);
  const sent = [];
  for (let i = 0; i < parts.length; i++) {
    sent.push(await bot.sendText(chatId, parts[i], i === 0 ? replyTo : undefined, i === parts.length - 1 ? markup : undefined));
  }
  return sent;
}

async function onTranscript(data) {
  const to = destination(data);
  if (!to) return;
  const meta = data.metadata || {};
  const head = `📞 Звонок${to.number ? ` на ${to.number}` : ''} завершён, ${duration(meta.call_duration_secs)}.`;
  const text = calls.formatTranscript(data.transcript);
  const buttonId = /^[\w-]{1,48}$/.test(data.conversation_id || '');
  if (!calls.heardAnyone(data.transcript)) {
    const note = 'Собеседника не было слышно: возможно, автоответчик, меню или трубку сразу положили.';
    const kept = await remember(data, to, { summary: note, transcript: text });
    const rows = [
      ...(redialButton(data) ? redialButton(data).inline_keyboard : []),
      ...(kept && text && buttonId ? [[transcriptButton(data)]] : []),
    ];
    const first = await bot.sendText(to.chatId, `${head}\n${note}`, to.replyTo, rows.length ? { inline_keyboard: rows } : undefined);
    const rest = text && !kept ? await bot.sendLong(to.chatId, `🎤 ${text}`, to.replyTo) : [];
    await link(data, to, [first, rest[0]]);
    return;
  }
  // The call took place: a card kept for a retry is not needed any more.
  await calls.takeCard(to.chatId, data.conversation_id);
  // The goal for the report is the full task saved at the start; the one echoed by ElevenLabs is cut.
  const started = (await calls.loadCallLog(data.conversation_id)) || {};
  const task = started.task || to.task;
  const number = started.number || to.number;
  // The report for the owner and the review that feeds the notebook are written side by side.
  const [summary, review] = await Promise.all([
    calls.report(bot.chat, task, text),
    calls.learn(bot.chat, {
      number, task, brief: started.brief, playbook: started.playbook, transcript: text, ended: meta.termination_reason,
      card: started.cardLast4 ? (started.cardSaved ? 'saved' : 'brief') : '',
    })
      .catch((e) => { console.error('learn failed', e); return { analysis: [], fresh: [] }; }),
  ]);
  const kept = await remember(data, to, { summary, transcript: text });
  await calls.markRecent(number, data.conversation_id);
  const report = `${head}\n\n${summary}\n\nПерезвонить с поправкой: ответь на это сообщение.`;
  let messages;
  if (kept && buttonId) {
    messages = await sendWithButtons(to.chatId, report, to.replyTo, { inline_keyboard: [[transcriptButton(data)]] });
  } else {
    // Nowhere to keep the transcript for the button: it goes into the chat as before.
    messages = [...await bot.sendLong(to.chatId, report, to.replyTo), ...await bot.sendLong(to.chatId, `🎤 ${text}`, to.replyTo)];
  }
  await link(data, to, messages);
  const debrief = [
    review.analysis.length ? `🔎 Разбор звонка:\n${review.analysis.map((n) => `• ${n}`).join('\n')}` : '',
    review.fresh.length ? `📓 Запомнил на будущее:\n${review.fresh.map((n) => `• ${n}`).join('\n')}\n\nВсе уроки: /lessons. Лишний можно удалить, своё правило добавить: /lesson <текст>.` : '',
  ].filter(Boolean).join('\n\n');
  if (debrief) await bot.sendLong(to.chatId, debrief, to.replyTo);
}

async function onFailure(data) {
  const to = destination(data);
  if (!to) return;
  const number = to.number || ((data.metadata || {}).body || {}).to_number || '';
  const reason = calls.failureText(data);
  const sent = await bot.sendText(to.chatId, `📞 Не дозвонился${number ? ` на ${number}` : ''}: ${reason}.`, to.replyTo, redialButton(data));
  await remember(data, { ...to, number }, { summary: `Не дозвонился: ${reason}.` });
  await link(data, to, [sent]);
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(200).send('ok');

  const secret = (process.env.ELEVENLABS_WEBHOOK_SECRET || '').trim();
  if (!secret) {
    console.error('call-result: ELEVENLABS_WEBHOOK_SECRET is not set');
    return res.status(503).send('not configured');
  }
  const raw = await readRawBody(req);
  if (!calls.verifySignature(raw, req.headers['elevenlabs-signature'], secret)) {
    return res.status(401).send('bad signature');
  }

  let event;
  try { event = JSON.parse(raw); } catch (_) { return res.status(400).send('bad json'); }
  const data = event.data || {};
  const handle = { post_call_transcription: onTranscript, call_initiation_failure: onFailure }[event.type];
  if (!handle || !data.conversation_id) return res.status(200).send('ignored');

  // ElevenLabs retries a delivery that was not answered with 200: report each call once.
  const key = `${event.type}:${data.conversation_id}`;
  if (!(await calls.claimEvent(key))) return res.status(200).send('duplicate');
  try {
    await handle(data);
  } catch (e) {
    console.error('call-result failed', e);
    await calls.releaseEvent(key);
    return res.status(500).send('error'); // 5xx makes ElevenLabs retry
  }
  return res.status(200).send('ok');
}

module.exports = handler;
module.exports.readRawBody = readRawBody;
