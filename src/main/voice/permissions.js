'use strict';
// Решение по разрешениям сессии для сбора образцов. Чистая функция без electron.
// Разрешаем только микрофон (media, audio без video) и только пока включён сбор образцов или прослушивание.

/** true только для permission 'media', без video, с audio, при on === true или listening === true. */
function allowMedia({ permission, mediaTypes, on, listening } = {}) {
  if (on !== true && listening !== true) return false;
  if (permission !== 'media') return false;
  const types = Array.isArray(mediaTypes) ? mediaTypes : [];
  return types.includes('audio') && !types.includes('video');
}

module.exports = { allowMedia };
