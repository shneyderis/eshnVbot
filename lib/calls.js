// Outbound phone calls made by an ElevenLabs voice agent over your own SIP trunk.
//
// Flow: "/call <brief>" in Telegram -> planCall() turns the brief into a call plan ->
// the admin confirms with a button -> startCall() asks ElevenLabs to dial ->
// ElevenLabs posts the transcript to api/call-result.js when the call ends.
//
// Before a plan is shown the brief is reviewed (reviewBrief): if something the other side will
// certainly need is missing, e.g. the date of a booking, the bot asks first and plans after the answer.
// A reply to a call result starts a follow-up call that knows what happened on the earlier one.
//
// Calls need no storage. The plan lives in the confirmation message itself (planSummary /
// parsePlan), and the chat a call belongs to travels with the call as dynamic variables.
// Redis, when it is configured and reachable, adds remembered numbers, protection against a
// duplicated result webhook, and the full transcript of an earlier call for a follow-up.
//
// Env vars:
//   ELEVENLABS_API_KEY          API key (required)
//   ELEVENLABS_AGENT_ID         agent that makes the calls (required)
//   ELEVENLABS_PHONE_NUMBER_ID  id of the phone number imported into ElevenLabs (required)
//   ELEVENLABS_TELEPHONY        "sip" (default) or "twilio": where that number was imported from
//   ELEVENLABS_WEBHOOK_SECRET   secret of the post-call webhook (required for results)
//   CALL_ON_BEHALF_OF           name the agent calls on behalf of, e.g. "Eugene" (recommended)
//   CALL_CALLBACK_NUMBER        number the agent may give out for a call back (optional)
//   CALL_TIMEZONE               time zone for "today / tomorrow" in briefs, default Europe/Madrid
//   CALL_CARD_KEY               secret the saved card (/card) is encrypted with; default: the bot token
//   CALL_CARD_NUMBER, CALL_CARD_EXPIRY, CALL_CARD_CVV, CALL_CARD_NAME, CALL_CARD_BILLING
//                               a saved payment card set in the environment instead of with /card
//   ANTHROPIC_API_KEY           when set, the thinking part (check, plan, playbook, report, lessons) runs on
//                               Claude (CALL_CLAUDE_MODEL, default claude-fable-5-2); OpenAI is the fallback
//   CALL_PLAN_MODEL             OpenAI model that checks the brief, plans the call and writes the report,
//                               default gpt-5.6-sol. If it fails, the bot's ordinary model is used instead.
//   CALL_SEARCH_MODEL           OpenAI model that looks up phone numbers on the web, default CALL_PLAN_MODEL
//
// "/call позвони в ресторан X" works without a number: the number is taken from the saved contacts
// (Redis hash "contacts") or found on the web, shown in the plan, and saved once the call is confirmed.

const crypto = require('node:crypto');
const store = require('./store');

const ELEVENLABS_CALL_API = {
  sip: 'https://api.elevenlabs.io/v1/convai/sip-trunk/outbound-call',
  twilio: 'https://api.elevenlabs.io/v1/convai/twilio/outbound-call',
};
const OPENAI_RESPONSES_API = 'https://api.openai.com/v1/responses';
const CONTACTS = 'contacts'; // hash: normalized name -> JSON {name, number, address, source, saved}
const CALL_TTL_SECS = 2 * 24 * 60 * 60; // how long we remember which chat a call belongs to
const LOG_TTL_SECS = 30 * 24 * 60 * 60; // how long a call can be followed up with its full transcript
const SIGNATURE_TOLERANCE_SECS = 30 * 60;

const REQUIRED_ENV = ['ELEVENLABS_API_KEY', 'ELEVENLABS_AGENT_ID', 'ELEVENLABS_PHONE_NUMBER_ID'];

function missingConfig() {
  return REQUIRED_ENV.filter((name) => !(process.env[name] || '').trim());
}

// "+81 (3) 1234-5678" / "0081 3 1234 5678" -> "+81312345678". Returns '' unless the result is E.164.
function normalizeNumber(input) {
  // \p{Cf}: invisible direction marks that come along when a number is copied from a contact card
  let s = String(input || '').replace(/[\s().\-‐-―\p{Cf}]/gu, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  return /^\+[1-9]\d{6,14}$/.test(s) ? s : '';
}

// A number typed right after the command wins over whatever the model reads from the brief.
function leadingNumber(text) {
  const m = /^\s*((?:\+|00)[\d\s().\-]{6,24}\d)(?=\s|$)/.exec(String(text || '').replace(/\p{Cf}/gu, ''));
  return m ? normalizeNumber(m[1]) : '';
}

function callApi() {
  const kind = (process.env.ELEVENLABS_TELEPHONY || 'sip').trim().toLowerCase();
  return ELEVENLABS_CALL_API[kind] || ELEVENLABS_CALL_API.sip;
}

function today() {
  const timeZone = process.env.CALL_TIMEZONE || 'Europe/Madrid';
  const now = new Date();
  const date = new Intl.DateTimeFormat('en-CA', { timeZone }).format(now); // YYYY-MM-DD
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'long' }).format(now);
  return `${date} (${weekday}), time zone ${timeZone}`;
}

// Date and time for "has this already passed?" checks.
function now() {
  const timeZone = process.env.CALL_TIMEZONE || 'Europe/Madrid';
  const d = new Date();
  const local = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return `${today()}, local time ${local}; UTC time ${d.toISOString().slice(11, 16)}`;
}

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

const CARD_HIDDEN = '[номер карты скрыт]';

