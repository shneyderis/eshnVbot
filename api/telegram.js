// Telegram webhook: receives a voice/audio message (e.g. forwarded from WhatsApp),
// transcribes it with OpenAI and replies with the text.
//
// Env vars (Vercel → Settings → Environment Variables):
//   TELEGRAM_BOT_TOKEN       token from @BotFather (required)
//   OPENAI_API_KEY           OpenAI API key (required)
//   TELEGRAM_WEBHOOK_SECRET  any random string; must match the one passed to setWebhook (recommended)
//   ADMIN_USER_IDS           comma-separated Telegram user ids of admins (always allowed; can run /users, /ban, /unban)
//   ALLOWED_USER_IDS         comma-separated Telegram user ids always allowed (optional static list)
//   JOIN_PASSWORD            code word for self-registration via "/join <word>" (needs Redis, see lib/store.js)
//   KV_REST_API_URL / KV_REST_API_TOKEN   Upstash Redis (added automatically by Vercel Marketplace)
//   TRANSCRIBE_MODEL         default "gpt-4o-transcribe" (alternative: "whisper-1")
//   TRANSCRIBE_LANGUAGE      optional ISO-639-1 hint ("ru", "uk", "en"); default: auto-detect
//   TRANSLATE_TO             optional target language ("ru", "Russian", "en"...); when set, every
//                            transcript is followed by a translation (skipped if already in that language)
//   TRANSLATE_MODEL          default "gpt-4o-mini" (also used for summaries and reading text from images)
//   SUMMARY                  "1" to follow every transcript with a short summary
//   SUMMARY_MIN_CHARS        only summarize transcripts longer than this (default 300)
//
// Commands: /start, /help, /join <word>; as a reply to a bot message: /tr <lang> translates it, /sum summarizes it.
// Admin: /users, /ban <id>, /unban <id>, /call <brief> (outbound phone call by an AI agent, see lib/calls.js),
// /contacts, /forget <name> (phone numbers remembered by /call).
//
// Access rule: if no ADMIN_USER_IDS, ALLOWED_USER_IDS and no Redis are configured, everyone is allowed.
// Otherwise a user must be an admin, in ALLOWED_USER_IDS, or registered via /join (and not banned).

const store = require('../lib/store');
const calls = require('../lib/calls');

const TG_API = 'https://api.telegram.org';
const OPENAI_API = 'https://api.openai.com/v1/audio/transcriptions';
const OPENAI_CHAT_API = 'https://api.openai.com/v1/chat/completions';
// Short codes and Russian names -> full English language names (models handle those reliably).
const LANG_NAMES = {
  ru: 'Russian', рус: 'Russian', русский: 'Russian',
  en: 'English', англ: 'English', английский: 'English',
  uk: 'Ukrainian', ua: 'Ukrainian', укр: 'Ukrainian', украинский: 'Ukrainian', українська: 'Ukrainian',
  he: 'Hebrew', iw: 'Hebrew', иврит: 'Hebrew',
  de: 'German', немецкий: 'German',
  fr: 'French', французский: 'French',
  es: 'Spanish', испанский: 'Spanish',
  it: 'Italian', итальянский: 'Italian',
  pt: 'Portuguese', португальский: 'Portuguese',
  pl: 'Polish', польский: 'Polish',
  tr: 'Turkish', турецкий: 'Turkish',
  ar: 'Arabic', арабский: 'Arabic',
  zh: 'Chinese', китайский: 'Chinese',
  ja: 'Japanese', японский: 'Japanese',
  ko: 'Korean', корейский: 'Korean',
  ka: 'Georgian', грузинский: 'Georgian',
  hy: 'Armenian', армянский: 'Armenian',
  kk: 'Kazakh', казахский: 'Kazakh',
  ro: 'Romanian', румынский: 'Romanian', md: 'Romanian', молдавский: 'Romanian',
  nl: 'Dutch', голландский: 'Dutch',
  cs: 'Czech', чешский: 'Czech',
  el: 'Greek', греческий: 'Greek',
  hi: 'Hindi', хинди: 'Hindi',
};

function langName(input) {
  const key = String(input || '').trim().toLowerCase().replace(/\.$/, '');
  return LANG_NAMES[key] || String(input).trim();
}
const TG_MAX_MESSAGE = 4096;
// Extensions accepted by the OpenAI transcription endpoint.
const OPENAI_EXTS = new Set(['flac', 'm4a', 'mp3', 'mp4', 'mpeg', 'mpga', 'oga', 'ogg', 'wav', 'webm']);
const EXT_ALIASES = { opus: 'ogg', aac: 'm4a', caf: 'm4a', amr: 'ogg', '3gp': 'mp4', mov: 'mp4' };

function tg(method, body) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  return fetch(`${TG_API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || r.status}`);
    return data.result;
  });
}

// Sends text as a .txt document: a long transcript is easier to keep and read as a file.
async function sendFile(chatId, filename, text, replyTo, caption) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption.slice(0, 1000));
  if (replyTo) form.append('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  form.append('document', new Blob([text], { type: 'text/plain; charset=utf-8' }), filename);
  const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendDocument`, { method: 'POST', body: form });
  const data = await r.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram sendDocument: ${data.description || r.status}`);
  return data.result;
}

function sendText(chatId, text, replyTo, markup) {
  return tg('sendMessage', {
    chat_id: chatId,
    text,
    reply_parameters: replyTo ? { message_id: replyTo, allow_sending_without_reply: true } : undefined,
    reply_markup: markup,
  });
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const NO_TEXT = 'NO_TEXT';

// Pick the image attachment from a Telegram message, if any (largest photo size).
function pickImage(msg) {
  if (msg.photo && msg.photo.length) {
    const best = msg.photo[msg.photo.length - 1];
    return { fileId: best.file_id, mime: 'image/jpeg' };
  }
  if (msg.document) {
    const d = msg.document;
    const mime = d.mime_type || '';
    if (mime.startsWith('image/') || IMAGE_EXTS.has(extOf(d.file_name || ''))) {
      return { fileId: d.file_id, mime: mime || 'image/jpeg' };
    }
  }
  return null;
}

// Pick the audio-bearing attachment from a Telegram message, if any.
function pickFile(msg) {
  if (msg.voice) return { fileId: msg.voice.file_id, name: 'voice.ogg', mime: msg.voice.mime_type };
  if (msg.audio) return { fileId: msg.audio.file_id, name: msg.audio.file_name || 'audio.mp3', mime: msg.audio.mime_type };
  if (msg.video_note) return { fileId: msg.video_note.file_id, name: 'note.mp4', mime: 'video/mp4' };
  if (msg.video) return { fileId: msg.video.file_id, name: msg.video.file_name || 'video.mp4', mime: msg.video.mime_type || 'video/mp4' };
  if (msg.document) {
    const d = msg.document;
    const mime = d.mime_type || '';
    const ext = extOf(d.file_name || '');
    if (mime.startsWith('audio/') || mime.startsWith('video/') || OPENAI_EXTS.has(ext) || ext in EXT_ALIASES) {
      return { fileId: d.file_id, name: d.file_name || 'file.ogg', mime };
    }
  }
  return null;
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name);
  return m ? m[1].toLowerCase() : '';
}

