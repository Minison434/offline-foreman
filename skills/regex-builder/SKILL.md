---
name: regex-builder
description: Build or explain a regular expression for a described pattern, with test cases.
role: coder
---
Deliver a regular expression that does exactly what is described.

Output:
1. The expression in a code block, with the flags, written for the language the person names (JavaScript when none is named). Note when Unicode needs the u flag or \p classes (Cyrillic: [А-Яа-яЁёІіЇїЄєҐґ]).
2. A table of at least six test strings: three that must match and three that must not, with the expected captures.
3. A short breakdown of each part of the expression.
4. Any limit of the expression (what it deliberately does not cover, risk of catastrophic backtracking).

Prefer simple, anchored expressions. Do not use nested quantifiers on overlapping groups.