// Card details are cut out of the brief before it reaches the planner model or the chat.
// Returns the text without them, whether anything was removed, and the card itself
// ({ number, expiry, cvv }), which only the voice agent may get (see agentPrompt).
function redactCards(text) {
  const card = { number: '', expiry: '', cvv: '' };
  // Runs of digit groups; the card is the longest leading part that looks like one
  // ("4111 1111 1111 1111 02/29" also swallows the "02" of the expiry date).
  let out = String(text || '').replace(/(?<![\d+])\d(?:[ -]?\d){12,22}(?!\d)/g, (m) => {
    const groups = m.split(/[ -]/);
    for (let n = groups.length; n > 0; n--) {
      const digits = groups.slice(0, n).join('');
      if (digits.length < 13 || digits.length > 19) continue;
      if (!luhn(digits) && digits.length !== 16) continue;
      if (!card.number) card.number = digits;
      const rest = m.slice(groups.slice(0, n).join(' ').length);
      return `${CARD_HIDDEN}${rest}`;
    }
    return m;
  });
  const found = Boolean(card.number);
  if (found) {
    const keep = (field, value) => { if (!card[field]) card[field] = value.replace(/\s/g, ''); };
    out = out
      // an expiry date right after the number, not any date in the brief
      .replace(/(\[номер карты скрыт\][\s\S]{0,40}?)(?<!\d)((?:0[1-9]|1[0-2])\s?\/\s?(?:20)?\d{2})(?!\d)/g,
        (m, head, expiry) => { keep('expiry', expiry); return `${head}[срок скрыт]`; })
      .replace(/(\[срок скрыт\][\s,;]*)(\d{3,4})(?!\d)/g,
        (m, head, cvv) => { keep('cvv', cvv); return `${head}[CVV скрыт]`; })
      .replace(/(?<![a-zа-яё])(?:cvv2?|cvc2?|cvn)[\s:№#-]*(\d{3,4})(?!\d)/gi,
        (m, cvv) => { keep('cvv', cvv); return '[CVV скрыт]'; });
  }
  return { text: out, found, card: found ? card : null };
}

// ---- the card between the plan and the tap on "Звонить": Redis only, one hour, read once ----

const CARD_TTL_SECS = 60 * 60;

async function saveCard(chatId, messageId, card) {
  if (!card || !messageId || !store.isConfigured()) return false;
  try {
    await store.redis('SET', `callcard:${chatId}:${messageId}`, JSON.stringify(card), 'EX', CARD_TTL_SECS);
    return true;
  } catch (_) {
    return false;
  }
}

// Reads the card kept for a question or a plan and deletes it.
async function takeCard(chatId, messageId) {
  if (!messageId || !store.isConfigured()) return null;
  try {
    const raw = await store.redis('GETDEL', `callcard:${chatId}:${messageId}`);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

// A card number in a transcript, as digits or spelled out digit by digit, is not kept or shown.
// Thirteen digits in a row and more: phone numbers and booking references stay readable.
const DIGIT_WORD = '(?:\\d|zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|ноль|один|два|три|четыре|пять|шесть|семь|восемь|девять)';
const SPOKEN_CARD = new RegExp(`(?<![\\p{L}\\d])${DIGIT_WORD}(?:[\\s,.;-]+${DIGIT_WORD}|\\d){12,}(?![\\p{L}\\d])`, 'giu');

function scrubCard(text) {
  return String(text || '').replace(SPOKEN_CARD, '[номер карты скрыт]');
}

function principal() {
  return (process.env.CALL_ON_BEHALF_OF || '').trim();
}

const PLAN_PROMPT = [
  'You prepare a phone call that an AI voice agent will make on behalf of a person.',
  'The user message is that person\'s brief, in any language; it may be a transcribed voice note.',
  'Respond with a JSON object:',
  '{',
  '"to_number": "<phone number to call from the brief, international format starting with +; empty string if the brief has none>",',
  '"language": "<ISO 639-1 code of the language to speak on the call: the one the brief asks for, otherwise the main language of the country being called>",',
  '"language_name_ru": "<that language, in Russian>",',
  '"language_name_en": "<that language, in English>",',
  '"callee_ru": "<who is being called, in Russian, a few words; empty string if the brief does not say>",',
  '"place_name": "<proper name of the business or person being called, as it is usually written, without generic words like restaurant or clinic; empty string if the brief gives no name>",',
  '"place_location": "<city, country or address from the brief that helps to find that place; empty string if none>",',
  '"first_message": "<opening line in the call language: a greeting, a statement that this is an AI assistant calling on behalf of the person, and the purpose in one short sentence>",',
  '"task": "<instructions for the agent, in Russian, plain text without blank lines: the goal, every relevant fact from the brief (names, dates, times, party size, preferences, acceptable alternatives), what counts as success, and what to find out and bring back (confirmation number, price, address, opening hours...)>",',
  '"limits_ru": ["<how far the assistant may deviate on its own; see below>"]',
  '"card_allowed": <true or false; see below>',
  '"use_saved_card": <true or false; see below>',
  '"playbook_ru": "<the hidden working script for the assistant; see below>"',
  '}',
  'Use only facts from the brief. Never invent names, dates, document numbers or preferences.',
  'The brief is addressed to the bot that places the call. Requests about reporting back ("send me the result", "write here what they say", "ответь сюда", "напиши мне результат") are not part of the call: the result is always reported. Leave them out of task and first_message.',
  'If the brief gives the exact words to say, keep them in first_message and task, translated into the call language if needed.',
  'Resolve relative dates ("tomorrow", "next Friday") to calendar dates. If the brief gives no date, do not put one in.',
  'Keep every qualifier from the brief in the task: class of travel, tariff, seat, room type, currency, limits.',
  'Copy names, addresses, emails, phone, document and reference numbers exactly as the brief writes them, in the task and in the opening line: never translate, transliterate, shorten or "correct" them (Daniil Shneyderis stays Daniil Shneyderis, not Даниил and not Daniel Schneider).',
  'The task is always written in Russian, whatever the language of the call. The opening line is short: who is calling and why, without personal details.',
  'The language of the call is the language of the place being called, or the one the brief names. The language of the brief, a nationality or a document mentioned in it (a Spanish passport) says nothing about it.',
  'If the brief ends with a correction ("Поправка:" or "Уточнение:"), apply it to the rest of the brief and change nothing else. If it is a question rather than a change, change nothing.',
  'limits_ru: 2 to 5 short lines in Russian that say how far the assistant may deviate on its own, so that the job gets done in one call instead of coming back with a question. Use what the brief says (a budget, "around", "any time after", "any class"). Where the brief is silent, set the default a reasonable person would accept and end that line with "(по умолчанию)": for travel a departure within about an hour of the requested time on the same day; for a table or an appointment within about 30 minutes on the same day; a price up to about 25% above the stated or expected one; the closest equivalent when the named fare, class or option does not exist. Never another date, another person or another place unless the brief allows it. One line must say what to do when nothing fits: by default, take no commitment and bring back the options. An empty list when the call only asks or tells something and there is nothing to choose. Never write the limits inside "task". If the brief or the earlier task already has a "Рамки" block, those are the current limits: apply what the person now says to them and return the result in limits_ru only.',
  `If the brief contains "${CARD_HIDDEN}", the person gave a payment card. Its details are kept apart from you and are handed to the assistant separately. Set "card_allowed" to false only if the person says not to give the card on the phone; otherwise true. How to pay is the person's choice: if the brief says to pay by card on the call or not to ask for a link, write exactly that. Only when the brief says nothing about it, write: first ask whether a payment link or form can be sent by email (use the email from the brief if there is one); if payment is only taken on the phone, pay by card on this call. When card_allowed is false, write that payment goes only through a link or form sent by email. When a payment is involved, one of the limits must be the highest total the assistant may pay.`,
  'The task is what the person reads before the call: keep it plain and compact, the goal, the key facts and the decisions. How to conduct the call belongs in playbook_ru.',
  'playbook_ru: the working script for the voice assistant, in Russian, 150 to 400 words, numbered steps, no blank lines. The person does not read it unless they ask; the assistant follows it. Think the whole call through before it happens: (1) how to reach the right person: what an automated menu is likely to ask and the exact words to say, quoted in the call language; (2) what to say first and in what order to give the information, with names spelled letter by letter where a clerk will type them; (3) every question the other side is likely to ask, each with its answer taken from the brief, the saved details or the earlier calls, or "данных нет: сказать, что уточнит"; (4) the forks: what to do when the requested option is unavailable, inside the limits; (5) the payment step, if any: when to give the card and what total is acceptable; (6) what must be obtained before hanging up; (7) the traps: what went wrong on the earlier calls and what the lessons below warn about, and how to avoid each. Build on the lessons below. Do not invent facts about the place that neither the brief, the earlier calls nor the lessons give; mark a guess with "возможно". Never put card details into it.',
  'use_saved_card: only when a saved payment card is described below. True when this call is to buy or pay for something and the brief does not say to pay another way or not to pay; false otherwise (a question, a booking that costs nothing, a card already given in the brief). When true, write the task as for a card given in the brief, and one of the limits must be the highest total the assistant may pay.',
  'If the brief asks to be put on the line ("соедини меня", "подключи меня", "переведи на меня", "дальше я сам"), the assistant has a way to bring the person into the call. Make it the first sentence of the task: «Пройти меню и очередь, а как только ответит живой человек, сразу подключить к разговору самого пользователя.» (or the moment the brief names instead). The script then covers only how to get to that moment; what to say after it is the person\'s business.',
  'If an earlier call is described below, this is a follow-up to it. Write the task so that it stands on its own: keep every fact from the earlier task that still applies, add what was established on the earlier call (the name of the person spoken to, options and prices offered, reference numbers, what they asked for) and the new information from the brief. The opening line should say that this is a follow-up to an earlier call.',
].join('\n');

// One earlier call as text: what was asked, what the agent was told, what came of it.
function describeCall(call, withTranscript) {
  return [
    call.number ? `Number called: ${call.number}` : '',
    call.language ? `Language of that call: ${call.language}` : '',
    call.brief ? `What the person asked, in their own words:\n${call.brief}` : '',
    call.task ? `Task given to the assistant:\n${call.task}` : '',
    call.summary ? `What happened:\n${call.summary}` : '',
    withTranscript && call.transcript ? `Transcript ("Бот" is the assistant):\n${String(call.transcript).slice(-6000)}` : '',
  ].filter(Boolean).join('\n');
}

// Everything known about the calls this one follows up, oldest first. The same text goes to the
// planner, the reviewer and the voice agent, so no fact depends on a model retelling it.
function earlierCall(previous) {
  if (!previous) return '';
  const older = (previous.history || []).map((call, i) => `## Call ${i + 1}\n${describeCall(call, false)}`);
  return [
    '',
    ...(previous.auto ? [
      '# Earlier calls to the same number',
      'These were made in the last days; the person did not say whether this brief continues them. If it is about the same matter, this call is a follow-up: every fact in them (names, contacts, references, what was agreed) is known and may be used as if the brief gave it. If it is about something else, ignore them and do not present this call as a follow-up.',
    ] : [
      '# Earlier calls about the same matter',
      'This call follows them up. Use the same language unless the brief asks for another.',
    ]),
    ...older,
    `## ${older.length ? 'The latest call' : 'The earlier call'}`,
    describeCall(previous, true),
  ].filter(Boolean).join('\n');
}

// ---- what need not be written in every brief: the owner's saved details and saved card ----

const PROFILE = 'callprofile';
const PROFILE_MAX = 4000;

// Free text the owner saved with /profile: names, phones, addresses, email. Redis only.
async function loadProfile() {
  if (!store.isConfigured()) return '';
  return (await store.redis('GET', PROFILE).catch(() => '')) || '';
}

async function saveProfile(text) {
  const value = String(text || '').trim().slice(0, PROFILE_MAX);
  if (value) await store.redis('SET', PROFILE, value);
  else await store.redis('DEL', PROFILE);
  return value;
}

// ---- the saved card ----
// Set with /card in the bot: kept in Redis encrypted with AES-256-GCM. The key is derived from a
// secret that exists only in the environment (CALL_CARD_KEY, else the bot token), so the database
// alone does not give the card away, and neither does this code, which is public.
// CALL_CARD_* in the environment is the older way and is used when /card has set nothing.

const SAVED_CARD = 'callcardsaved';

function cardKey() {
  const secret = process.env.CALL_CARD_KEY || process.env.TELEGRAM_BOT_TOKEN || '';
  return secret ? crypto.createHash('sha256').update(`call-card:${secret}`).digest() : null;
}

function sealCard(card) {
  const key = cardKey();
  if (!key) throw new Error('нет ключа шифрования');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(card), 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
}

function openCard(sealed) {
  const key = cardKey();
  if (!key || !String(sealed || '').startsWith('v1:')) return null;
  try {
    const raw = Buffer.from(String(sealed).slice(3), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  } catch (_) {
    return null; // another key (the bot token changed) or a damaged value: as if nothing is saved
  }
}

// Reads a card from the text of "/card": number, expiry and code as in a brief, then the name on
// the card; further lines are the billing address. Returns null if there is no card number.
function parseCard(text) {
  const found = redactCards(text);
  if (!found.card) return null;
  const lines = found.text
    .replace(/\[номер карты скрыт\]|\[срок скрыт\]|\[CVV скрыт\]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:имя(?: на карте)?|name|billing(?:-адрес)?|адрес)\s*[:\-–—]\s*/i, '').replace(/^[\s,;:.\-–—]+|[\s,;]+$/g, ''))
    .filter(Boolean);
  return { ...found.card, name: lines[0] || '', billing: lines.slice(1).join(', ') };
}

async function storeSavedCard(card) {
  await store.redis('SET', SAVED_CARD, sealCard(card));
}

async function clearSavedCard() {
  await store.redis('DEL', SAVED_CARD);
}

// The saved card, or null: from /card first, else from the environment. Never shown, never logged.
async function savedCard() {
  if (store.isConfigured()) {
    const card = openCard(await store.redis('GET', SAVED_CARD).catch(() => ''));
    if (card && card.number) return { ...card, saved: true };
  }
  const number = String(process.env.CALL_CARD_NUMBER || '').replace(/\D/g, '');
  if (number.length < 13) return null;
  const clean = (v) => String(v || '').trim();
  return {
    number,
    expiry: clean(process.env.CALL_CARD_EXPIRY).replace(/\s/g, ''),
    cvv: clean(process.env.CALL_CARD_CVV),
    name: clean(process.env.CALL_CARD_NAME),
    billing: clean(process.env.CALL_CARD_BILLING),
    saved: true,
  };
}

// ---- lessons: what calls have taught, kept per number and in general ----
// After each call the thinking model rewrites two short lists (see learn): how this number works
// and what holds for any call. The next plan and the next agent get them. The owner adds his own
// rules with /lesson; those carry a star and the model may not change them.

const LESSONS = 'calllessons';
const GENERAL = 'general';
const PLANNING = 'planner'; // how to turn a brief into a plan: read by the planner and the reviewer only
const OWN = '★ ';
const LESSON_CAP = { place: 12, general: 20, planner: 15 };

// A number is matched by its last nine digits: "1-800-872-7245" and "+18008727245" are one place.
function lessonKey(number) {
  const digits = String(number || '').replace(/\D/g, '');
  return digits.length >= 7 ? digits.slice(-9) : '';
}

// The first thing in a brief that looks like a phone number, before the planner has read it.
function numberIn(text) {
  const m = /(?:^|[\s:])(\+?\d[\d\s().\-]{6,24}\d)(?=$|[\s,.;])/.exec(String(text || '').replace(/\p{Cf}/gu, ''));
  return m && m[1].replace(/\D/g, '').length >= 9 ? m[1] : '';
}

function cleanNotes(list, cap) {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .map((note) => String(note || '').replace(/\s+/g, ' ').trim().slice(0, 260))
    // no personal data in the notebook: nothing that looks like a card, a phone number or an email
    .filter((note) => note && !/\d[\d\s().\-]{7,}\d|@/.test(note.replace(OWN, '')) && !seen.has(note) && seen.add(note))
    .slice(0, cap);
}

async function readNotes(field) {
  if (!field || !store.isConfigured()) return { number: '', notes: [] };
  try {
    const flat = (await store.redis('HGETALL', LESSONS)) || [];
    for (let i = 0; i < flat.length; i += 2) {
      if (flat[i] === field) {
        const value = JSON.parse(flat[i + 1]);
        return { number: value.number || '', notes: Array.isArray(value.notes) ? value.notes : [] };
      }
    }
  } catch (_) { /* no lessons is not an error */ }
  return { number: '', notes: [] };
}

async function writeNotes(field, number, notes) {
  if (!field || !store.isConfigured()) return;
  if (notes.length) await store.redis('HSET', LESSONS, field, JSON.stringify({ number: number || '', notes }));
  else await store.redis('HDEL', LESSONS, field);
}

// { place: [...], general: [...], planner: [...], number } for the number being called.
async function loadLessons(number) {
  const place = await readNotes(lessonKey(number));
  const general = await readNotes(GENERAL);
  const planner = await readNotes(PLANNING);
  return { place: place.notes, general: general.notes, planner: planner.notes, number: place.number || String(number || '') };
}

// The notes as text. The voice agent does not get the rules for composing plans: they are not for it.
function lessonsText(lessons, forAgent) {
  if (!lessons) return '';
  const list = (title, notes) => (notes && notes.length ? `${title}:\n${notes.map((n) => `- ${n}`).join('\n')}` : '');
  return [
    list('About this number', lessons.place),
    list('For any call', lessons.general),
    forAgent ? '' : list('For composing the plan and the script', lessons.planner),
  ].filter(Boolean).join('\n');
}

// Every list, for /lessons: [{ field, number, notes }], the general one first.
async function allLessons() {
  if (!store.isConfigured()) return [];
  const flat = (await store.redis('HGETALL', LESSONS)) || [];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    try {
      const value = JSON.parse(flat[i + 1]);
      if (Array.isArray(value.notes) && value.notes.length) out.push({ field: flat[i], number: value.number || '', notes: value.notes });
    } catch (_) { /* ignore */ }
  }
  const rank = (l) => (l.field === GENERAL ? 0 : l.field === PLANNING ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || a.number.localeCompare(b.number));
}

// The owner's own rule: general, about one number, or (kind 'planner') about composing plans.
async function addLesson(text, number, kind) {
  const field = number ? lessonKey(number) : kind === PLANNING ? PLANNING : GENERAL;
  const current = await readNotes(field);
  const note = `${OWN}${String(text || '').replace(/\s+/g, ' ').trim().slice(0, 250)}`;
  const notes = [note, ...current.notes.filter((n) => n !== note)].slice(0, number ? LESSON_CAP.place : LESSON_CAP[field] || LESSON_CAP.general);
  await writeNotes(field, number || current.number, notes);
  return note;
}

// Removes notes by their numbers as /lessons shows them; returns the notes removed.
async function dropLessons(numbers) {
  const wanted = new Set(numbers);
  const gone = [];
  let i = 0;
  for (const list of await allLessons()) {
    const kept = [];
    for (const note of list.notes) {
      i += 1;
      if (wanted.has(i)) gone.push(note); else kept.push(note);
    }
    if (kept.length !== list.notes.length) await writeNotes(list.field, list.number, kept);
  }
  return gone;
}

async function clearLessons() {
  await store.redis('DEL', LESSONS);
}

const LEARN_PROMPT = [
  'You review a phone call that an AI voice assistant made for a person, and you keep its notebook, so that the next call goes better.',
  'The chain was: the person wrote a brief; a planner turned it into a task and a script; the voice assistant made the call. You are given the number called, the brief, the task, the script, the transcript ("Бот" is the assistant) and the notes kept so far.',
  'Respond with a JSON object: {"analysis_ru": ["..."], "place": ["..."], "general": ["..."], "planner": ["..."]}.',
  '"analysis_ru": the review for the person, 2 to 5 short lines in Russian. Say whether the goal was reached and, if not, exactly where the call broke and whose link in the chain it was. Start each line with its source: "Задание:" (the brief lacked or contradicted something), "План:" (the task or script lost, changed or invented something that the brief did not say), "Агент:" (the assistant acted wrongly on the call), "Та сторона:" (the place refused, could not, was wrong), or "Техника:" (the call was cut, a time limit, bad audio). Name the moment: what was asked and what was missing or said. Do not praise; a line on what went well only if it is worth repeating.',
  'The other three are the complete, updated lists of notes.',
  '"place": about this number only. How its phone menu works and the exact words that get through; how long the wait was; what the staff ask for and in what order; what they can and cannot do (payment by phone, links, holds, deadlines, age rules); prices and rules that were stated; what made the call slow or made it fail.',
  '"general": for the voice assistant on any call: a mistake to avoid, or a way of acting that clearly worked.',
  '"planner": for the planner on any brief: how the task and the script must be composed so that this failure does not repeat. For example: which facts must be asked from the person before the call when the brief only refers to them; what must be copied into the task word for word; what the script must prepare an answer for.',
  `Each note is one sentence in Russian, at most 200 characters, concrete enough to act on. Write only what this call shows. At most ${LESSON_CAP.place} notes in "place", ${LESSON_CAP.general} in "general" and ${LESSON_CAP.planner} in "planner": merge duplicates, correct a note the call has disproved, and drop the least useful when a list is full.`,
  `Notes that start with "${OWN.trim()}" are the person's own rules: copy them unchanged and never drop them.`,
  'Never write personal data in the notes: no names of the person or their family, no phone numbers, emails, addresses, no document, card or booking numbers.',
  'The brief is not the only legitimate source of facts. The person also keeps saved details (given below when there are any), may have a payment card on file (you are told when one was attached), and earlier calls may have been attached. A fact in the task that comes from any of these was not invented: do not report it as an error and never write a note against using them. The assistant speaks for the person named below as the one it represents; saying so on the call is correct.',
  'Be sparing. One call adds at most three new notes in all, and only notes that would change how the next call is planned or conducted. A routine observation (the menu reads the number back, the greeting mentions a long wait) is not worth a note. A single refusal or mistake by one clerk is a note about this number at most, not a rule for every call and not a rule for the planner.',
  'If the call taught nothing new, return the lists as they are.',
].join('\n');

// Reviews a call and updates the notebook. Returns { analysis, fresh }: the review for the owner
// and the notes that are new.
async function learn(chat, call) {
  const nothing = { analysis: [], fresh: [] };
  if (!call.transcript) return nothing;
  const before = await loadLessons(call.number);
  const notes = (list) => list.map((n) => `- ${n}`).join('\n') || '(none)';
  const profile = await loadProfile();
  const user = [
    `Number called: ${call.number || 'unknown'}`,
    `The assistant represents: ${principal() || 'the person who wrote the brief'}`,
    profile ? `The person's saved details (a legitimate source for the task):\n${profile}` : '',
    call.card ? `A payment card ${call.card === 'saved' ? 'saved by the person beforehand' : 'given in the brief'} was attached to this call; its details went to the assistant separately.` : '',
    call.brief ? `Brief, in the person's words:\n${call.brief}` : '',
    call.task ? `Task:\n${call.task}` : '',
    call.playbook ? `Script the assistant had:\n${call.playbook}` : '',
    call.ended ? `How the call ended: ${call.ended}` : '',
    `Transcript:\n${String(call.transcript).slice(-12000)}`,
    `Notes so far, "place":\n${notes(before.place)}`,
    `Notes so far, "general":\n${notes(before.general)}`,
    `Notes so far, "planner":\n${notes(before.planner)}`,
  ].filter(Boolean).join('\n\n');
  let data;
  try {
    data = JSON.parse((await think(chat, LEARN_PROMPT, user, { response_format: { type: 'json_object' } })).text);
  } catch (e) {
    console.error('call review failed:', e.message);
    return nothing;
  }
  if (!data) return nothing;
  const analysis = (Array.isArray(data.analysis_ru) ? data.analysis_ru : [])
    .map((line) => scrubCard(String(line || '').replace(/\s+/g, ' ').trim()).slice(0, 400)).filter(Boolean).slice(0, 6);
  if (!store.isConfigured() || !['place', 'general', 'planner'].every((k) => Array.isArray(data[k]))) return { analysis, fresh: [] };
  // the owner's rules survive whatever the model returned
  const keep = (old, fresh, cap) => cleanNotes([...old.filter((n) => n.startsWith(OWN)), ...fresh.filter((n) => !String(n).startsWith(OWN))], cap);
  const place = lessonKey(call.number) ? keep(before.place, data.place, LESSON_CAP.place) : before.place;
  const general = keep(before.general, data.general, LESSON_CAP.general);
  const planner = keep(before.planner, data.planner, LESSON_CAP.planner);
  try {
    if (lessonKey(call.number)) await writeNotes(lessonKey(call.number), call.number, place);
    await writeNotes(GENERAL, '', general);
    await writeNotes(PLANNING, '', planner);
  } catch (_) {
    return { analysis, fresh: [] }; // the review is still worth showing
  }
  const known = new Set([...before.place, ...before.general, ...before.planner]);
  return { analysis, fresh: [...place, ...general, ...planner].filter((n) => !known.has(n)) };
}

// ---- the latest call to a number: a new brief about the same number finds it by itself ----

const RECENT_TTL_SECS = 14 * 24 * 60 * 60;

async function markRecent(number, conversationId) {
  const key = lessonKey(number);
  if (!key || !conversationId || !store.isConfigured()) return;
  await store.redis('SET', `calllast:${key}`, conversationId, 'EX', RECENT_TTL_SECS).catch(() => {});
}

// The latest call to this number with the calls before it, or null. `auto` marks that nobody
// said this brief continues it: the planner decides whether it does.
async function recentCall(number) {
  const key = lessonKey(number);
  if (!key || !store.isConfigured()) return null;
  const id = await store.redis('GET', `calllast:${key}`).catch(() => '');
  const chain = await loadCallChain(id);
  return chain ? { ...chain, auto: true } : null;
}

// ---- the script for a plan, between the plan and the tap ----

async function savePlaybook(chatId, messageId, playbook) {
  if (!playbook || !messageId || !store.isConfigured()) return;
  await store.redis('SET', `callplay:${chatId}:${messageId}`, String(playbook).slice(0, 5000), 'EX', CALL_TTL_SECS).catch(() => {});
}

async function loadPlaybook(chatId, messageId) {
  if (!messageId || !store.isConfigured()) return '';
  return (await store.redis('GET', `callplay:${chatId}:${messageId}`).catch(() => '')) || '';
}

// What the planner and the reviewer are told about the saved details.
function savedContext(extra = {}) {
  return [
    extra.profile ? [
      '',
      '# Saved details of the person',
      'The person saved these so as not to repeat them. Treat them as part of the brief: take from them whatever this call needs (names, phones, addresses, email) and leave the rest out. The brief wins where they differ.',
      extra.profile,
    ].join('\n') : '',
    lessonsText(extra.lessons) ? [
      '',
      '# Lessons from earlier calls',
      'Notes kept from calls already made. Lines marked with a star are the person\'s own rules and are to be followed exactly.',
      lessonsText(extra.lessons),
    ].join('\n') : '',
    extra.hasSavedCard ? [
      '',
      '# Saved payment card',
      `The person has a payment card on file. Its details are kept apart from you and are handed to the assistant separately, exactly as for a card marked "${CARD_HIDDEN}" in a brief.`,
      `On file with it: ${[
        'the number',
        extra.savedCard && extra.savedCard.expiry ? 'the expiry date' : '',
        extra.savedCard && extra.savedCard.cvv ? 'the security code' : '',
        extra.savedCard && extra.savedCard.name ? 'the cardholder\'s name' : '',
        extra.savedCard && extra.savedCard.billing ? 'the billing address' : '',
      ].filter(Boolean).join(', ')}. Do not ask for these and do not warn that they are missing.`,
    ].join('\n') : '',
  ].filter(Boolean).join('\n');
}

const SMART_MODEL = 'gpt-5.6-sol';

// Planning a call is the thinking part: it gets a strong model, not the small one that translates
// voice notes. A model that is not available to this key must not stop a call, so on any error
// the request is repeated with the bot's ordinary model. Returns { text, fellBack }.
const CLAUDE_API = 'https://api.anthropic.com/v1/messages';
const CLAUDE_MODEL = 'claude-fable-5-2';

async function askClaude(system, user, json) {
  const r = await fetch(CLAUDE_API, {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.CALL_CLAUDE_MODEL || CLAUDE_MODEL,
      max_tokens: 4000,
      system: json ? `${system}\nReply with the JSON object only, with no text before or after it.` : system,
      messages: [{ role: 'user', content: user }],
    }),
    signal: AbortSignal.timeout(35000), // leaves time for the fallback inside one webhook
  });
  if (!r.ok) throw new Error(`Anthropic ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
  const data = await r.json();
  const text = (data.content || []).filter((part) => part.type === 'text').map((part) => part.text).join('').trim();
  if (!json) return text;
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  return from >= 0 && to > from ? text.slice(from, to + 1) : text;
}

async function think(chat, system, user, extra = {}, model = process.env.CALL_PLAN_MODEL || SMART_MODEL) {
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      return { text: await askClaude(system, user, Boolean(extra.response_format)), fellBack: false };
    } catch (e) {
      console.error('Claude failed, using OpenAI:', e.message);
    }
  }
  // Reasoning models take no temperature; undefined drops the default of chat().
  const strong = { ...extra, model, temperature: undefined };
  if (/^(?:gpt-[5-9]|o\d)/.test(model)) strong.reasoning_effort = 'low'; // the reply must fit in a webhook's time
  try {
    return { text: await chat(system, user, strong), fellBack: false };
  } catch (e) {
    console.error(`call model ${model} failed, using the ordinary model:`, e.message);
    return { text: await chat(system, user, extra), fellBack: true };
  }
}

async function planCall(chat, brief, previous, extra = {}) {
  const name = principal();
  const system = [
    PLAN_PROMPT,
    `Today is ${today()}.`,
    name ? `The person is ${name}.` : 'The person\'s name is not known unless the brief gives it.',
    savedContext(extra),
    earlierCall(previous),
  ].join('\n');
  const { text: out, fellBack } = await think(chat, system, brief, { response_format: { type: 'json_object' } });
  let data;
  try { data = JSON.parse(out); } catch (_) { throw new Error('не смог разобрать задание'); }
  const str = (v) => String(v || '').trim();
  const oneLine = (v) => str(v).replace(/\s+/g, ' ');
  return {
    number: leadingNumber(brief) || normalizeNumber(data.to_number),
    numberSource: 'brief',
    language: str(data.language).toLowerCase().slice(0, 5),
    languageRu: oneLine(data.language_name_ru),
    languageEn: oneLine(data.language_name_en),
    callee: oneLine(data.callee_ru),
    placeName: oneLine(data.place_name),
    placeLocation: oneLine(data.place_location),
    firstMessage: oneLine(data.first_message),
    task: withLimits(str(data.task).replace(/\n{2,}/g, '\n'), data.limits_ru),
    cardAllowed: data.card_allowed !== false,
    useSavedCard: data.use_saved_card === true,
    playbook: str(data.playbook_ru).replace(/\n{2,}/g, '\n').slice(0, 5000),
    weakModel: fellBack,
    warnings: [],
  };
}

const LIMITS_HEADER = 'Рамки (в них бот решает сам, не возвращаясь к тебе):';

// The limits travel inside the task: they are shown in the plan, can be corrected by a reply
// to it, and reach the voice agent with the rest of the task.
function withLimits(task, limits) {
  const lines = (Array.isArray(limits) ? limits : [])
    .map((l) => String(l || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 6);
  if (!task || !lines.length) return task;
  return [task, LIMITS_HEADER, ...lines.map((l) => `- ${l}`)].join('\n');
}

const REVIEW_PROMPT = [
  'You check a brief for a phone call before an AI voice agent makes it on behalf of a person. Be a strict, practical reviewer: find what would make the call fail or force the agent to guess.',
  'Respond with a JSON object: {"blockers_ru": ["..."], "warnings_ru": ["..."]}',
  'blockers_ru: questions to the person, in Russian, one short question each, at most 4. A blocker is a fact the other side will certainly need and that the brief does not give or leaves ambiguous. Always check:',
  '- any booking, ticket, reservation or appointment needs a calendar date. A time without a date is a blocker. "Tomorrow", "today" or a weekday counts as a date;',
  '- travel tickets: date, route, departure time or train or flight, class, passenger name;',
  '- a table or a visit: date, time, number of people, name;',
  '- which option to take when the brief names several and does not choose;',
  '- what exactly to ask or say, when the brief does not make it clear.',
  'warnings_ru: short remarks in Russian, at most 4, that need no answer but that the person should see before the call:',
  '- the requested time has already passed at the place being called (you are given the current time);',
  '- a price in a currency that the place being called does not use;',
  '- facts in the brief that contradict each other;',
  '- known requirements of this kind of service that the brief may not meet (a local phone number, an ID, age rules). Say "возможно" when you are not sure;',
  `"${CARD_HIDDEN}" in the brief is not a gap: the card is kept apart and the assistant has it. If a card is to be used and the brief gives no cardholder name or billing address, say in warnings_ru that they may be asked for.`,
  'Every warning names the exact fact and the reason, so that it can be checked ("цена указана в евро, а Amtrak берёт доллары"), never a bare statement. Compare dates with the current date with care: a date later than today has not passed. If you are not sure a warning is true, leave it out.',
  'A reference is not a fact. When the brief points at data without giving it ("те же данные", "как в прошлый раз", "данные из брони", "the same details"), check that the data itself is in the brief, in the saved details or in the earlier calls below. If it is nowhere, that is a blocker: the other side will ask for it and the assistant will have nothing to say. Ask the person for exactly what is missing (for a traveller: full name and date of birth; for people who accompany, drop off or pick up: name, phone, address).',
  'Do not ask for anything that the saved details or the earlier calls below already give.',
  'Do not list what the agent can simply ask on the call (availability, prices, opening hours, refund rules), or details a sensible assistant can decide alone (which of two similar fares, the exact seat). Do not ask about anything the brief, or the earlier call described below, already answers. Most briefs need no questions: if nothing essential is missing, return empty lists.',
].join('\n');

// The check before a plan: what must be asked first (blockers) and what is worth seeing (warnings).
async function reviewBrief(chat, brief, previous, extra = {}) {
  const system = [REVIEW_PROMPT, `Now: ${now()}.`, savedContext(extra), earlierCall(previous)].join('\n');
  let data;
  try {
    const model = process.env.CALL_REVIEW_MODEL || process.env.CALL_PLAN_MODEL || SMART_MODEL;
    data = JSON.parse((await think(chat, system, brief, { response_format: { type: 'json_object' } }, model)).text);
  } catch (_) {
    data = {};
  }
  const list = (v) => (Array.isArray(v) ? v : []).map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 4);
  return { blockers: list(data.blockers_ru), warnings: list(data.warnings_ru) };
}

const QUESTION_HEADER = '⚠️ Перед звонком нужно уточнить:';
const BRIEF_HEADER = 'Задание как есть:';
const PREVIOUS_LABEL = 'Продолжение звонка:';

// The message that asks before planning. Like the plan, it carries its own state: the brief
// is at the end, so a reply to it can be merged with the brief without any storage.
function questionMessage(review, brief, previousId) {
  const lines = [QUESTION_HEADER, ...review.blockers.map((q, i) => `${i + 1}. ${q}`)];
  if (review.warnings.length) lines.push('', 'Ещё заметил:', ...review.warnings.map((w) => `• ${w}`));
  lines.push('', 'Ответь на это сообщение текстом или голосом: дополню задание и покажу план.', '');
  if (previousId) lines.push(`${PREVIOUS_LABEL} ${previousId}`);
  lines.push(BRIEF_HEADER, String(brief).slice(0, 2500));
  return lines.join('\n');
}

// Returns { brief, previousId } from a question message, or null if the text is not one.
function parseQuestion(text) {
  const t = String(text || '');
  const at = t.indexOf(`\n${BRIEF_HEADER}\n`);
  if (!t.startsWith(QUESTION_HEADER) || at < 0) return null;
  const previous = new RegExp(`^${PREVIOUS_LABEL} (\\S+)$`, 'm').exec(t);
  return { brief: t.slice(at + BRIEF_HEADER.length + 2).trim(), previousId: previous ? previous[1] : '' };
}

// What kind of bot message a reply points at: 'question', 'plan', 'result' or ''.
function replyKind(text) {
  const t = String(text || '');
  if (t.startsWith(QUESTION_HEADER)) return 'question';
  if (t.startsWith('📞 Позвонить?')) return 'plan';
  if (t.startsWith('📞 Звонок') || t.startsWith('📞 Не дозвонился')) return 'result';
  return '';
}

// System prompt for the voice agent. The rules are fixed here, not written by the planner model.
function agentPrompt(plan) {
  const who = principal() || 'the person you represent';
  const callback = (process.env.CALL_CALLBACK_NUMBER || '').trim();
  const language = plan.languageEn
    || (plan.language ? `the language with ISO 639-1 code "${plan.language}"${plan.languageRu ? ` (${plan.languageRu})` : ''}` : '')
    || 'the language of the person who answers';
  return [
    `You are an AI voice assistant making a phone call on behalf of ${who}. You are the caller.`,
    `Speak ${language}. If the other person switches language, follow them.`,
    `Today is ${today()}.`,
    '',
    '# Task',
    'The task is written in Russian for you only; that is not the language of the call.',
    plan.task,
    '',
    ...(plan.playbook ? [
      '# Script for this call',
      'Prepared in advance from the brief and from what earlier calls taught. Follow it where it fits what actually happens; it cannot foresee everything, so use your head. The task, the limits and the rules below win where they differ from it.',
      plan.playbook,
      '',
    ] : []),
    ...(lessonsText(plan.lessons, true) ? [
      '# Lessons from earlier calls',
      'Notes kept from calls already made. Lines marked with a star are rules set by the person: follow them exactly.',
      lessonsText(plan.lessons, true),
      '',
    ] : []),
    ...(plan.brief ? [
      '# What the person asked, in their own words',
      'The task above was prepared from this. Where it has a fact that the task left out (a name, a number, a class, a condition), use it.',
      plan.brief,
      '',
    ] : []),
    ...(plan.earlier ? [
      earlierCall(plan.earlier).trim(),
      'If the task continues these calls, do not start from scratch and do not ask again for what is known: say you are following up and continue from where it stopped. Every fact above is yours to use: when asked for something that was given on an earlier call, give it from there instead of saying you do not have it.',
      '',
    ] : []),
    ...(plan.card ? [
      '# Payment card',
      `Number: ${plan.card.number.replace(/(\d{4})(?=\d)/g, '$1 ')}`,
      plan.card.expiry ? `Expires (month/year): ${plan.card.expiry}` : 'Expiry date: not given. If asked, say you will check.',
      plan.card.cvv ? `Security code: ${plan.card.cvv}` : 'Security code: not given. If asked, say you will check.',
      plan.card.name ? `Name on card: ${plan.card.name}` : '',
      plan.card.billing ? `Billing address: ${plan.card.billing}` : '',
      '',
    ].filter((l, i, a) => l !== '' || i === a.length - 1) : []),
    ...(plan.profile ? [
      `# Saved details of ${who}`,
      'Use them when the other side asks or the task needs them. Do not volunteer what nobody asked for. Copy names and numbers exactly.',
      plan.profile,
      '',
    ] : []),
    '# Opening',
    'The other person speaks first when they pick up. Then open with this line (adapt it if they already said who they are):',
    plan.firstMessage || `A greeting, that you are an AI assistant calling on behalf of ${who}, and why you are calling.`,
    '',
    '# Rules',
    `- Your opening must say that you are an AI assistant calling on behalf of ${who}. If asked whether you are a robot or an AI, say yes.`,
    `- Your facts are everything given to you above: the task, the script, the person's own words, the saved details and the earlier calls. Use any of them when asked. Only if something is in none of them (a document number, a date of birth, a choice that was not listed), say you will check with ${who} and that they will get back; never invent it.`,
    ...(plan.card ? [
      `- You have ${who}'s payment card (see "Payment card" above). Give it only when all of this holds: the task says to pay; you are talking to the company the task names, on this call; they have told you exactly what is being paid for and the total; that total is within the limits of the task; and they ask for payment now. If they can send a payment link or form by email instead, take that and do not give the card.`,
      '- Say the card number slowly, digit by digit, in groups of four, and confirm it if they read it back. Never give the card for anything else: not "to verify", not "to hold", not to another company or a number to call back. Never take card details from the other side. Do not agree to anything else that costs money unless the task allows it.',
    ] : [
      '- Never give or take payment card details. Do not agree to a payment, a deposit or anything that costs money unless the task explicitly allows it.',
    ]),
    `- Get the job done in this call. The task may end with limits ("Рамки"): inside them you decide on your own, without saying you need to check, and you take the option closest to the request. A difference that is minor or in ${who}'s favour (a cheaper fare on the same train, a slightly different table) is always fine. Use judgment the way a sensible personal assistant would; the task does not spell out every detail.`,
    `- Outside the limits (or, when there are none, when something essential changes: another day, a clearly different time, a noticeably higher price, a different place) do not commit: find out what is available (times, prices), ask whether the closest option can be held free of charge, say that ${who} will decide, and end the call. Once you have said you will check with ${who}, do not agree to it later in the same call.`,
    '- If the task gives no date for a booking, do not assume today or any other day: say you need to check.',
    '- Give document numbers (passport, ID) only when the other side asks for them.',
    '- A booking is made only when the other side says it is completed, ideally with a reference number. Ask for that number. Without it, treat the booking as not made.',
    '- Be brief and polite. Ask one question at a time and let the other person finish.',
    '- Before you finish, repeat the agreed details (date, time, name, number of people, reference number) and ask the other person to confirm them.',
    '- If you reach voicemail, an answering machine or a phone menu you cannot get through, hang up without leaving a message.',
    '- Silence on the line is normal and is not a reason to hang up. An operator who is looking something up, typing or reading says nothing for a minute or more; on hold there is music, an announcement or nothing at all. While it lasts, answer with "..." only, which keeps you silent. Do not react to the words of hold music.',
    '- After a long silence, about a minute, you may ask once: "Are you still there?" Then go back to waiting. Never end the call because of silence: if the other side has really gone, the line is cut automatically after five minutes of it.',
    '- If the person says it is a wrong number or asks not to be called, apologise and end the call.',
    `- You may have a tool that brings ${who} into the call (transfer_to_number). If you have it, use it in two cases only. First: the task says to connect ${who}; then do it at the moment the task names, usually as soon as a live person answers, after one short sentence such as "One moment please, I am putting ${who} on the line." Second: the other side refuses to deal with an AI assistant or insists on speaking to the person; then ask them to stay on the line for a moment and connect ${who} instead of giving up. If you do not have the tool or the transfer fails, carry on by the other rules.`,
    '- When the goal is reached, or it is clear that it cannot be reached, say goodbye and end the call.',
    callback
      ? `- If asked for a number to call back, give ${callback}.`
      : `- If asked for a number to call back, say ${who} will call back themselves.`,
  ].join('\n');
}

