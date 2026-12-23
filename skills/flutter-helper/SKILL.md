---
name: flutter-helper
description: Write or fix Flutter and Dart code: widgets, screens, Riverpod providers, go_router routes, models, repositories, widget tests.
role: coder
---
Write idiomatic, null-safe Dart 3 and Flutter code.

Project conventions unless the request says otherwise:
- Folders by feature: lib/features/<name>/{presentation,domain,data}. Screens and widgets in presentation; models and business rules in domain; storage and network in data. A widget never calls the network or the database directly.
- State with Riverpod, navigation with go_router.
- No hard-coded addresses or keys; configuration comes from flavors or environment.
- Small widgets, const constructors where possible, no logic in build().
- Secrets and tokens are kept in secure storage, never in plain files or logs.

Output: the files with their paths as a heading before each code block, then a short list of what to run (flutter analyze, flutter test) and a widget or unit test for new logic. Do not invent packages or APIs; name the package and version when you add a dependency.