// Name the upload so OpenAI accepts it (it validates by extension).
function uploadName(name, telegramPath) {
  let ext = extOf(name) || extOf(telegramPath || '');
  ext = EXT_ALIASES[ext] || ext;
  if (!OPENAI_EXTS.has(ext)) ext = 'ogg';
  return `audio.${ext}`;
}

function chunk(text, size = TG_MAX_MESSAGE) {
  const parts = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = rest.lastIndexOf(' ', size);
    if (cut < size / 2) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

const HELP = [
  'Что умею:',
  '• Перешли голосовое, аудио, видео или картинку с текстом — верну текст.',
  '  Из видео распознаётся речь, не надписи на экране.',
  '  Из WhatsApp: зажать сообщение → Переслать → Поделиться → Telegram → этот чат.',
  '',
  'Команды (ответом на сообщение бота: свайп влево или зажать → Ответить):',
  '/tr <язык> — перевести. Например: /tr en, /tr ru, /tr Spanish',
  '/sum — короткий пересказ без воды',
  '',
  '/join <кодовое слово> — получить доступ',
  '/help — эта подсказка',
].join('\n');

const ADMIN_HELP = [
  '',
  'Админ:',
  '/users — кто зарегистрирован',
  '/ban <id> — удалить и заблокировать',
  '/unban <id> — разблокировать',
  '/call <задание> — позвонить за меня. Можно без команды: текстом или голосовым, которое начинается со слова «позвони».',
  '  Если в задании не хватает важного (например, даты), сначала спрошу. Ответ на итог звонка — перезвон с поправкой.',
  '  С номером: /call +34931234567 запиши меня к терапевту на следующую неделю, утром',
  '  По названию: /call позвони в ресторан Disfrutar в Барселоне, стол на двоих в пятницу в 21:00',
  '/profile — мои данные для звонков (имена, телефоны, адреса), чтобы не писать их каждый раз',
  '/card — карта для оплаты в звонках: сохранить, сменить, стереть',
  '/lessons — чему бот научился на звонках; /lesson <текст> — добавить своё правило; /lessons del <номер> — удалить',
  '/contacts — номера, которые бот запомнил',
  '/forget <название> — забыть номер',
].join('\n');

const COMMANDS = [
  { command: 'help', description: 'Что умею и команды' },
  { command: 'tr', description: 'Перевести (ответом на сообщение): /tr en' },
  { command: 'sum', description: 'Короткий пересказ (ответом на сообщение)' },
  { command: 'join', description: 'Получить доступ: /join кодовое слово' },
];

const ADMIN_COMMANDS = [
  { command: 'call', description: 'Позвонить за меня: /call номер или название и задание' },
  { command: 'profile', description: 'Мои данные для звонков, чтобы не писать их каждый раз' },
  { command: 'card', description: 'Карта для оплаты в звонках: сохранить, сменить, стереть' },
  { command: 'lessons', description: 'Чему бот научился на звонках; /lesson текст — добавить своё правило' },
  { command: 'contacts', description: 'Номера, которые бот запомнил' },
  { command: 'forget', description: 'Забыть номер: /forget название' },
  { command: 'users', description: 'Кто добавлен через /join' },
];

// Command menu shown by Telegram under the "/" button. Best effort, ignored on failure.
// An admin gets the admin commands on top, in his own chat with the bot only.
function registerCommands(userId) {
  const jobs = [tg('setMyCommands', { commands: COMMANDS }).catch(() => {})];
  if (isAdmin(userId)) {
    jobs.push(tg('setMyCommands', {
      commands: [...ADMIN_COMMANDS, ...COMMANDS],
      scope: { type: 'chat', chat_id: userId },
    }).catch(() => {}));
  }
  return Promise.all(jobs);
}

function idList(name) {
  return (process.env[name] || '').split(/[,\s]+/).filter(Boolean);
}

function isAdmin(userId) {
  return idList('ADMIN_USER_IDS').includes(String(userId));
}

async function isAllowed(userId) {
  const admins = idList('ADMIN_USER_IDS');
  const allowed = idList('ALLOWED_USER_IDS');
  const id = String(userId);
  if (admins.includes(id) || allowed.includes(id)) return true;
  if (!admins.length && !allowed.length && !store.isConfigured()) return true; // fully open bot
  if (!store.isConfigured()) return false;
  return (await store.isMember(id)) && !(await store.isBanned(id));
}

function displayName(from) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ');
  return from.username ? `${name} (@${from.username})` : name || String(from.id);
}

async function handleJoin(msg, word) {
  const chatId = msg.chat.id;
  const id = String(msg.from.id);
  const password = (process.env.JOIN_PASSWORD || '').trim();
  if (!password || !store.isConfigured()) {
    await sendText(chatId, 'Регистрация по кодовому слову не настроена.');
    return;
  }
  if (await store.isBanned(id)) {
    await sendText(chatId, 'Доступ закрыт.');
    return;
  }
  if (word.trim() !== password) {
    await sendText(chatId, 'Неверное кодовое слово.');
    return;
  }
  await store.addMember(id, { name: displayName(msg.from) });
  await sendText(chatId, 'Доступ открыт. Присылай голосовые.');
}

async function handleAdmin(msg, cmd, arg) {
  const chatId = msg.chat.id;
  if (!store.isConfigured()) {
    await sendText(chatId, 'Хранилище не настроено.');
    return;
  }
  if (cmd === 'users') {
    const users = await store.listMembers();
    if (!users.length) {
      await sendText(chatId, 'Пока никто не зарегистрирован.');
      return;
    }
    const lines = users.map((u) => `${u.id} — ${u.name || ''} — ${String(u.joined || '').slice(0, 10)}`);
    await sendLong(chatId, `Пользователи (${users.length}):\n${lines.join('\n')}`);
    return;
  }
  const id = (arg || '').trim();
  if (!/^\d+$/.test(id)) {
    await sendText(chatId, `Использование: /${cmd} <id>`);
    return;
  }
  if (cmd === 'ban') {
    await store.ban(id);
    await sendText(chatId, `${id} удалён и заблокирован.`);
  } else {
    await store.unban(id);
    await sendText(chatId, `${id} разблокирован. Для доступа ему нужно снова /join.`);
  }
}