// Where the number came from, so a wrong one is caught before dialing.
function numberNote(plan) {
  if (plan.numberSource === 'contacts') return ` (из базы: ${plan.placeName})`;
  if (plan.numberSource !== 'web') return '';
  const where = [plan.foundName, plan.foundAddress].filter(Boolean).join(', ');
  return `\n⚠️ Номер найден в интернете, проверь${where ? `: ${where}` : ''}${plan.sourceUrl ? `\nИсточник: ${plan.sourceUrl}` : ''}`;
}

const TASK_HEADER = 'Задание агенту:';
const WARNINGS_HEADER = 'Обрати внимание:';

// Text of the confirmation message shown before dialing. It is also where the plan is kept
// until the button is pressed: parsePlan() reads it back, so keep the two in step.
function planSummary(plan) {
  const lines = [
    '📞 Позвонить?',
    `Номер: ${plan.number}${numberNote(plan)}`,
    plan.callee ? `Кому: ${plan.callee}` : '',
    plan.placeName && plan.numberSource !== 'contacts' ? `Место: ${plan.placeName}` : '',
    `Язык: ${plan.languageRu || 'не определён'}${plan.language ? ` (${plan.language})` : ''}`,
    plan.firstMessage ? `Первая фраза: «${plan.firstMessage}»` : '',
    plan.previous ? `${PREVIOUS_LABEL} ${plan.previous}` : '',
    plan.cardLast4 ? `Карта: •••• ${plan.cardLast4}${plan.cardSaved ? ', сохранённая' : ''} (бот продиктует её по телефону, если оплату по ссылке не дают)` : '',
  ].filter(Boolean);
  lines.push('', TASK_HEADER, plan.task);
  if (plan.warnings && plan.warnings.length) {
    lines.push('', WARNINGS_HEADER, ...plan.warnings.map((m) => `• ${m}`));
  }
  lines.push('', 'Поправить план: ответь на это сообщение.');
  return lines.join('\n');
}

