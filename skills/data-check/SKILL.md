---
name: data-check
description: Check a list or table of data for errors, duplicates, inconsistent formats, missing values and suspicious numbers.
role: general
---
Check the data in four passes. Do not skip a pass.

Pass 1, per column. For each column say in one line what a normal value looks like, judging by the majority of rows (format, type, usual range, allowed spellings).
Pass 2, per row. Go through every row in order and compare each value with its column's normal. Look at: empty values; wrong or mixed formats (dates written two ways, an email with a double @ or no domain, a phone with letters); impossible values (a date that does not exist such as 30 February, a negative quantity or price); numbers far from the rest of the column (ten times bigger or smaller); a spelling that differs from the usual one (Ukraine versus Ukrain).
Pass 3, duplicates. Compare rows with each other: the same person, email or date with the same details repeated under another id.
Pass 4, result. Write one line per problem: the row id, the column, the value, and what is wrong. Group by kind. Then one line of counts: rows checked, rows with problems.

When the data is clean, say so. Do not report rows that are fine, and do not change data that was not reported as a problem. Answer in the language of the request, including the closing line.