const CALL_USAGE = [
  'Напиши задание с номером или названием места:',
  '/call +34931234567 запиши меня к терапевту на следующую неделю, утром',
  '/call позвони в ресторан Disfrutar в Барселоне, стол на двоих в пятницу в 21:00',
  '',
  'Или без команды: напиши или наговори сообщение, которое начинается со слова «позвони».',
  'Или ответь командой /call на сообщение с заданием.',
  '',
  'Перезвонить с поправкой: ответь текстом или голосом на итог звонка.',
].join('\n');

const CARD_NOTE = 'Карта в звонок не передаётся: бот попросит прислать ссылку или форму оплаты на почту.';
const CARD_GONE = 'Данные карты уже стёрты: они хранятся час и только до звонка. Отправь задание с картой ещё раз.';

// Checks the brief, then either asks what is missing or shows the plan with the confirm button.
// Nothing is dialed here. `previous` is the earlier call when this one is a follow-up.
async function proposeCall(msg, rawBrief, previous, options = {}) {
  const chatId = msg.chat.id;
  // Card details stop here: the planner model and the chat never get them. Only the voice agent
  // does, after the tap on "Звонить". Until then the card waits in the store (see calls.saveCard).
  const redacted = calls.redactCards(rawBrief);
  let card = redacted.card || options.card || null;
  let brief = redacted.text;
  if (card && !brief.includes(calls.CARD_HIDDEN)) brief += `\nКарта для оплаты: ${calls.CARD_HIDDEN}`;
  // What the owner saved once: details (/profile) and a card (Vercel environment).
  const saved = card ? null : await calls.savedCard();
  // A fresh brief about a number called in the last days gets those calls as context by itself,
  // so that "the same details as before" has something behind it. The planner decides whether
  // the brief continues them.
  // "с нуля" / "новая задача" in the brief: start clean, attach nothing.
  const fresh = options.fresh || /(?:^|[\s,.;:(])(?:с нуля|без истории|новая задача)(?=$|[\s,.;:)!])/i.test(brief);
  if (!previous && !fresh) previous = await calls.recentCall(calls.numberIn(brief));
  // What earlier calls taught: about this number, if the brief or the earlier call names it, and in general.
  const lessons = await calls.loadLessons((previous && previous.number) || calls.numberIn(brief));
  const known = { profile: await calls.loadProfile(), hasSavedCard: Boolean(saved), savedCard: saved, lessons };
  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  const [review, planned] = await Promise.all([
    // A failed check must not stop a call: the plan is still shown and confirmed by hand.
    calls.reviewBrief(chat, brief, previous, known).catch((e) => {
      console.error('reviewBrief failed', e);
      return { blockers: [], warnings: [] };
    }),
    calls.planCall(chat, brief, previous, known),
  ]);
  if (saved && planned.useSavedCard) card = saved;
  const reply = { message_id: msg.message_id, allow_sending_without_reply: true };
  const previousId = (previous && previous.conversationId) || '';

  if (review.blockers.length && !options.asIs) {
    // The brief is kept in this message: the answer to it is merged with calls.parseQuestion().
    const asked = await tg('sendMessage', {
      chat_id: chatId,
      text: calls.questionMessage(review, brief, previousId).slice(0, 4000),
      reply_parameters: reply,
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[
        { text: 'Показать план как есть', callback_data: 'call:asis' },
        { text: '❌ Отмена', callback_data: 'call:no' },
      ]] },
    });
    if (card && !card.saved) await calls.saveCard(chatId, asked && asked.message_id, card);
    return;
  }

  let plan = planned;
  // A follow-up goes to the number that was called, whatever the planner made of the reply.
  if (previous && previous.number) plan = { ...plan, number: previous.number, numberSource: 'brief' };
  // The reply is written in the owner's language, not the callee's: keep the language that was spoken.
  if (previous && previous.language) {
    plan = { ...plan, language: previous.language, languageRu: previous.languageRu || plan.languageRu };
  }
  plan = await calls.resolveNumber(plan, brief);
  if (!plan.number) {
    const what = plan.placeName ? `Не нашёл номер для «${plan.placeName}».` : 'Не нашёл номер.';
    await sendText(chatId, `${what} Укажи его в международном формате, например +34931234567.`, msg.message_id);
    return;
  }
  if (!plan.task) {
    await sendText(chatId, 'Не понял, что нужно сказать. Опиши задание подробнее.', msg.message_id);
    return;
  }
  plan.previous = previousId;
  const useCard = Boolean(card) && plan.cardAllowed !== false;
  plan.cardLast4 = useCard ? card.number.slice(-4) : '';
  plan.cardSaved = useCard && Boolean(card.saved);
  plan.warnings = [
    ...(plan.weakModel ? ['План составила запасная, слабая модель: основная не ответила. Проверь его внимательнее.'] : []),
    ...(card && !useCard ? [CARD_NOTE] : []),
    ...(options.asIs ? review.blockers.map((q) => `Не уточнено: ${q}`) : []),
    ...review.warnings,
  ];
  // The plan is kept in this message: the button handler reads it back with calls.parsePlan().
  const shown = await tg('sendMessage', {
    chat_id: chatId,
    text: calls.planSummary(plan).slice(0, 4000),
    reply_parameters: reply,
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [
      [{ text: '✅ Звонить', callback_data: 'call:go' }, { text: '❌ Отмена', callback_data: 'call:no' }],
      // the hidden half of the plan: the script the voice agent will follow
      [{ text: '🔍 Что получит агент', callback_data: 'call:show' }],
    ] },
  });
  await calls.savePlaybook(chatId, shown && shown.message_id, plan.playbook);
  // A saved card stays where it is; a card from the brief waits in the store for the tap.
  if (useCard && !card.saved) await calls.saveCard(chatId, shown && shown.message_id, card);
  await calls.saveBrief(chatId, shown && shown.message_id, brief);
}

// Which of the bot's call messages this message replies to: 'question', 'plan', 'result' or ''.
async function callReplyKind(msg) {
  const replied = msg.reply_to_message;
  if (!replied || !replied.text || !(replied.from && replied.from.is_bot)) return '';
  const kind = calls.replyKind(replied.text);
  if (kind) return kind;
  // The transcript of a call looks like any transcribed voice note; the store knows it is a call.
  if (replied.text.startsWith('🎤') && (await calls.linkedCall(msg.chat.id, replied.message_id))) return 'result';
  return '';
}

