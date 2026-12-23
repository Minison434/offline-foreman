// Picture size for the window: a picture is shrunk only when it is bigger than about 2 megapixels or its longest side
// is over 2560, so small text in a screenshot stays readable. Used by shrinkImage in renderer.js.
const ImageSize = {
  /** Base64 length of a PNG above which the picture is sent as JPEG instead. */
  MAX_PNG_B64: 4000000,
  /** The size to draw a w x h picture at. A picture inside the limits keeps its size. */
  fit(w, h) {
    const k = Math.min(1, 2560 / Math.max(w, h), Math.sqrt(2100000 / (w * h)));
    if (k === 1) return { width: w, height: h };
    return { width: Math.max(1, Math.floor(w * k)), height: Math.max(1, Math.floor(h * k)) };
  },
};

if (typeof module !== 'undefined') module.exports = ImageSize;
