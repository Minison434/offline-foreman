'use strict';
// a code check of the manager's choice. A text-only worker (coder, general) answers in the chat: it cannot
// read a project file or write one. When the project agent is on and the person's own words name a file of the project,
// or ask to make or change a file by name, the task is the agent's. Pure functions, apart from looking in the folder.
const fs = require('fs');
const path = require('path');

const EXT = 'js|mjs|cjs|ts|tsx|jsx|py|dart|java|kt|c|h|cpp|hpp|cs|go|rs|rb|php|swift|vue|svelte|json|md|txt|csv|tsv|html|htm|css|scss|yml|yaml|toml|xml|ini|cfg|conf|log|sql|sh|bat|ps1|pdf|docx|xlsx|env|gitignore|lock';
const NAME_RE = new RegExp(`(?<![\\p{L}\\p{N}_@*\\-.\\/\\\\])((?:[\\p{L}\\p{N}_.\\-]*[\\/\\\\])*[\\p{L}\\p{N}_\\-]*(?:\\.[\\p{L}\\p{N}_\\-]+)*\\.(?:${EXT}))(?![\\p{L}\\p{N}_])`, 'giu');
const DOT_FILES = /(^|[/\\])\.(env|gitignore)$/i;
// Names of products and libraries that look like files.
const TECH = new Set(['node.js', 'next.js', 'nuxt.js', 'vue.js', 'react.js', 'express.js', 'nest.js', 'three.js', 'd3.js', 'chart.js', 'p5.js', 'alpine.js', 'ember.js', 'backbone.js']);
const PLAIN_FILES = ['README', 'Makefile', 'Dockerfile', 'LICENSE', 'Procfile'];
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', '.venv', 'venv', '__pycache__', 'build', 'dist']);

const START = '^(?:(?:а|и|ну|так|привет|привіт|hi|hello|hey|слушай|пожалуйста|будь ласка|please)[,!]?\\s+)*';
const END = '(?![\\p{L}\\p{N}])';
const REQUEST_START = new RegExp(`${START}(можешь|можете|мог бы|могли бы|не мог бы|можеш|чи можеш|чи не міг|can you|could you|would you|will you)${END}`, 'iu');
const QUESTION_START = new RegExp(`${START}(как|что|чё|почему|зачем|когда|где|куда|какой|какая|какие|какое|чем|сколько|кто|можно ли|нужно ли|есть ли|стоит ли|подскажи,? (?:как|что|почему)|расскажи,? (?:как|что|почему)|объясни,? (?:что|как|почему|чем|зачем)|як|що|чому|навіщо|коли|де|який|яка|які|чим|скільки|хто|чи|поясни,? (?:що|як|чому)|how|what|why|when|where|which|who|is|are|does|do (?:i|you|we)|can i|should|explain (?:what|how|why))${END}`, 'iu');
// "what is wrong in x, fix it": a request after all
const THEN_ACT = /[,;:—–]\s*(исправь|почини|поправь|сделай|создай|перепиши|обнови|виправ|зроби|створи|fix|make|create|update)(?![\p{L}])/iu;

const ACT = new RegExp(`(?<![\\p{L}])(созда(?:й|йте|ть|ст|ё|е)\\p{L}*|сдела(?:й|йте|ть)|напиш(?:и|ите)|написать|запиш(?:и|ите)|записать|сохран(?:и|ите|ить)|добав(?:ь|ьте|ить)|допиши\\p{L}*|впиши|внеси|исправ(?:ь|ьте|ить)|почини\\p{L}*|поправ(?:ь|ить)|перепиши|обнови\\p{L}*|измени(?:те|ть)?|замени\\p{L}*|переименуй|удали\\p{L}*|положи|выгрузи|сгенерируй|оформи|дополни|нуж(?:ен|на|но|ны)|надо|хочу|створ(?:и|іть|ити|ює)|зроб(?:и|іть|ити)|збереж(?:и|іть)|зберегти|дода(?:й|йте|ти)|виправ\\p{L}*|онови\\p{L}*|зміни\\p{L}*|заміни\\p{L}*|перейменуй|видали\\p{L}*|поклади|згенеруй|потріб(?:ен|на|но|ні)|треба|create[sd]?|make[s]?|write[s]?|save[s]?|add|append|fix|update|change|edit|rename|delete|remove|generate[s]?|put|export|need|want|implement|refactor|build|produce[s]?)(?![\\p{L}])`, 'iu');

