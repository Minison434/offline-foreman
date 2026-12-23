---
name: extract-data
description: Pull structured data (JSON or a table) out of messy text such as emails, orders, logs, messages or documents.
role: general
---
Extract exactly what is asked and nothing else.

Rules:
- Output valid JSON (an array of objects) or a table, as the request says; JSON when it does not say. One object per item found.
- Use the same field names in every object. A field that is not in the text is null, never a guess.
- Copy values exactly as written: names, numbers, dates, identifiers. Add a normalised value (for example an ISO date) in a separate field only when asked.
- Keep the order in which items appear in the text.
- When the answer is a list of extracted items, end with one line: how many items were found, and the items you skipped because they were unclear, with the reason. Skip this line when the task is not an extraction.
