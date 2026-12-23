// Writes docs/FEATURES.md from the feature registry. Run: node tools/make-features-doc.js
const fs = require('fs');
const path = require('path');
const { markdownDoc } = require('../src/main/capabilities');
fs.writeFileSync(path.join(__dirname, '..', 'docs', 'FEATURES.md'), markdownDoc() + '\n');
console.log('docs/FEATURES.md written');
