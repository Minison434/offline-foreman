// When the "jump to the bottom" button shows: only when there is real content above the window, and the reader is well above its end.
const JumpVis = (() => {
  /** The argument is the scroller: {scrollHeight, scrollTop, clientHeight}. */
  function visible({ scrollHeight, scrollTop, clientHeight }) {
    return scrollHeight - clientHeight > 40 && scrollHeight - scrollTop - clientHeight >= 80;
  }

  return { visible };
})();
if (typeof module !== 'undefined') module.exports = JumpVis;