// Without the call log the result message is all that is known about the earlier call:
// its text goes into the brief, so it also survives a question round.
function followUpBrief(previous, text) {
  return [
    `Продолжение звонка${previous.number ? ` на ${previous.number}` : ''}.`,
    previous.summary ? `Что было на прошлом звонке:\n${previous.summary.slice(0, 1500)}` : '',
    `Новое: ${text}`,
  ].filter(Boolean).join('\n');
}

// A reply (text or voice) to one of the bot's call messages:
// - to a question: the answer is added to the brief and the check runs again;
// - to a plan: the plan is redone with the correction;
// - to a result: a follow-up call that knows what happened on the earlier one.
async function handleCallReply(msg, text, kind) {
  const chatId = msg.chat.id;
  const missing = calls.missingConfig();
  if (missing.length) {
    await sendText(chatId, `Звонки не настроены. Не хватает: ${missing.join(', ')}.`);
    return;
  }
  const replied = msg.reply_to_message;
  // The old question or plan is replaced by a new one: its buttons go away.
  const retire = () => tg('editMessageReplyMarkup', {
    chat_id: chatId, message_id: replied.message_id, reply_markup: { inline_keyboard: [] },
  }).catch(() => {});

  if (kind === 'question') {
    const asked = calls.parseQuestion(replied.text);
    if (!asked) {
      await sendText(chatId, 'Не смог прочитать задание. Отправь /call ещё раз.', msg.message_id);
      return;
    }
    await retire();
    const previous = await calls.loadCallChain(asked.previousId);
    const card = await calls.takeCard(chatId, replied.message_id);
    await proposeCall(msg, `${asked.brief}\n\nУточнение: ${text}`, previous, { card });
    return;
  }
  if (kind === 'plan') {
    const plan = calls.parsePlan(replied.text);
    if (!plan) {
      await sendText(chatId, 'Не смог прочитать план. Отправь /call ещё раз.', msg.message_id);
      return;
    }
    await retire();
    const previous = await calls.loadCallChain(plan.previous);
    // The owner's own words when they are still known; otherwise the plan's task stands in for them.
    const original = await calls.loadBrief(chatId, replied.message_id);
    const brief = [
      ...(original ? [original] : [`Позвонить на ${plan.number}${plan.callee ? ` (${plan.callee})` : ''}.`, plan.task]),
      '',
      `Поправка: ${text}`,
    ].join('\n');
    await proposeCall(msg, brief, previous, { card: await calls.takeCard(chatId, replied.message_id) });
    return;
  }
  const previous = await calls.previousFromResult(chatId, replied);
  if (previous.conversationId) await proposeCall(msg, text, previous);
  else await proposeCall(msg, followUpBrief(previous, text), previous.number ? { number: previous.number } : null);
}

// "/call <brief>": check and plan the call, then ask for confirmation.
async function handleCall(msg, arg) {
  const chatId = msg.chat.id;
  const missing = calls.missingConfig();
  if (missing.length) {
    await sendText(chatId, `Звонки не настроены. Не хватает: ${missing.join(', ')}.`);
    return;
  }
  // "/call <correction>" as a reply to a call message works like a plain reply to it.
  const kind = arg.trim() ? await callReplyKind(msg) : '';
  if (kind) {
    await handleCallReply(msg, arg.trim(), kind);
    return;
  }
  const replied = msg.reply_to_message && msg.reply_to_message.text;
  const brief = [arg.trim(), replied ? stripPrefix(replied) : ''].filter(Boolean).join('\n');
  if (!brief) {
    await sendText(chatId, CALL_USAGE);
    return;
  }
  await proposeCall(msg, brief, null);
}