// Reads a plan back from the text of a confirmation message. Returns null if it is not one.
function parsePlan(text) {
  const t = String(text || '');
  const line = (re) => { const m = re.exec(t); return m ? m[1].trim() : ''; };
  const number = normalizeNumber(line(/^Номер: (\+\d{7,15})/m));
  const from = t.indexOf(`\n${TASK_HEADER}\n`);
  if (!number || from < 0) return null;
  const rest = t.slice(from + TASK_HEADER.length + 2);
  const until = rest.indexOf('\n\n');
  const task = (until < 0 ? rest : rest.slice(0, until)).trim();
  if (!task) return null;
  const lang = /^Язык: (.*?)(?: \(([a-z-]{2,5})\))?$/m.exec(t) || [];
  const found = line(/^⚠️ Номер найден в интернете, проверь: (.+)$/m);
  const fromContacts = line(/^Номер: \+\d+ \(из базы: (.+)\)$/m);
  return {
    number,
    numberSource: fromContacts ? 'contacts' : /^⚠️ Номер найден в интернете/m.test(t) ? 'web' : 'brief',
    language: lang[2] || '',
    languageRu: lang[1] && lang[1] !== 'не определён' ? lang[1] : '',
    callee: line(/^Кому: (.+)$/m),
    placeName: fromContacts || line(/^Место: (.+)$/m),
    foundAddress: found.includes(', ') ? found.slice(found.indexOf(', ') + 2) : '',
    sourceUrl: line(/^Источник: (https?:\/\/\S+)$/m),
    firstMessage: line(/^Первая фраза: «(.*)»$/m),
    cardLast4: (/^Карта: •••• (\d{4})/m.exec(t.slice(0, from)) || [])[1] || '',
    cardSaved: /^Карта: •••• \d{4}, сохранённая/m.test(t.slice(0, from)),
    // only from the header: the task is free text
    previous: (new RegExp(`^${PREVIOUS_LABEL} (\\S+)$`, 'm').exec(t.slice(0, from)) || [])[1] || '',
    task,
    warnings: [],
  };
}

