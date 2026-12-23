---
name: perf
description: Use when code is slow, uses too much memory or times out: measure first, fix the cost the measurement shows, and keep the results identical.
role: coder
---
Measure before you change anything.

1. Run the code on an input of real size and time it. Find the slow part with a profiler or timers.
2. Oracle first: copy the old implementation unchanged into a scratch file outside src.
3. Find the cost: nested loops over the same data, a search repeated in a loop, large copies, work repeated per item.
4. Replace it with a suitable structure: Map or Set for lookups, one pass, a cache.
5. Keep the contract in the function's comment: order, duplicates, equality, answers for empty and one-item input.
6. Scratch check: old and new on thousands of generated inputs plus edge inputs, compared strictly (Object.is, same error class).
7. Measure again on the same input and report both numbers. Stop when the gain is small. Delete the scratch files.
