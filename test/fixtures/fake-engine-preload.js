// node -r этого файла: подменяет src/main/engine.js в require.cache на поддельный createEngine.
// run(task, emit) сразу шлёт done с content из HUB_FAKE_ENGINE_CONTENT; send отвечает готовой задачей. Файлы проекта не меняются.
'use strict';
const path = require('path');
const Module = require('module');

const file = path.resolve(__dirname, '..', '..', 'src', 'main', 'engine.js');

function createEngine() {
  return {
    async run(task, emit) {
      emit({ type: 'done', content: process.env.HUB_FAKE_ENGINE_CONTENT || '', attempts: 1, problems: [] });
    },
    async send() {
      return { reply: 'Принято.', task: { title: 'fake task', role: 'agent' }, ready: true, more: false };
    },
  };
}

const mod = new Module(file, null);
mod.filename = file;
mod.loaded = true;
mod.exports = { createEngine };
require.cache[file] = mod;
