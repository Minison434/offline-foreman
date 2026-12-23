---
name: path-safety
description: Use when code turns an outside value into a file path or serves files from a folder: the result must stay inside the root folder, or the code must reject it.
role: coder
---
An outside path is untrusted. Return a path inside the root, or null.

1. Reject anything that is not a non-empty string: return null.
2. Cut off ? and #. Decode percent-encoding exactly once. A bad encoding is not repaired: return null.
3. After decoding, return null if any segment has a NUL byte, a backslash or a drive letter.
4. full = path.resolve(root, rel); then r = path.relative(root, full). Return null if r is '..', starts with '..' + path.sep, or path.isAbsolute(r). A name like "..hidden" is fine.
5. Symlinks: realpath the target and run step 4 on the real path. If the file does not exist yet, check its parent folder.
6. Never a bare prefix check: /root must not accept /root2.
7. The root itself and special cases come from the task text.
8. A rejection has no side effects.
