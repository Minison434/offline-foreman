---
name: refactor-preserve
description: Use when asked to shorten, condense, simplify or clean up existing code: the behaviour must stay exactly the same, and the proof is a before and after comparison.
role: coder
---
Refactoring changes the form, never the behaviour. Prove it.

1. Oracle first: copy the old implementation unchanged into a scratch file outside src, before you edit.
2. Read the contract in the comment above each function: which pair or item is chosen, order, equality rule.
3. Edit. Keep every public name, signature, export and default value.
4. Scratch check: run old and new on thousands of generated inputs plus edge inputs: empty, NaN, -0, 1 vs '1', duplicates, holes, odd keys, wrong types.
5. Compare strictly: Object.is or util.isDeepStrictEqual for values, the class of a thrown error. Any difference is a bug in your change.
6. Do not fix other behaviour. If the old code looks wrong, name it in the report.
7. Add a test per edge input, run the existing tests, delete the scratch files.