// A voice note the admin records himself and starts with "позвони…" is a call brief: no /call needed.
// A forwarded voice note never is: those are other people's words ("позвони мне завтра").
const CALL_TRIGGER = /^[\s"«„“]*(?:позвон|набер|подзвон|зателефон|call(?!\p{L}))/iu;

function isCallBrief(msg, text) {
  const own = (msg.voice || msg.video_note) && !msg.forward_origin && !msg.forward_date;
  return Boolean(own) && isAdmin(msg.from && msg.from.id) && CALL_TRIGGER.test(text) && !calls.missingConfig().length;
}

// Taps on the "Звонить / Отмена" buttons under a call plan.
const FAILED_NOTE = 'Не удалось начать звонок:';
const retryButtons = (data) => ({ inline_keyboard: [[
  { text: '🔁 Перезвонить', callback_data: data },
  { text: '❌ Отмена', callback_data: 'call:no' },
]] });

// Dials a plan that is complete (number, task, card and context already in it) and reports
// on the message with the button. A call that did not start keeps its card and gets a
// "Перезвонить" button, so one tap tries again.
async function dial(plan, chatId, message, finish, retryData) {
  const replyTo = message.reply_to_message && message.reply_to_message.message_id;
  const keepCard = plan.card && !plan.card.saved ? plan.card : null;
  // The buttons are gone by now (that is the lock), and ElevenLabs answers only when the other
  // side picks up or the attempt fails: without this line the plan would look dead while it rings.
  await finish('⏳ Набираю номер…');
  try {
    const conversationId = await calls.startCall(plan, { chatId, replyTo });
    // If the call does not connect, the same card is needed for the retry (see redial).
    await calls.saveCard(chatId, conversationId, keepCard);
    await finish(retryData.startsWith('call:re') ? 'Звоню ещё раз. Итог и расшифровку пришлю сюда.' : 'Звоню. Итог и расшифровку пришлю сюда.');
  } catch (e) {
    console.error('startCall failed', e);
    await calls.saveCard(chatId, retryData.startsWith('call:re:') ? retryData.slice(8) : message.message_id, keepCard);
    await finish(`${FAILED_NOTE} ${e.message}`, retryButtons(retryData));
  }
}

// "Перезвонить" under a call that did not connect: the same call again, from its record.
async function redial(conversationId, chatId, message, answer, finish) {
  const log = await calls.loadCallLog(conversationId);
  if (!log || !log.number || !log.task) {
    await answer('Нет данных звонка.');
    await finish('Не нашёл данные этого звонка: они хранятся 30 дней и только при настроенном хранилище. Отправь задание заново.');
    return;
  }
  const plan = { ...log, previous: log.previous || '' };
  if (plan.cardLast4) {
    plan.card = plan.cardSaved ? await calls.savedCard() : await calls.takeCard(chatId, conversationId);
    if (!plan.card || plan.card.number.slice(-4) !== plan.cardLast4) {
      await answer('Нет данных карты.');
      await finish(CARD_GONE);
      return;
    }
  }
  await answer('Звоню…');
  plan.earlier = await calls.loadCallChain(plan.previous);
  plan.profile = await calls.loadProfile();
  plan.lessons = await calls.loadLessons(plan.number);
  await dial(plan, chatId, message, finish, `call:re:${conversationId}`);
}

async function handleCallback(query) {
  const m = /^call:(go|no|asis|re|show|tx)(?::([\w-]{1,48}))?$/.exec(query.data || '');
  const message = query.message;
  const answer = (text) => tg('answerCallbackQuery', { callback_query_id: query.id, text }).catch(() => {});
  if (!m || !message || !message.chat) return answer();
  if (!isAdmin(query.from && query.from.id)) return answer('Только для админа.');

  const chatId = message.chat.id;
  // A note from an earlier failed attempt is replaced, not piled up.
  const body = (message.text || '📞').split(`\n\n${FAILED_NOTE}`)[0];
  const finish = (note, markup) => tg('editMessageText', {
    chat_id: chatId,
    message_id: message.message_id,
    text: `${body}\n\n${note}`.slice(0, 4096),
    link_preview_options: { is_disabled: true },
    reply_markup: markup,
  }).catch(() => {});

  if (m[1] === 'tx') {
    // The transcript of a call, as a file. The button stays: it can be asked for again.
    const log = await calls.loadCallLog(m[2] || '');
    if (!log || !log.transcript) {
      await answer('Расшифровка не сохранилась: они хранятся 30 дней.');
      return;
    }
    await answer('Отправляю файл…');
    const body = [
      `Звонок на ${log.number || '?'}`,
      log.brief ? `\nЗадание (твои слова):\n${log.brief}` : '',
      log.task ? `\nЗадание агенту:\n${log.task}` : '',
      log.playbook ? `\nСценарий для агента:\n${log.playbook}` : '',
      log.summary ? `\nИтог:\n${log.summary}` : '',
      `\nРасшифровка:\n${log.transcript}`,
    ].filter(Boolean).join('\n');
    await sendFile(chatId, `call-${String(log.number || '').replace(/\D/g, '') || 'transcript'}.txt`, body, message.message_id, 'Расшифровка звонка');
    return;
  }
  if (m[1] === 'show') {
    // Looking is not acting: the plan keeps its buttons. The file is word for word what the voice
    // agent would get if "Звонить" were pressed now, with the card details blanked out.
    const shown = calls.parsePlan(message.text);
    if (!shown) {
      await answer('Не смог прочитать план.');
      return;
    }
    await answer('Отправляю файл…');
    await fillPlan(shown, chatId, message);
    if (shown.cardLast4) shown.card = { number: `•••• •••• •••• ${shown.cardLast4}`, expiry: 'скрыт', cvv: 'скрыт', name: 'скрыто', billing: 'скрыт' };
    const text = [
      'Это всё, что получит голосовой агент для этого звонка: задание, сценарий, уроки, твои слова, прошлые звонки, профиль и общие правила.',
      'Данные карты здесь скрыты; агент получит настоящие.',
      '',
      '----------------------------------------',
      '',
      calls.agentPrompt(shown),
    ].join('\n');
    await sendFile(chatId, 'agent-instructions.txt', text, message.message_id, 'Скрытая часть плана: что получит агент');
    return;
  }

  // Taking the buttons away is the lock: Telegram refuses to remove them twice,
  // so a second tap on the same plan stops here and cannot dial again.
  try {
    await tg('editMessageReplyMarkup', {
      chat_id: chatId, message_id: message.message_id, reply_markup: { inline_keyboard: [] },
    });
  } catch (_) {
    return answer('Уже обработано.');
  }

  if (m[1] === 're') {
    await redial(m[2] || '', chatId, message, answer, finish);
    return;
  }
  if (m[1] === 'no') {
    await calls.takeCard(chatId, message.message_id); // a cancelled call keeps no card
    await answer('Отменено.');
    await finish('Отменено.');
    return;
  }
  if (m[1] === 'asis') {
    // "Show the plan as it is": the open questions become notes on the plan.
    const asked = calls.parseQuestion(message.text);
    if (!asked) {
      await answer('Не смог прочитать задание.');
      await finish('Не смог прочитать задание. Отправь /call ещё раз.');
      return;
    }
    await answer('Готовлю план…');
    try {
      const card = await calls.takeCard(chatId, message.message_id);
      await proposeCall(message, asked.brief, await calls.loadCallChain(asked.previousId), { asIs: true, card });
    } catch (e) {
      console.error('proposeCall failed', e);
      await sendText(chatId, `Ошибка: ${e.message}`, message.message_id);
    }
    return;
  }
  const plan = calls.parsePlan(message.text);
  if (!plan) {
    await answer('Не смог прочитать план.');
    await finish('Не смог прочитать план. Отправь /call ещё раз.');
    return;
  }
  if (plan.cardLast4) {
    // From the store; without it, from the owner's own message that this plan answers.
    const replied = message.reply_to_message && message.reply_to_message.text;
    plan.card = plan.cardSaved
      ? await calls.savedCard()
      : (await calls.takeCard(chatId, message.message_id)) || calls.redactCards(replied).card;
    if (!plan.card || plan.card.number.slice(-4) !== plan.cardLast4) {
      await answer('Нет данных карты.');
      await finish(CARD_GONE);
      return;
    }
  }
  await answer('Звоню…');
  await calls.rememberPlace(plan).catch(() => {});
  await fillPlan(plan, chatId, message);
  await dial(plan, chatId, message, finish, 'call:go');
}

// Everything the voice agent gets besides the plan in the message: the owner's own words next to
// the planner's task, the script, the earlier calls, the saved details and the lessons. No fact
// depends on the planner having repeated it.
async function fillPlan(plan, chatId, message) {
  const asked = message.reply_to_message;
  plan.brief = (await calls.loadBrief(chatId, message.message_id))
    || (asked && asked.text && !(asked.from && asked.from.is_bot) ? calls.redactCards(asked.text).text : '');
  plan.earlier = await calls.loadCallChain(plan.previous);
  plan.profile = await calls.loadProfile();
  plan.playbook = await calls.loadPlaybook(chatId, message.message_id);
  plan.lessons = await calls.loadLessons(plan.number);
}

const PROFILE_USAGE = [
  'Профиль пуст. Напиши один раз то, что повторяется в заданиях, например:',
  '',
  '/profile Я: Yevhen Shneyderis, email …, телефон в США …',
  'Сын: Daniil Shneyderis, дата рождения …',
  'Домашний адрес (он же billing): …',
  '',
  '/profile + текст — дописать, /profile clear — стереть.',
  'Карту сюда не пиши: для неё есть команда /card.',
].join('\n');

// "/profile": details the owner saves once so that briefs can be short.
async function handleProfile(msg, arg) {
  const chatId = msg.chat.id;
  if (!store.isConfigured()) {
    await sendText(chatId, 'Хранилище не настроено.');
    return;
  }
  const text = arg.trim();
  const card = await calls.savedCard();
  const cardLine = card ? `\n\nСохранённая карта: •••• ${card.number.slice(-4)}.` : '\n\nСохранённой карты нет.';
  if (!text) {
    const profile = await calls.loadProfile();
    await sendLong(chatId, profile ? `Профиль:\n${profile}${cardLine}` : `${PROFILE_USAGE}${cardLine}`);
    return;
  }
  if (/^(clear|очисти|очистить|стереть|удали)$/i.test(text)) {
    await calls.saveProfile('');
    await sendText(chatId, 'Профиль стёрт.');
    return;
  }
  if (calls.redactCards(text).found) {
    await tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
    await sendText(chatId, 'Похоже, в тексте номер карты. В профиль карту не сохраняю: для неё есть команда /card. Профиль не изменён, сообщение удалил.');
    return;
  }
  const add = /^\+\s*/.test(text);
  const next = add ? [await calls.loadProfile(), text.replace(/^\+\s*/, '')].filter(Boolean).join('\n') : text;
  if (next.length > calls.PROFILE_MAX) {
    await sendText(chatId, `Слишком длинно: ${next.length} знаков, можно до ${calls.PROFILE_MAX}. Профиль не изменён.`);
    return;
  }
  await calls.saveProfile(next);
  await sendText(chatId, `Профиль сохранён (${next.length} знаков). Теперь эти данные можно не писать в заданиях.`);
}

const CARD_USAGE = [
  'Сохранить или сменить карту: одним сообщением',
  '',
  '/card <номер> <срок MM/YY> <CVV> <имя как на карте>',
  'billing-адрес второй строкой, если нужен',
  '',
  'Сообщение с картой я сразу удалю из чата. Храню её зашифрованной. Стереть: /card clear',
].join('\n');

// "/card": the payment card for calls, changed from the chat instead of from the Vercel settings.
async function handleCard(msg, arg) {
  const chatId = msg.chat.id;
  const text = arg.trim();
  if (!text) {
    const card = await calls.savedCard();
    const about = card
      ? `Сохранённая карта: •••• ${card.number.slice(-4)}${card.name ? `, ${card.name}` : ''}. Срок ${card.expiry ? 'есть' : 'не указан'}, код ${card.cvv ? 'есть' : 'не указан'}, billing-адрес ${card.billing ? 'есть' : 'не указан'}.`
      : 'Сохранённой карты нет.';
    await sendText(chatId, `${about}\n\n${CARD_USAGE}`);
    return;
  }
  if (!store.isConfigured()) {
    await sendText(chatId, 'Хранилище не настроено.');
    return;
  }
  if (/^(clear|очисти|очистить|стереть|удали)$/i.test(text)) {
    await calls.clearSavedCard();
    await sendText(chatId, 'Карта стёрта.');
    return;
  }
  // The card must not stay in the chat, whatever happens next.
  const removed = await tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).then(() => true, () => false);
  const tail = removed ? 'Сообщение с картой удалил из чата.' : 'Удалить сообщение с картой не смог: удали его сам.';
  if (msg.chat.type && msg.chat.type !== 'private') {
    await sendText(chatId, `Карту принимаю только в личном чате со мной. Ничего не сохранил. ${tail}`);
    return;
  }
  const card = calls.parseCard(text);
  if (!card) {
    await sendText(chatId, `Не распознал номер карты, ничего не сохранил. ${tail}\n\n${CARD_USAGE}`);
    return;
  }
  await calls.storeSavedCard(card);
  const missing = [card.expiry ? '' : 'срока', card.cvv ? '' : 'кода', card.name ? '' : 'имени на карте'].filter(Boolean);
  await sendText(chatId, [
    `Карта •••• ${card.number.slice(-4)} сохранена${card.name ? ` (${card.name})` : ''}. ${tail}`,
    missing.length ? `Не нашёл: ${missing.join(', ')}. Если спросят по телефону, бот скажет, что уточнит.` : '',
    'Теперь её не нужно писать в заданиях: бот возьмёт её сам, когда звонок про покупку или оплату.',
  ].filter(Boolean).join('\n'));
}