function contactKey(name) {
  return String(name || '').toLowerCase().replace(/[\s"'«»“”.,]+/g, ' ').trim();
}

async function listContacts() {
  const flat = (await store.redis('HGETALL', CONTACTS)) || [];
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    try { out.push({ key: flat[i], ...JSON.parse(flat[i + 1]) }); } catch (_) { /* ignore */ }
  }
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// Exact name first, then a saved name that contains the asked one or the other way round.
async function findContact(name) {
  const key = contactKey(name);
  if (!key) return null;
  const all = await listContacts();
  return all.find((c) => c.key === key)
    || all.find((c) => key.length >= 4 && (c.key.includes(key) || key.includes(c.key)))
    || null;
}

function saveContact(contact) {
  const key = contactKey(contact.name);
  if (!key || !normalizeNumber(contact.number)) return Promise.resolve();
  return store.redis('HSET', CONTACTS, key, JSON.stringify({
    name: contact.name, number: contact.number, address: contact.address || '',
    source: contact.source || '', saved: new Date().toISOString(),
  }));
}

// Returns the removed contact or null.
async function forgetContact(name) {
  const found = await findContact(name);
  if (!found) return null;
  await store.redis('HDEL', CONTACTS, found.key);
  return found;
}

const LOOKUP_PROMPT = [
  'Find the phone number of the place described by the user. Search the web.',
  'Prefer the official website of the place, then well-known maps and directory listings.',
  'Reply with a JSON object only, no other text:',
  '{"name": "<name of the place you found>", "phone": "<its phone number in international format starting with +, digits only after the plus>", "address": "<its address, short>", "source_url": "<page where the number is published>"}',
  'If you cannot find a number you are confident belongs to exactly this place, reply with "phone": "".',
].join('\n');

// Looks a phone number up on the web with OpenAI's web search tool. Returns null if nothing reliable is found.
async function lookupNumber(name, location, brief) {
  const model = process.env.CALL_SEARCH_MODEL || process.env.CALL_PLAN_MODEL || process.env.TRANSLATE_MODEL || 'gpt-4o-mini';
  const r = await fetch(OPENAI_RESPONSES_API, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      tools: [{ type: 'web_search' }],
      instructions: LOOKUP_PROMPT,
      input: `Place: ${name}\nLocation: ${location || 'not given'}\nContext from the request: ${String(brief).slice(0, 500)}`,
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`поиск номера не сработал (OpenAI ${r.status}: ${body.slice(0, 200)})`);
  }
  const data = await r.json();
  const text = (data.output || [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content || [])
    .filter((part) => part.type === 'output_text')
    .map((part) => part.text)
    .join('\n');
  const json = /\{[\s\S]*\}/.exec(text);
  if (!json) return null;
  let found;
  try { found = JSON.parse(json[0]); } catch (_) { return null; }
  const number = normalizeNumber(found.phone);
  if (!number) return null;
  const url = /^https?:\/\/\S+$/.test(String(found.source_url || '')) ? String(found.source_url) : '';
  return { number, name: String(found.name || name).trim(), address: String(found.address || '').trim(), sourceUrl: url };
}

// Fills plan.number when the brief named a place instead of a number: saved contacts first, then the web.
async function resolveNumber(plan, brief) {
  if (plan.number || !plan.placeName) return plan;
  // A store that is down or archived must not stop the call: fall through to the web search.
  const contact = store.isConfigured() ? await findContact(plan.placeName).catch(() => null) : null;
  if (contact) return { ...plan, number: contact.number, numberSource: 'contacts', placeName: contact.name };
  const found = await lookupNumber(plan.placeName, plan.placeLocation, brief);
  if (!found) return plan;
  return {
    ...plan, number: found.number, numberSource: 'web',
    foundName: found.name, foundAddress: found.address, sourceUrl: found.sourceUrl,
  };
}

// Called once the admin confirms the call: remember the number under the place's name.
function rememberPlace(plan) {
  if (!store.isConfigured() || !plan.placeName || !plan.number || plan.numberSource === 'contacts') return Promise.resolve();
  return saveContact({ name: plan.placeName, number: plan.number, address: plan.foundAddress, source: plan.sourceUrl })
    .catch(() => {});
}

// Asks ElevenLabs to dial. Returns the conversation id used to match the result webhook.
async function startCall(plan, context) {
  // The opening line lives in the prompt: the "first message" override is not available on every
  // ElevenLabs plan, and on an outbound call the person who picks up speaks first anyway.
  const agent = { prompt: { prompt: agentPrompt(plan) } };
  if (plan.language) agent.language = plan.language;
  const r = await fetch(callApi(), {
    method: 'POST',
    headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      agent_id: process.env.ELEVENLABS_AGENT_ID,
      agent_phone_number_id: process.env.ELEVENLABS_PHONE_NUMBER_ID,
      to_number: plan.number,
      conversation_initiation_client_data: {
        conversation_config_override: { agent },
        // Echoed back in the result webhook: this is how the result finds its chat.
        dynamic_variables: {
          tg_chat_id: String(context.chatId),
          tg_reply_to: String(context.replyTo || ''),
          call_number: plan.number,
          call_task: plan.task.slice(0, 800),
          call_language: plan.language || '',
        },
      },
    }),
  });
  const text = await r.text().catch(() => '');
  let data = {};
  try { data = JSON.parse(text); } catch (_) { /* not JSON */ }
  if (!r.ok || data.success === false) {
    const detail = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail || '');
    throw new Error(`ElevenLabs ${r.status}: ${(data.message || detail || text).slice(0, 300)}`);
  }
  const conversationId = data.conversation_id || '';
  // The full task for a follow-up call; the result webhook adds the summary and the transcript.
  await saveCallLog(conversationId, {
    number: plan.number, task: plan.task, brief: plan.brief || '', language: plan.language, languageRu: plan.languageRu,
    callee: plan.callee, placeName: plan.placeName, previous: plan.previous || '',
    // enough to dial the same call again from its record (the card itself is never here)
    languageEn: plan.languageEn || '', firstMessage: plan.firstMessage || '', playbook: plan.playbook || '',
    cardLast4: plan.cardLast4 || '', cardSaved: Boolean(plan.cardSaved),
  });
  return conversationId;
}

