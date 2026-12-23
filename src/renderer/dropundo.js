// The "undo" buttons of the file cards: the cards of an attempt that was not kept (second-try, dropped) lose theirs.
const DropUndo = (() => {
  /** Removes those of [buttons] (data-edit = checkpoint id) whose id is in [ids]. */
  function drop(buttons, ids) {
    const gone = new Set(ids || []);
    for (const b of buttons) if (gone.has(b.dataset.edit)) b.remove();
  }
  return { drop };
})();
if (typeof module !== 'undefined') module.exports = DropUndo;