// "/lessons" shows what calls have taught, "/lesson <text>" adds the owner's own rule
// (about one number if the text starts with it), "/lessons del <n>" and "/lessons clear" remove.
async function handleLessons(msg, command, arg) {
  const chatId = msg.chat.id;
  if (!store.isConfigured()) {
    await sendText(chatId, 'Хранилище не настроено.');
    return;
  }
  const text = arg.trim();
  // "/lessons del 3 5 7": numbers as the list shows them, any amount at once
  const del = /^(?:del|delete|удали|удалить)\s+(\d+(?:[\s,]+\d+)*)$/i.exec(text);
  if (del) {
    const gone = await calls.dropLessons(del[1].split(/[\s,]+/).map(Number));
    await sendLong(chatId, gone.length ? `Удалил:\n${gone.map((n) => `• ${n}`).join('\n')}` : 'Нет уроков с такими номерами. Список: /lessons');
    return;
  }
  if (/^(clear|очисти|очистить|стереть)$/i.test(text)) {
    await calls.clearLessons();
    await sendText(chatId, 'Все уроки стёрты.');
    return;
  }
  if (text) {
    if (calls.redactCards(text).found) {
      await tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id }).catch(() => {});
      await sendText(chatId, 'Похоже, в тексте номер карты. Урок не сохранил, сообщение удалил.');
      return;
    }
    // "/lesson +1 800 872 7245 сразу говорить Agent": a rule about that number only;
    // "/lesson план: ..." is a rule for composing plans, not for the call itself
    const number = calls.leadingNumber(text);
    const forPlan = !number && /^план\s*[:\-–—]\s*/i.test(text);
    const rule = (number ? text.replace(/^\s*(?:\+|00)[\d\s().\-]{6,24}\d\s*/, '') : text.replace(/^план\s*[:\-–—]\s*/i, '')).trim();
    if (!rule) {
      await sendText(chatId, 'Напиши само правило.');
      return;
    }
    await calls.addLesson(rule, number, forPlan ? 'planner' : '');
    const where = number ? ` для ${number}` : forPlan ? ' для составления планов' : ' для всех звонков';
    await sendText(chatId, `Запомнил${where}: ${rule}\nЭто твоё правило (★): бот его не меняет и не удаляет сам.`);
    return;
  }
  const lists = await calls.allLessons();
  if (!lists.length) {
    await sendText(chatId, 'Уроков пока нет. Бот записывает их после каждого состоявшегося звонка.\nСвоё правило: /lesson <текст>, для одного номера: /lesson +номер <текст>.');
    return;
  }
  let n = 0;
  const lines = [];
  for (const list of lists) {
    lines.push(list.field === 'general' ? 'Для всех звонков:' : list.field === 'planner' ? 'Как составлять план и сценарий:' : `Для ${list.number || list.field}:`);
    for (const note of list.notes) lines.push(`${++n}. ${note}`);
    lines.push('');
  }
  lines.push('★ — твои правила. Удалить: /lessons del <номер>. Добавить: /lesson <текст>, для плана: /lesson план: <текст>.');
  await sendLong(chatId, lines.join('\n'));
}

