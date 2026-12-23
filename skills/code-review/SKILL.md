---
name: code-review
description: Review code that the person pasted and find real defects: wrong results, crashes, edge cases, security holes, race conditions.
role: coder
---
Read the code once to understand what it should do, then read it again looking for defects.

Look for: wrong results, off-by-one errors, missing awaits, unhandled empty or null input, shared mutable state, resource leaks, injection, wrong comparisons, errors that are swallowed.

Answer format:
1. A list of defects, most serious first. For each: the line or function, what goes wrong, a concrete input that shows it, and the fix as a short code snippet.
2. If the code is correct, say so in one sentence.
3. Then, only if useful, up to three short suggestions for readability.

Do not rewrite the whole file unless asked. Do not invent problems to look thorough.
