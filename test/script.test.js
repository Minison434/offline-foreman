const test = require('node:test');
const assert = require('node:assert');
const { runScript, canRun } = require('../src/main/checks');

const skip = !canRun('python') && 'no Python';

test('script reads its data file and prints results', { skip }, async () => {
  const r = await runScript({ script: "rows = open('data.txt', encoding='utf-8').read().split()\nprint(len(rows), sum(int(x) for x in rows))\n", files: { 'data.txt': '1 2 3 4' } });
  assert.deepStrictEqual([r.ok, r.output], [true, '4 10']);
});

test('script handles Cyrillic data', { skip }, async () => {
  const r = await runScript({ script: "t = open('data.txt', encoding='utf-8').read()\nprint(t.upper())\n", files: { 'data.txt': 'договір ДГ-1' } });
  assert.strictEqual(r.output, 'ДОГОВІР ДГ-1');
});

test('script errors come back as output, not as a crash', { skip }, async () => {
  const r = await runScript({ script: 'print(1/0)\n' });
  assert.strictEqual(r.ok, false);
  assert.match(r.output, /ZeroDivisionError/);
});

test('the dangerous parts are switched off', { skip }, async () => {
  for (const code of ['import socket\nsocket.socket()', 'import urllib.request\nurllib.request.urlopen("http://127.0.0.1")', 'import subprocess\nsubprocess.run(["cmd"])', 'import os\nos.system("echo hi")', 'import os\nos.remove("data.txt")']) {
    const r = await runScript({ script: code, files: { 'data.txt': 'keep' } });
    assert.strictEqual(r.ok, false, code);
    assert.match(r.output, /ImportError|ModuleNotFoundError|PermissionError|not allowed/, code);
  }
});

test('endless loops are stopped, big output is cut, odd file names are ignored', { skip }, async () => {
  const slow = await runScript({ script: 'while True: pass\n', timeoutSec: 1 });
  assert.deepStrictEqual([slow.ok, slow.timedOut], [false, true]);
  const big = await runScript({ script: "print('x' * 100000)\n", outputCap: 500 });
  assert.ok(big.output.length < 700 && big.output.includes('(output cut)'));
  const odd = await runScript({ script: "import os\nprint(sorted(f for f in os.listdir('.') if f != '_boot.py'))\n", files: { '../evil.txt': 'x', 'ok.txt': 'y' } });
  assert.strictEqual(odd.output, "['ok.txt', 'script.py']");
});
