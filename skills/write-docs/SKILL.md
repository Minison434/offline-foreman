---
name: write-docs
description: Write documentation from code or notes: README, usage guide, API description, how-to, changelog entry.
role: general
---
Write documentation that someone can use without asking questions.

Structure for a README: one sentence on what it is, how to install and run it (commands in code blocks), a short usage example with real input and output, the main options or settings in a table, how to run the tests, and known limits.
Structure for an API or module: purpose, each public function or class with parameters, return value, errors it can throw, and one example.

Rules:
- Use only facts present in the code or notes. When something is missing, write "TODO:" and say what is needed.
- Short sentences, active voice, no marketing words.
- Keep names, flags and paths exactly as in the source.
- Write in the language of the request.
