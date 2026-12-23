const test = require('node:test');
const assert = require('node:assert');
const { allowMedia } = require('../src/main/voice/permissions');

test('аудио при включённом режиме — разрешено', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['audio'], on: true }), true);
});

test('аудио при выключенном режиме — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['audio'], on: false }), false);
});

test('не задан on — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['audio'] }), false);
});

test('только видео — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['video'], on: true }), false);
});

test('аудио + видео — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['audio', 'video'], on: true }), false);
});

test('geolocation — отказ даже при включённом режиме', () => {
  assert.strictEqual(allowMedia({ permission: 'geolocation', mediaTypes: ['audio'], on: true }), false);
});

test('notifications — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'notifications', mediaTypes: [], on: true }), false);
});

test('любое другое разрешение — отказ', () => {
  for (const permission of ['clipboard-read', 'midi', 'fullscreen', 'pointerLock', 'display-capture', '']) {
    assert.strictEqual(allowMedia({ permission, mediaTypes: ['audio'], on: true }), false, permission);
  }
});

test('media без списка типов — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'media', on: true }), false);
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: 'audio', on: true }), false);
});

test('пустой вызов — отказ', () => {
  assert.strictEqual(allowMedia(), false);
});

test('listening:true + аудио — разрешено', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['audio'], listening: true }), true);
});

test('listening:true + видео — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['video'], listening: true }), false);
});

test('listening:true + geolocation — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'geolocation', mediaTypes: ['audio'], listening: true }), false);
});

test('без on и без listening — отказ', () => {
  assert.strictEqual(allowMedia({ permission: 'media', mediaTypes: ['audio'], on: false, listening: false }), false);
});