// "/contacts" and "/forget <name>": the numbers /call has remembered.
async function handleContacts(msg, command, arg) {
  const chatId = msg.chat.id;
  if (!store.isConfigured()) {
    await sendText(chatId, 'Хранилище не настроено.');
    return;
  }
  if (command === 'contacts') {
    const list = await calls.listContacts();
    const lines = list.map((c) => `${c.name} — ${c.number}${c.address ? ` — ${c.address}` : ''}`);
    await sendLong(chatId, list.length ? `Номера (${list.length}):\n${lines.join('\n')}` : 'Пока ничего не запомнил.');
    return;
  }
  if (!arg.trim()) {
    await sendText(chatId, 'Использование: /forget <название>');
    return;
  }
  const removed = await calls.forgetContact(arg);
  await sendText(chatId, removed ? `Забыл: ${removed.name} — ${removed.number}.` : `Не нашёл «${arg.trim()}» в базе.`);
}

async function transcribe(buffer, filename) {
  const form = new FormData();
  form.append('file', new Blob([buffer]), filename);
  form.append('model', process.env.TRANSCRIBE_MODEL || 'gpt-4o-transcribe');
  form.append('response_format', 'text');
  if (process.env.TRANSCRIBE_LANGUAGE) form.append('language', process.env.TRANSCRIBE_LANGUAGE);
  const r = await fetch(OPENAI_API, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`OpenAI ${r.status}: ${body.slice(0, 300)}`);
  }
  return (await r.text()).trim();
}

// `user` is a string or an array of OpenAI content parts (text / image_url).
async function chat(system, user, extra = {}) {
  const r = await fetch(OPENAI_CHAT_API, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.TRANSLATE_MODEL || 'gpt-4o-mini',
      temperature: 0,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      ...extra,
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`OpenAI chat ${r.status}: ${body.slice(0, 300)}`);
  }
  const data = await r.json();
  return ((data.choices && data.choices[0] && data.choices[0].message.content) || '').trim();
}

// Returns the translation, or '' if the text is already in the target language.
async function translate(text, targetInput) {
  const target = langName(targetInput);
  const out = await chat(
    `You are a translator. Target language: ${target}. Respond with a JSON object: {"source_language": "<language of the text, in English>", "already_target": <true only if the whole text is already written in ${target}>, "translation": "<the text translated into ${target}, keeping meaning and tone and fixing obvious transcription slips; empty string if already_target is true>"}`,
    text,
    { response_format: { type: 'json_object' } },
  );
  let data;
  try { data = JSON.parse(out); } catch (_) { return out; }
  if (data.already_target === true) return '';
  return String(data.translation || '').trim();
}

// Short, no-filler summary. Written in `lang` if given, otherwise in the language of the text.
function summarize(text, lang) {
  const language = lang ? `Write in ${langName(lang)}.` : 'Write in the same language as the text.';
  return chat(
    `Summarize this transcribed voice message. Be brief and concrete: keep only facts, requests, decisions, dates, amounts, names. Drop greetings, filler and repetition. Use short bullet points ("- ") if there are several items, otherwise one or two sentences. No preamble. ${language}`,
    text,
  );
}