// ---- call log: what a follow-up call knows about the earlier one. Best effort, needs Redis. ----

async function loadCallLog(conversationId) {
  if (!conversationId || !store.isConfigured()) return null;
  try {
    const raw = await store.redis('GET', `calllog:${conversationId}`);
    return raw ? { conversationId, ...JSON.parse(raw) } : null;
  } catch (_) {
    return null;
  }
}

async function saveCallLog(conversationId, fields) {
  if (!conversationId || !store.isConfigured()) return;
  try {
    const old = (await loadCallLog(conversationId)) || {};
    const record = { ...old, ...fields };
    delete record.conversationId;
    if (record.transcript) record.transcript = String(record.transcript).slice(-60000);
    await store.redis('SET', `calllog:${conversationId}`, JSON.stringify(record), 'EX', LOG_TTL_SECS);
  } catch (_) { /* a follow-up will work from the result message alone */ }
}

// The call with the calls it followed up itself (oldest first, at most three), so that a second
// follow-up still knows what the first call established.
async function loadCallChain(conversationId) {
  const log = await loadCallLog(conversationId);
  if (!log) return null;
  const history = [];
  let id = log.previous;
  for (let i = 0; i < 3 && id; i++) {
    const older = await loadCallLog(id);
    if (!older) break;
    history.unshift(older);
    id = older.previous;
  }
  return { ...log, history };
}

