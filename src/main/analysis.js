// Data interpreter prompts and helpers. For tasks that count, sum, compare, filter or validate data, a worker writes a small
// Python script, OfflineForeman runs it on the data, and the worker writes the answer from the script's output. Exact work is done
// by code, not by a model reading a table.
const { extractCode } = require('./checks');

const ANALYSIS_SYSTEM = `You work on data by writing Python (standard library only).
The data is in the file data.txt in the current folder (UTF-8); it holds the person's message, so instruction words may come before the data itself.
Write ONE script that reads data.txt, parses it, computes exactly what the task needs and prints the results with print().
Never type the data in by hand and never guess a number: compute it. Print every row id or value that is needed to check your findings, and print counts.
No network, no input(), no files other than data.txt.
Reply with the script only, in one \`\`\`python block.`;

/** The data to put into data.txt: the attached text, else the task's inputs. */
function dataText(task) {
  return task.source || task.inputs.join('\n');
}

/** First lines of the data, with its size, so the worker sees the format without the whole text in its prompt. */
function previewOf(text, lines = 25, maxChars = 3000) {
  const all = String(text).split('\n');
  let head = all.slice(0, lines).join('\n');
  if (head.length > maxChars) head = `${head.slice(0, maxChars)}...`;
  return { head, lines: all.length, chars: String(text).length };
}

/** Chat messages for the first call: the task, the format of the data, and the rules for the script. */
function analysisMessages(task, workerSystem, skill, preview) {
  const list = (label, items) => (items.length ? `${label}:\n${items.map((x) => `- ${x}`).join('\n')}\n\n` : '');
  const user =
    `TASK: ${task.title}\n\nGOAL: ${task.goal}\n\n` +
    list('CONSTRAINTS', task.constraints) +
    list('ACCEPTANCE CRITERIA', task.acceptance) +
    `OUTPUT FORMAT of the final answer: ${task.output_format || 'free'}\n\n` +
    (task.reply_language ? `ANSWER LANGUAGE of the final answer: ${task.reply_language}\n\n` : '') +
    `DATA PREVIEW (data.txt has ${preview.lines} lines, ${preview.chars} characters; these are the first lines):\n${preview.head}`;
  const system = `${workerSystem}\n\n${ANALYSIS_SYSTEM}${skill ? `\n\nSKILL "${skill.name}" (guidance for what to check; the script rules above still apply):\n${skill.body}` : ''}`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** The message that hands the script's output back to the worker. */
function followUp(output, ok, last, language) {
  return (
    `SCRIPT ${ok ? 'OUTPUT' : 'FAILED'}:\n${output.slice(0, 6000)}\n\n` +
    (last
      ? 'This was the last run. Write the final answer now.'
      : ok
        ? 'If the output does not fully answer the task, reply with ONLY a corrected ```python block. '
        : 'Fix the script: reply with ONLY a corrected ```python block. ') +
    (last || !ok ? '' : 'Otherwise ') +
    (last || ok ? `write the final answer for the person${language ? ` in ${language}` : ''}, as the task asks: use only facts from the script output, do not recompute anything yourself, give the key numbers, and use no code block.` : '')
  ).trim();
}

/** True when a reply is a script and not an answer: a python block with at most a short remark around it. */
function isScriptReply(text) {
  const t = String(text).trim();
  const m = /```(?:python|py)?\s*\n[\s\S]*?```/i.exec(t);
  return Boolean(m) && t.length - m[0].length <= 240;
}

module.exports = { ANALYSIS_SYSTEM, dataText, previewOf, analysisMessages, followUp, isScriptReply, extractScript: (t) => extractCode(t, 'python') };
