---
name: input-contract
description: Use when writing or changing a function, module or API: fix what every input does (null, wrong type, empty, zero or negative, limits, very long values) and test each case.
role: coder
---
Every input the code accepts is a contract. Go through this list before you report.

1. List every input: each parameter, each field of an object argument, each request field or header.
2. For each input check: null, undefined, a value of the wrong type, an empty string or empty list, zero and negative numbers, the minimum and maximum, off-by-one at the edges, very long values.
3. For each case decide what happens: return a value, throw a clear error, or ignore the input. Take the decision from the task text and the project docs. If they say nothing, use the safe choice: null, an empty result or a clear error message. Never crash, and never change anything before the checks pass.
4. Write one test for each case and run it.
5. In the report, list the cases and what each one returns or throws.