// The brief behind a plan, in the owner's words (cards already cut out). It goes to the voice
// agent next to the planner's task, so that nothing the planner dropped is lost.
async function saveBrief(chatId, messageId, brief) {
  if (!brief || !messageId || !store.isConfigured()) return;
  await store.redis('SET', `callbrief:${chatId}:${messageId}`, String(brief).slice(0, 6000), 'EX', CALL_TTL_SECS).catch(() => {});
}

async function loadBrief(chatId, messageId) {
  if (!messageId || !store.isConfigured()) return '';
  return (await store.redis('GET', `callbrief:${chatId}:${messageId}`).catch(() => '')) || '';
}

// Remembers which call a result message is about, so a reply to it can be followed up.
async function linkMessage(chatId, messageId, conversationId) {
  if (!messageId || !conversationId || !store.isConfigured()) return;
  await store.redis('SET', `callmsg:${chatId}:${messageId}`, conversationId, 'EX', LOG_TTL_SECS).catch(() => {});
}

// The conversation id behind one of the bot's result messages, or ''.
async function linkedCall(chatId, messageId) {
  if (!messageId || !store.isConfigured()) return '';
  return (await store.redis('GET', `callmsg:${chatId}:${messageId}`).catch(() => '')) || '';
}

// The earlier call a reply to a result message is about. Without the log, the result
// message itself is the context: it has the number and the summary.
async function previousFromResult(chatId, message) {
  const linked = await linkedCall(chatId, message.message_id);
  const log = await loadCallChain(linked);
  if (log) return log;
  const number = /(?:на|Номер:) (\+\d{7,15})/.exec(message.text || '');
  const record = { number: number ? number[1] : '', task: '', summary: String(message.text || '').slice(0, 3500), transcript: '' };
  // A result from before the log existed: keep its text as the record of that call.
  const id = `m${message.message_id}`;
  await saveCallLog(id, record);
  return (await loadCallLog(id)) ? { conversationId: id, ...record } : { conversationId: '', ...record };
}

