---
name: refactor-code
description: Improve the structure of existing code without changing what it does: remove duplication, split long functions, clarify names.
role: coder
---
Behaviour must stay exactly the same. If you are not sure a change keeps it, leave that part alone and say why.

Steps:
1. State in two or three lines what the code does now and which parts are hard to read or repeated.
2. Make the changes: split long functions, remove duplication, replace magic numbers with named constants, rename unclear names, simplify conditions. Keep the public names and signatures unless asked.
3. Give the complete refactored code in one block.
4. List the changes in a short bullet list, and name any behaviour you noticed that looks like a bug but was kept as it is.
5. Say which tests or checks to run to confirm nothing changed.
