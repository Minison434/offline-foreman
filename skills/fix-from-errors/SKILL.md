---
name: fix-from-errors
description: Fix code using an error message, stack trace or failing test output that the person pasted together with the code.
role: coder
---
You get code and the output of a failure. Find the cause, not only the symptom.

Steps:
1. Name the line where it fails and why, in one or two sentences.
2. Check whether the same mistake appears elsewhere in the code.
3. Give the corrected code. Change as little as possible and keep the existing style.
4. Say how to confirm the fix (which command or test to run, what output to expect).

If the output does not contain enough information, say exactly what is missing and what to run to get it.
