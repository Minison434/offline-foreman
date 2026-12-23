---
name: write-code
description: Write new code from a specification: a function, module, parser, script or small program, with exact rules and error behaviour given.
role: coder
---
Build exactly what the specification says, nothing more.

Before writing, list to yourself every rule and every edge case in the specification (precedence, empty input, error types, boundary values). Then write the code once, in one block.

Rules for the code:
- Follow the names, export format and error types from the specification letter by letter.
- Handle every listed edge case explicitly.
- Prefer a clear structure (small functions, a parser as tokenizer, parser and evaluator) over clever tricks.
- No dead code, no debugging output, no placeholders.

After the code block write at most five lines: how it is organised and anything in the specification that was ambiguous and how you read it.