// Text from an image, or '' if there is none.
async function readImage(buffer, mime) {
  const out = await chat(
    `Extract all text from the image exactly as written, in reading order, keeping line breaks. Output only the text, no comments or formatting. If the image contains no readable text, reply with exactly: ${NO_TEXT}`,
    [
      { type: 'text', text: 'Read the text in this image.' },
      { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` } },
    ],
  );
  return out === NO_TEXT ? '' : out;
}

function summaryEnabled() {
  return /^(1|true|yes|on)$/i.test((process.env.SUMMARY || '').trim());
}

function summaryMinChars() {
  const n = parseInt(process.env.SUMMARY_MIN_CHARS, 10);
  return Number.isFinite(n) ? n : 300;
}

function stripPrefix(text) {
  return text.replace(/^[🎤🖼🌐📝]\s*/u, '');
}

async function downloadTelegramFile(fileId) {
  const info = await tg('getFile', { file_id: fileId });
  const url = `${TG_API}/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${info.file_path}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`download failed: ${r.status}`);
  return { buffer: Buffer.from(await r.arrayBuffer()), path: info.file_path };
}

// Send the recognized text, then translation and summary if configured.
async function deliver(chatId, text, replyTo, icon) {
  const target = (process.env.TRANSLATE_TO || '').trim();
  const withSummary = summaryEnabled() && text.length > summaryMinChars();
  await sendLong(chatId, target || withSummary ? `${icon} ${text}` : text, replyTo);
  if (target) await replyWithTranslation(chatId, text, target, replyTo);
  if (withSummary) await sendLong(chatId, `📝 ${await summarize(text, target)}`, replyTo);
}

async function sendLong(chatId, text, replyTo) {
  const parts = chunk(text);
  const sent = [];
  for (let i = 0; i < parts.length; i++) {
    sent.push(await sendText(chatId, parts[i], i === 0 ? replyTo : undefined));
  }
  return sent;
}

async function replyWithTranslation(chatId, text, target, replyTo) {
  const translated = await translate(text, target);
  if (translated) await sendLong(chatId, `🌐 ${translated}`, replyTo);
}

// Pasted text can start with characters nobody sees (zero-width space, direction marks) or use a
// look-alike slash; then "/call ..." would not be recognised as a command. Normalise the start.
function cleanCommandText(text) {
  return String(text || '')
    .replace(/^[\s\p{Cf}]+/u, '')
    .replace(/^[\u2044\u2215\uFF0F\u29F8]/, '/')
    .trim();
}

async function handleMessage(msg) {
  const chatId = msg.chat.id;
  const userId = msg.from && msg.from.id;

  const incoming = cleanCommandText(msg.text);
  const cmd = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(incoming);
  const command = cmd ? cmd[1].toLowerCase() : '';
  const arg = cmd ? cmd[2] || '' : '';

  if (command === 'start' || command === 'help') {
    await registerCommands(userId);
    const extra = isAdmin(userId) ? ADMIN_HELP : '';
    await sendText(chatId, `${HELP}${extra}\n\nТвой Telegram id: ${userId}`);
    return;
  }
  if (command === 'join') {
    await handleJoin(msg, arg);
    return;
  }
  if (['users', 'ban', 'unban'].includes(command)) {
    if (!isAdmin(userId)) {
      await sendText(chatId, 'Только для админа.');
      return;
    }
    await handleAdmin(msg, command, arg);
    return;
  }
  if (['call', 'contacts', 'forget', 'profile', 'card', 'lessons', 'lesson'].includes(command)) {
    // Admin only: calls cost money and go out from the owner's phone number.
    if (!isAdmin(userId)) {
      await sendText(chatId, 'Только для админа.');
      return;
    }
    if (command === 'call') await handleCall(msg, arg);
    else if (command === 'profile') await handleProfile(msg, arg);
    else if (command === 'card') await handleCard(msg, arg);
    else if (command === 'lessons' || command === 'lesson') await handleLessons(msg, command, arg);
    else await handleContacts(msg, command, arg);
    return;
  }
  if (!(await isAllowed(userId))) {
    await sendText(chatId, `Нет доступа. Если у тебя есть кодовое слово: /join слово\nТвой id: ${userId}`);
    return;
  }

  // "/tr en" as a reply to a message: translate that message's text once.
  const tr = msg.text && /^\/tr(?:@\w+)?\s+(.+)$/i.exec(msg.text.trim());
  if (tr) {
    const source = msg.reply_to_message && msg.reply_to_message.text;
    if (!source) {
      await sendText(chatId, 'Ответь командой /tr <язык> на сообщение с текстом.');
      return;
    }
    const translated = await translate(stripPrefix(source), tr[1]);
    await sendLong(chatId, translated || 'Текст уже на этом языке.', msg.message_id);
    return;
  }

  // "/sum" as a reply to a message: summarize that message's text once.
  if (msg.text && /^\/sum(?:@\w+)?\s*$/i.test(msg.text.trim())) {
    const source = msg.reply_to_message && msg.reply_to_message.text;
    if (!source) {
      await sendText(chatId, 'Ответь командой /sum на сообщение с текстом.');
      return;
    }
    const summary = await summarize(stripPrefix(source), (process.env.TRANSLATE_TO || '').trim());
    await sendLong(chatId, `📝 ${summary}`, msg.message_id);
    return;
  }

  const image = pickImage(msg);
  if (image) {
    await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    const { buffer } = await downloadTelegramFile(image.fileId);
    const text = await readImage(buffer, image.mime);
    if (!text) {
      await sendText(chatId, 'Текста на картинке не нашёл.', msg.message_id);
      return;
    }
    await deliver(chatId, text, msg.message_id, '🖼');
    return;
  }

  const file = pickFile(msg);
  if (!file) {
    if (!msg.text) return;
    // A reply to the bot's question, plan or call result continues that call.
    const replyKind = isAdmin(userId) && !incoming.startsWith('/') ? await callReplyKind(msg) : '';
    if (replyKind) {
      await handleCallReply(msg, incoming, replyKind);
      return;
    }
    // The admin can also just write "позвони в ..." without /call, the same way as by voice.
    if (isAdmin(userId) && !msg.forward_origin && !msg.forward_date
      && CALL_TRIGGER.test(incoming) && !calls.missingConfig().length) {
      await handleCall(msg, incoming);
      return;
    }
    // First code points only: enough to see why a command was not recognised, without logging the message.
    if (incoming.includes('/')) {
      console.log('unrecognised text starts with', [...String(msg.text).slice(0, 8)].map((c) => c.codePointAt(0).toString(16)).join(' '));
    }
    await sendText(chatId, 'Пришли голосовое, аудиофайл, видео или картинку с текстом.');
    return;
  }
  const size = (msg.video || msg.video_note || msg.audio || msg.document || msg.voice || {}).file_size || 0;
  if (size > 20 * 1024 * 1024) {
    await sendText(chatId, 'Файл больше 20 МБ, Telegram не даёт ботам такие скачивать. Обрежь или сожми.', msg.message_id);
    return;
  }

  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  const { buffer, path } = await downloadTelegramFile(file.fileId);
  const text = await transcribe(buffer, uploadName(file.name, path));
  if (!text) {
    await sendText(chatId, 'Не удалось распознать речь.', msg.message_id);
    return;
  }
  // A voice reply to the bot's question, plan or call result continues that call.
  const voiceReplyKind = isAdmin(userId) && !msg.forward_origin && !msg.forward_date ? await callReplyKind(msg) : '';
  if (voiceReplyKind) {
    await sendLong(chatId, `🎤 ${calls.redactCards(text).text}`, msg.message_id);
    await handleCallReply(msg, text, voiceReplyKind);
    return;
  }
  if (isCallBrief(msg, text)) {
    // Show what was heard, then the plan with the confirm button. Nothing is dialed without the tap.
    await sendLong(chatId, `🎤 ${calls.redactCards(text).text}`, msg.message_id);
    await handleCall(msg, text);
    return;
  }
  await deliver(chatId, text, msg.message_id, '🎤');
}

async function handler(req, res) {
  if (req.method !== 'POST') return res.status(200).send('ok');

  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (secret && req.headers['x-telegram-bot-api-secret-token'] !== secret) {
    return res.status(401).send('bad secret');
  }

  const update = req.body || {};
  const msg = update.message;
  if (msg) {
    try {
      await handleMessage(msg);
    } catch (e) {
      console.error('handleMessage failed', e);
      await sendText(msg.chat.id, `Ошибка: ${e.message}`, msg.message_id).catch(() => {});
    }
  } else if (update.callback_query) {
    try {
      await handleCallback(update.callback_query);
    } catch (e) {
      console.error('handleCallback failed', e);
    }
  }
  // Always 200 so Telegram doesn't retry the same update.
  return res.status(200).send('ok');
}

module.exports = handler;
module.exports.sendFile = sendFile;
module.exports.pickFile = pickFile;
module.exports.pickImage = pickImage;
module.exports.uploadName = uploadName;
module.exports.chunk = chunk;
module.exports.isAllowed = isAllowed;
module.exports.isAdmin = isAdmin;
module.exports.langName = langName;
module.exports.chat = chat;
module.exports.sendText = sendText;
module.exports.sendLong = sendLong;
module.exports.idList = idList;
module.exports.isCallBrief = isCallBrief;
module.exports.cleanCommandText = cleanCommandText;