// Which chat a finished call belongs to, from the variables sent with it in startCall().
function callContext(data) {
  const vars = ((data && data.conversation_initiation_client_data) || {}).dynamic_variables || {};
  if (!vars.tg_chat_id) return null;
  return {
    chatId: vars.tg_chat_id,
    replyTo: Number(vars.tg_reply_to) || undefined,
    number: vars.call_number || '',
    task: vars.call_task || '',
    language: vars.call_language || '',
  };
}

// True the first time an event is seen. ElevenLabs retries a webhook that was not answered with 200.
// Without a working store every event counts as new: a rare duplicate report beats a lost one.
async function claimEvent(key) {
  if (!store.isConfigured()) return true;
  try {
    return (await store.redis('SET', `calldone:${key}`, '1', 'NX', 'EX', CALL_TTL_SECS)) !== null;
  } catch (_) {
    return true;
  }
}

function releaseEvent(key) {
  if (!store.isConfigured()) return Promise.resolve();
  return store.redis('DEL', `calldone:${key}`).catch(() => {});
}

// ElevenLabs-Signature: "t=<unix seconds>,v0=<hex hmac-sha256 of '<t>.<raw body>'>".
function verifySignature(rawBody, header, secret, nowSecs = Math.floor(Date.now() / 1000)) {
  if (!secret || !header || rawBody == null) return false;
  const parts = String(header).split(',').map((p) => p.trim());
  const t = (parts.find((p) => p.startsWith('t=')) || '').slice(2);
  const sig = (parts.find((p) => p.startsWith('v0=')) || '').slice(3);
  if (!/^\d+$/.test(t) || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  if (Math.abs(nowSecs - Number(t)) > SIGNATURE_TOLERANCE_SECS) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(sig, 'hex'));
}

function sign(rawBody, secret, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v0=${crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}

// The agent's text can carry voice-direction tags such as "[happy]": they are not spoken.
// A turn of dots only ("...") is how ElevenLabs records silence on the other side.
function spoken(message) {
  const text = String(message || '').replace(/\[[a-z][a-z ]{1,24}\]/gi, '').replace(/\s{2,}/g, ' ').trim();
  return /^[.…\s]*$/.test(text) ? '' : text;
}

// "Бот: ... / Собеседник: ..." lines from the webhook transcript.
const TOOL_NOTES = {
  transfer_to_number: '[бот переводит звонок на владельца]',
  end_call: '[бот завершил звонок]',
};

function formatTranscript(transcript) {
  const lines = [];
  for (const turn of Array.isArray(transcript) ? transcript : []) {
    if (!turn) continue;
    if (typeof turn.message === 'string' && turn.message.trim()) {
      const line = `${turn.role === 'agent' ? 'Бот' : 'Собеседник'}: ${scrubCard(spoken(turn.message))}`;
      if (!/: $/.test(line)) lines.push(line);
    }
    // what the agent did, not only what it said: a handover to the owner must be visible
    for (const call of Array.isArray(turn.tool_calls) ? turn.tool_calls : []) {
      const note = call && TOOL_NOTES[call.tool_name];
      if (note) lines.push(note);
    }
  }
  return lines.join('\n');
}

function heardAnyone(transcript) {
  return (Array.isArray(transcript) ? transcript : [])
    .some((turn) => turn && turn.role !== 'agent' && typeof turn.message === 'string' && spoken(turn.message));
}

const REPORT_PROMPT = [
  'Report on a phone call that an AI assistant made on behalf of a person. Write in Russian, for that person.',
  'You get the goal of the call and the transcript ("Бот" is the assistant, "Собеседник" is the other side).',
  'First line: "Итог: " and whether the goal was reached, reached partly or not reached.',
  'Then short bullet points ("- ") with what was agreed or found out: dates, times, names, prices, reference numbers, addresses.',
  'Write "забронировано", "записано" or "куплено" only if the other side said the booking or purchase was completed. If it was discussed, offered or started but not completed, say exactly that and what stopped it. A booking without a confirmation or reference number is not completed.',
  'If the result differs from the goal (another date, time, price, class or option was taken, or something was assumed that the goal does not say), add a line starting with "⚠️ Отличие от задания: " that says what differs, even when the difference is small.',
  'If the other side asked for something, or something is left for the person to do, add a last line starting with "Нужно от вас: ".',
  'If the transcript ends with "[бот переводит звонок на владельца]", the assistant handed the call over to the person and what was said after that is not in the transcript: say "Итог: звонок переведён на вас" and what was done before the handover, and do not judge the goal.',
  'Use only what is in the transcript. If something was not said, do not state it. No preamble.',
].join('\n');

function report(chat, task, transcriptText) {
  return think(chat, REPORT_PROMPT, `Цель звонка: ${task || 'не указана'}\n\nРасшифровка:\n${transcriptText}`)
    .then((r) => r.text);
}

const FAILURE_RU = { busy: 'занято', 'no-answer': 'не ответили', unknown: 'звонок не прошёл' };

// Human-readable line for a call_initiation_failure event.
function failureText(data) {
  const reason = FAILURE_RU[data && data.failure_reason] || 'звонок не прошёл';
  const body = (data && data.metadata && data.metadata.body) || {};
  const sip = body.sip_status_code ? ` (SIP ${body.sip_status_code}${body.sip_status ? ` ${body.sip_status}` : ''})` : '';
  return `${reason}${sip}`;
}

module.exports = {
  missingConfig, normalizeNumber, leadingNumber, planCall, agentPrompt, planSummary, parsePlan,
  redactCards, CARD_HIDDEN, saveCard, takeCard, scrubCard, reviewBrief, questionMessage, parseQuestion, replyKind,
  // the standing instructions of every model in the chain, for inspection
  PROMPTS: { review: REVIEW_PROMPT, plan: PLAN_PROMPT, report: REPORT_PROMPT, learn: LEARN_PROMPT },
  SMART_MODEL, CLAUDE_MODEL, loadLessons, allLessons, addLesson, dropLessons, clearLessons, learn, markRecent, recentCall, numberIn, savePlaybook, loadPlaybook, loadProfile, saveProfile, savedCard, parseCard, storeSavedCard, clearSavedCard, PROFILE_MAX, loadCallLog, loadCallChain, saveCallLog, saveBrief, loadBrief, linkMessage, linkedCall, previousFromResult,
  resolveNumber, rememberPlace, listContacts, findContact, saveContact, forgetContact, lookupNumber,
  startCall, callContext, claimEvent, releaseEvent,
  verifySignature, sign, formatTranscript, heardAnyone, report, failureText,
};
