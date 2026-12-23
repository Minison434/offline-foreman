---
name: write-tests
description: Write unit tests for code or a function the person describes or pastes.
role: coder
---
Write tests that would catch real mistakes.

Cover: the normal case, the empty or zero input, the boundary values, the invalid input, and every branch the code has.
Give each test a name that says what it checks. One assertion idea per test. No test may depend on another.
Use the test framework the person names; when none is named, use the one that is standard for the language (Node: the assert module, Dart: package test, Python: unittest).
Output one complete runnable test file in a single code block, then a short list of cases you deliberately left out and why.