// "show it in the chat", "do not touch the files": the person does not want the folder changed
const CHAT_ONLY = [
  /(?<![\p{L}])(покажи|выведи|напиши|дай|ответь|пришли|відповідай|виведи)(?![\p{L}])[^.!?\n]{0,60}?(?<![\p{L}])(в|у) (этом |самом |цьому )?чат[еі]?(?![\p{L}])/iu,
  /(?<![\p{L}])(только|просто|лише|тільки) (в|у) чат[еі]?(?![\p{L}])/iu,
  /(?<![\p{L}])(в|у) чат[еі]?(?![\p{L}])[^.!?\n]{0,30}?(покажи|выведи|напиши|дай)/iu,
  /\b(show|print|answer|paste|reply|write|give)\b[^.!?\n]{0,60}?\bin (the |this )?chat\b/i,
  /\b(only|just) in (the )?chat\b/i,
  /(?<![\p{L}])(не|без)\s+(надо |нужно |треба |потрібно )?(меня|изменя|измени|трога|созда|редактир|запис|сохран|править|правь|зміню|зміни|чіпа|створю|редаг|зберіг)\p{L}*\s+(\p{L}+\s+){0,2}?(файл|нич|ніч)/iu,
  /(?<![\p{L}])(файл\p{L}*|ничего|нічого)\s+(\p{L}+\s+)?не\s+(меняй|изменяй|трогай|создавай|правь|редактируй|записывай|змінюй|чіпай|створюй|міняй)/iu,
  /\b(don'?t|do not|without)\s+(chang|modify|touch|creat|writ|edit|sav|updat)\w*\s+(\w+\s+){0,2}?(files?|anything)\b/i,
];

/** The person's words without pasted blocks, quoted lines, addresses. */
function plain(text) {
  return String(text || '')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/"""[\s\S]*?("""|$)/g, ' ')
    .split('\n').filter((l) => !/^\s*>/.test(l)).join('\n')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')
    .replace(/\S+@\S+\.\p{L}{2,}/gu, ' ')
    .replace(/(?<![\p{L}\p{N}])[\p{L}\p{N}-]+\.(com|org|net|ru|ua|io|dev)(\/\S*)?(?![\p{L}\p{N}])/giu, ' ')
    .replace(/[`«»“”"']/g, ' ');
}

const chatOnly = (text) => CHAT_ONLY.some((re) => re.test(String(text || '')));

/** The sentences that ask for something: plain questions are left to the manager. */
function requests(text, questions = false) {
  return plain(text).split(/(?<=[.!?…])\s+|\n+/).map((s) => s.trim()).filter((s) => {
    if (!s) return false;
    if (questions) return true;
    if (REQUEST_START.test(s) || THEN_ACT.test(s)) return true;
    return !QUESTION_START.test(s) && !/\?\s*$/.test(s.replace(/[,\s]+(ок|ладно|хорошо|добре|ok|okay|right)\s*\?\s*$/iu, '.'));
  });
}

function insideRoot(root, rel) {
  const full = path.resolve(root, rel.replace(/\\/g, '/'));
  const r = path.relative(root, full);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? full : null;
}

/** Lower-cased names of the files of the project (a bounded walk). */
function baseNames(root) {
  const out = new Set();
  const queue = [root];
  for (let seen = 0; queue.length && seen < 5000;) {
    const dir = queue.shift();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      seen += 1;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) queue.push(path.join(dir, e.name)); } else out.add(e.name.toLowerCase());
    }
  }
  return out;
}

const statOf = (root, rel) => {
  const full = insideRoot(root, rel);
  if (!full) return null;
  try { return fs.statSync(full); } catch { return null; }
};

/** Whether [name], not in the project yet, is what the sentence asks to make or change (and not a detail of some code). */
function isTarget(sentence, name) {
  const at = sentence.indexOf(name);
  const before = sentence.slice(0, at);
  const after = sentence.slice(at + name.length);
  // "a function that reads x.json": the name belongs to what the code does
  if (/(?<![\p{L}])(котор\p{L}*|як(ий|а|е|і)|що|that|which)(?![\p{L}])/iu.test(before)) return false;
  if (/(файл\p{L}*|скрипт\p{L}*|модул\p{L}*|отч[её]т\p{L}*|звіт\p{L}*|конфиг\p{L}*|документ\p{L}*|страниц\p{L}*|сторінк\p{L}*|file|script|module|report|config|document|page)(\s+(с именем|под названием|з назвою|named|called))?\s*[:—–-]?\s*$/iu.test(before)) return true;
  const verb = ACT.exec(before);
  if (verb) {
    const between = before.slice(verb.index + verb[0].length);
    if (/^\s*(мне |мені |me )?(a |an |the |новый |новий |new )?$/iu.test(between)) return true;
    if (/(?<![\p{L}])(в|во|у|до|into|to|as|in|як|как)\s+(новый |новий |a new |the )?$/iu.test(before)) return true;
  }
  // "README.md create"
  return /^\s*(—|–|-|,)?\s*(созда|сдела|напиши|обнови|исправь|створ|зроби|онови|виправ)/iu.test(after);
}

/**
 * Why the task with these words needs the project agent, or null.
 * {words: the person's own words; root: the project folder; canEdit: changing files is allowed; veto: more words that
 * may forbid changes; attached: names of the files attached to the message}
 */
function fileWorkOf({ words, root, canEdit = true, veto = '', attached = [], questions = false, needVerb = false }) {
  if (!root || chatOnly(words) || chatOnly(veto)) return null;
  const asks = requests(words, questions);
  if (!asks.length) return null;
  // a bare mention ("thanks, app.js is fine") is not a request
  if (needVerb && !asks.some((s) => ACT.test(s) || READ.test(s))) return null;
  const skip = new Set(attached.map((n) => path.basename(String(n)).toLowerCase()));
  let names = null;
  const fresh = [];
  for (const s of asks) {
    for (const m of s.matchAll(NAME_RE)) {
      const name = m[1];
      const base = name.split(/[\\/]/).pop().toLowerCase();
      if (base.startsWith('.') && !DOT_FILES.test(name)) continue; // "*.csv files" name an extension
      if (skip.has(base)) continue;
      names = names || (/[\\/]/.test(name) ? null : baseNames(root));
      const known = statOf(root, name) || (!/[\\/]/.test(name) && (names || (names = baseNames(root))).has(base));
      if (known) return { kind: 'file', name };
      if (!TECH.has(base)) fresh.push({ s, name });
    }
    for (const word of PLAIN_FILES) {
      if (new RegExp(`(?<![\\p{L}\\p{N}_.\\-])${word}(?![\\p{L}\\p{N}_.\\-])`, 'u').test(s) && statOf(root, word)) return { kind: 'file', name: word };
    }
    // a folder: written with a slash, or called a folder
    const folders = [
      ...[...s.matchAll(/(?<![\p{L}\p{N}_.\-/\\])((?:[\p{L}\p{N}_.\-]+[/\\])+)(?![\p{L}\p{N}_])/gu)].map((m) => m[1]),
      ...[...s.matchAll(/(?<![\p{L}])(?:папк\p{L}*|каталог\p{L}*|директори\p{L}*|тец[іи]|теку|folder|directory)\s+([\p{L}\p{N}_.\-/\\]+?)(?=[.,;:!?)]*(\s|$))/giu)].map((m) => m[1]),
      ...[...s.matchAll(/(?<![\p{L}\p{N}_])([A-Za-z0-9_.\-]+)\s+(?:folder|directory)(?![\p{L}])/giu)].map((m) => m[1]),
    ];
    for (const f of folders) {
      const st = statOf(root, f);
      if (st && st.isDirectory()) return { kind: 'folder', name: f };
    }
  }
  if (!canEdit) return null;
  const unnamed = asks.find((s) => INTO_FILE.test(s) && !/(?<![\p{L}])(котор\p{L}*|як(ий|а|е|і)|що|that|which)(?![\p{L}])/iu.test(s));
  if (unnamed) return { kind: 'new-file', name: INTO_FILE.exec(unnamed)[0].trim() };
  const hit = fresh.find((x) => ACT.test(x.s) && isTarget(x.s, x.name));
  return hit ? { kind: 'new-file', name: hit.name } : null;
}

const READ = /(?<![\p{L}])(посчитай|подсчитай|прочитай|прочти|проверь|переведи|сравни|суммируй|разбери|найди|покажи|посмотри|проанализируй|объясни|порахуй|прочитай|перевір|переклади|порівняй|знайди|покажи|поясни|count|read|check|summari[sz]e|translate|compare|analy[sz]e|find|show|explain|review|turn|convert|sort)(?![\p{L}])/iu;
// "save it into a file", "put it into the project": the result is a file though no name is given
const INTO_FILE = /(?<![\p{L}])(сохрани|запиши|оформи|положи|выгрузи|сделай|збережи|поклади|оформ|save|write|put|add|export)(?![\p{L}])[^.!?\n]{0,60}?(?<![\p{L}])(в|у|во|into|to|as|in)\s+(отдельный |окремий |a |new |the )?(файл(?![\p{L}])|файл[ауе](?![\p{L}])|проект(?![\p{L}])|a file|file(?![\p{L}])|project(?![\p{L}]))/iu;

// "do not do it yet", "let us talk it over": no task is made for the person
const HOLD = /(?<![\p{L}])(пока (ничего )?не (делай|начинай|пиши|создавай|меняй)|не (делай|начинай) пока|поки (нічого )?не (роби|починай|пиши)|не (роби|починай) поки|давай(те)? (сначала )?(обсудим|подумаем|поговорим|обговоримо)|обсудим|обговоримо|как (ты )?думаешь|что (ты )?думаешь|як (ти )?думаєш|don'?t (do|start|build|write|create)\b[^.!?\n]{0,30}\byet|not yet|let'?s (discuss|talk|think)|what do you think|спасибо|дякую|thanks|thank you)(?![\p{L}])|^\s*(нет|не надо|отмена|стоп|ні|не треба|no|cancel|stop)(?![\p{L}])/iu;
const holdsBack = (text) => HOLD.test(plain(text));

// a question of the person that only the content of a file can answer
const CONTENT_Q = /(что|що|what)('?s| is)?\s+(в|у|in|inside|там)(?![\p{L}])|(что|що)\s+(делает|содержит|лежит|написано|робить|містить|лежить)|what does\b[^?]*\b(do|contain|say)\b|(?<![\p{L}])(сколько|скільки|how many|какие|які|which|есть ли|чи є|is there|does)(?![\p{L}])/iu;
const contentQuestion = (text) => CONTENT_Q.test(plain(text));

// what the agent reads out of the files itself: the manager need not ask the person
const SELF_FOUND = /(содержим|содержит|что (в|внутри)|вміст|какие (колонки|столбцы|поля|функции|файлы)|які (колонки|стовпці|поля|функції|файли)|где (лежит|находится|файл)|де (лежить|знаходиться|файл)|как(ой|ие) тест|який тест|текст ошибки|текст помилки|(пришл|скинь|вставь|покажи|надішли|скинь)\p{L}* (мне |сюда )?(сам )?(файл|код|содержим|текст файла|вміст|лог)|what (is|'s) in|contents? of|which columns|where is|which test|error message|(paste|send|share|attach)\b[^.?!]{0,30}\b(file|code|contents?|log))/iu;
const ASKS = /\?|(?<![\p{L}])(уточни\p{L}*|уточніть|подскажите|напишите,? (как|сколько)|скажи(те)?,? (как|сколько)|please (tell|specify|clarify)|let me know)(?![\p{L}])|(пришл|вставьте|надішліть|paste|send me)/iu;

/** Whether the manager's answer asks the person something only the person knows. */
function realQuestion(reply) {
  const asked = String(reply || '').split(/(?<=[.!?…])\s+|\n+/).filter((s) => ASKS.test(s));
  return asked.some((s) => !SELF_FOUND.test(s));
}

/** The manager's task for a text-only worker as a task of the project agent. */
function asAgentTask(task) {
  return { ...task, role: 'agent', language: 'none', tests: '', skill: '', subtasks: [], analysis: false, output_format: 'a short report of what you changed and how you checked it' };
}

const TEXT_ONLY = new Set(['coder', 'general']);

module.exports = { fileWorkOf, asAgentTask, TEXT_ONLY, chatOnly, requests, holdsBack, contentQuestion, realQuestion, NAME_RE };
