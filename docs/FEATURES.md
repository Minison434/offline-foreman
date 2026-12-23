# What OfflineForeman can do

Generated from `src/main/capabilities.js` (`node tools/make-features-doc.js`). The manager reads the same registry, so this list and its answers about itself cannot drift apart.

## Chat and tasks

**What.** You write a request; the manager answers questions itself, asks what is unclear, or prepares a task for a worker.

**How.** Type in the box: Enter sends, Shift+Enter adds a line, Up recalls the last message. A ready task starts at once as a card (its process is shown while it works and folds when it is done); with "Ask before running each task" on, the card waits for your "Run" click first. Quick-reply buttons under an answer send that text; Shift+click edits it first. Under the box, the "Autonomy" switch sets Auto (tasks and plans run on their own), Ask (each task waits for Run) or Plan only (the app plans and carries nothing out: no tasks, missions or file changes; the "Carry out the plan" button or /auto lets it work). While it works, a line on the card shows what is happening now (waiting for the card, writing, tests, reviewer) with a timer; the manager shows "thinking" with a timer. Saved chats in the side bar have a delete button (✕), "Delete all old chats" and a search box (Ctrl+K). Answers are shown with Markdown (headings, lists, tables, code); code blocks have Copy and Save (a system "Save as" window). Messages have Copy/Edit buttons. Slash commands: type / to see them (/plan, /new, /auto, /ask, /stop, /learn, /skills, /memory, /models, /security, /help). Ctrl+N starts a new chat, Esc stops the running task. After a result, quick buttons offer sensible next steps; when the window is in the background, a finished task shows a system notification.

## Plans carried out step by step

**What.** The manager can write a plan and then carry it out: the next unfinished step becomes a task, and the following steps run on their own (up to 8).

**How.** A plan appears as a checklist (waiting, in progress, done) that ticks off as the steps finish. Ask for a plan and its execution in one message and it starts by itself. Or first ask for a plan, then say "carry out the plan step by step". The steps start by themselves (with "Ask before running each task" on, confirm the first card with "Run"); the Cancel button or a new message of yours ends the plan.

**Limits.** A step that needs installing programs or editing files is only described: workers write text, code and scripts, they do not install or change your system.

## Roles and models

**What.** manager (writes tasks), coder (code), general (texts, analysis), operator (actions on the computer), reviewer (checks answers), critic (judges whether the request was done), scribe (writes memory notes). The models for the roles are set on the Protection (Защита) tab (Models group).

**How.** You do not pick a role: the manager does. Change which model serves a role on the Protection (Защита) tab.

## Checking and fixing (worker, tests, reviewer, arbiter)

**What.** After the worker answers, tests (when allowed) and the reviewer check it; problems go back to the worker. A test that fails twice on the same line is checked against the task by an arbiter. The loop runs up to the attempts limit (default 5) and goes on while each attempt is better, to twice the limit (at most 12). The best attempt is delivered.

**How.** Automatic. Change the number of attempts on the Protection (Защита) tab ("Attempts per task").

**Limits.** The reviewer is a model and is sometimes wrong; after one reviewer-only fix round its further doubts become notes.

## Running tests on code

**What.** For a coding task in JavaScript, Dart or Python the manager writes tests and the app runs them on the worker's code in a throw-away folder with a time limit.

**How.** Switch on "Run the manager's tests on code" on the Protection (Защита) tab (a confirmation window appears). Then coding tasks in those languages are tested automatically.

**Switch.** "Run the manager's tests on code" (Запускать тесты менеджера на коде) (Protection (Защита) tab).

**Limits.** Other languages are delivered unchecked. Running model-written code is not fully isolated (JavaScript tests cannot touch other files or start programs but can use the network).

## Data interpreter (exact counting)

**What.** For tasks that count, sum, compare, filter or validate data in your message, a worker writes a Python script, the app runs it on the data and the answer comes from its output. The script and output can be unfolded.

**How.** Switch on "Run data scripts" on the Protection (Защита) tab, paste the table or list into the chat with the question.

**Switch.** "Run data scripts" (Запускать скрипты для данных) (Protection (Защита) tab).

**Limits.** Standard library only; network, subprocesses and file deletion are off; the guard stops accidents, it is not a full sandbox. Needs a real Python installation.

## Operator: programs, browser, searches, files

**What.** Opens installed programs by name, opens websites and a web search (Google by default) in your browser, finds files by name in the allowed folders, reads text files and opens files and folders with their default program.

**How.** Switch on "Operator may act on this computer" on the Protection (Защита) tab; for finding and reading files also "Models may read files". Then ask, for example, "open Notepad", "find the business plan file", "search the web for the weather in Kyiv". Running a program file or script always asks first.

**Switch.** "Operator may act on this computer" (Оператор может действовать на компьютере) (Protection (Защита) tab).

**Limits.** Without web research it only opens a search for you and cannot read the result pages. No mouse and keyboard control, no shell commands, no writing or deleting files.

## Project agent (work on the files of a project)

**What.** A model works inside one project folder with tools: it lists the tree, searches the text, reads files with line numbers, changes files with exact replacements, creates files and runs the project test command. Every change is checkpointed (Undo button on the task card) and written to a journal on the Memory tab (when, which task and request, which file, the diff, Undo) and, by default, shown to you in a window before it is written. After each file it writes the app warns the agent about what a reviewer would send back (a test file that checks nothing, a skill file with a wrong format, comments in another language than the neighbouring files), and substantial work gets one review round before the report. It cannot leave the folder, cannot read secret-looking files (.env, keys) and has no shell. With the setting "Audit: project against its documents" on (off by default), the project agent first checks the code against the project documents and the task, and an independent check reads the changed files before the report.

**How.** On the Protection (Защита) tab set "Project folder" and switch on "Models may read files". To let it change files also switch on "Project agent may change files" (each change is shown first unless you turn that off); to let it run tests set "Test command of the project" and switch on "Project agent may run the test command". Then ask, for example, "find where the login is checked in my project", "fix the bug in parse.js, run the tests".

**Switch.** "Project folder, "Models may read files" (Модели могут читать файлы) (Protection (Защита) tab).

**Limits.** Quality depends on the model (it must support tool calling); it works step by step and slowly; large files are read in parts; it does not run any command except the owner test command.

## Attachments (text files and pictures)

**What.** You can attach text files (notes, code, CSV, JSON, logs), PDF documents and pictures (screenshots, photos) to a message with the + button, by dropping them on the input, or by pasting a picture. Text files become part of the message (long ones are handled in parts). Pictures are looked at by the vision model (setting "Vision model"). A picture is shrunk only when it is larger than about 2 megapixels, so small text stays readable. The model or the server must have vision turned on: the app checks this and says so instead of guessing. Files are read in the window and are not stored anywhere else.

**How.** Press + next to the input, or drop files on it, or paste a picture with Ctrl+V; then write what to do with them. Up to 6 attachments, up to 4 of them pictures.

**Limits.** PDFs are read as text (pages up to 300, 25 MB; a scan without a text layer cannot be read: no OCR yet). No Word or Excel files yet. A picture is understood by the vision model only; code tasks with a picture go to it as well. In a long direct chat older pictures are replaced by a short note, so the window does not fill up.

## Missions (long jobs until the goal is met)

**What.** A goal that is bigger than one task. The app plans one step at a time, runs it with the right worker (the project agent, coder, general or operator, as far as they are switched on), reads the result, plans the next step, and repeats. When the planner says "done" a critic checks the whole goal; if something is missing the work goes on. It changes course after failed steps, stops as blocked when only the person can help, and has round and time budgets (settings "Rounds of a mission", "Minutes of a mission"). It can run for hours; the state is saved after every step and an interrupted mission can be continued.

**How.** Type /mission and the goal (for example /mission build a small todo command-line app with tests in the project folder), or press "Run as mission" under an answer that offers it. The card shows the steps and what is happening; Cancel stops it. At the next start a button offers to continue an interrupted mission.

**Limits.** Slow and as good as the models: small models can pick poor steps. Steps that need the project agent need the project folder to be set. Each file change is still shown to you first unless you turned that off.

## Direct chat with one model

**What.** You can talk straight to any installed model: your messages go to it as they are, with the earlier turns of that conversation, and the answer streams back. No manager, no tasks, no checks and no tools: it is the plain model. The same guards apply (secret scan, local models only, the graphics card queue). Files and pictures can be attached (pictures only work with models that can see).

**How.** On the Models tab press "Chat" next to a model, or type /model name (the part of the name is enough, /model auto goes back to the manager), or start one message with @name, for example "@dolphin write a regex for dates". A bar above the input shows who you are talking to; Esc stops an answer.

**Limits.** The model has no tools, so it cannot search the web, open programs or change files; there is no checking of its answer. Embedding models cannot chat.

## Cloud models through an API (optional)

**What.** Any role (manager, coder, agent, reviewer, vision, direct chat) can use a model of an OpenAI-compatible cloud provider instead of a local one. A cloud model is written as cloud:<name>, for example cloud:some-model. Everything else stays local; "Local models only" keeps applying to Ollama.

**How.** Models tab: paste the key and press Connect (the provider is recognised from the key or picked from a list, a confirmation window shows where the key goes). The models are fetched and listed with a Chat button; to give a role to one, write cloud:<name> into its model field on the Protection (Защита) tab, or talk to it directly with @cloud:<name>.

**Switch.** "Allow cloud models (API) (Protection (Защита) tab).

**Limits.** What is sent to a cloud model leaves this computer, the provider sees it and it may cost money. The secret scan runs again on every cloud request and blocks it when it finds a key. The key is encrypted by the system and never shown back. Off by default; a few providers on a built-in block list are refused. Cloud requests do not wait in the graphics card line.

## Web research (search and read pages)

**What.** The operator searches the web (DuckDuckGo, then Bing) and reads public pages as plain text, compares several sources and reports with their addresses. The app core makes the requests; the page itself cannot do anything.

**How.** Switch on "Allow web research" on the Protection (Защита) tab (a confirmation window appears). Then ask, for example, "research what is new in X and give sources". Limits per task: the "Pages per research task" setting; sites can be blocked in "Blocked web domains".

**Switch.** "Allow web research (search and read pages)" (Разрешить поиск и чтение страниц в интернете) (Protection (Защита) tab).

**Limits.** Public pages only, no logins, forms or cookies; addresses of this computer and the home network are never read; pages that need JavaScript to show text may come out empty; after the operator has read a file in a task it cannot use any web tool in that task (so file contents cannot leave).

## Skills

**What.** Instruction sets for workers (code review, fix from errors, tests, SQL, regex, Flutter, documentation, data check, translation and more). The manager picks one by its description.

**How.** The Skills tab lists them: switch off with the checkbox, edit with "Edit", add your own with "New skill".

## Learning new abilities

**What.** The app can add a new skill to itself. It drafts the skill, runs it on three sample requests of its own, a judge model checks every answer, and the skill is kept only if the checks pass; a failed draft is saved nowhere. Any skill can be tested later with the "Test" button: sample requests, scored answers and a short advice on how to improve the instructions. Verified skills show a "verified 3/3" tag and are listed in what the app knows about itself.

**How.** Skills tab, "Teach the app a new ability": describe what it should learn and press "Teach". It takes a few minutes (one model call per step). Remove a learned skill like any other skill file.

## Project memory

**What.** Per project: notes of decisions and facts (written by the scribe after tasks, or when you say "remember"), a task list with outcomes, and chat logs. The manager receives the notes that match each request, found by meaning (embedding model bge-m3 in Ollama, on the processor) together with word matching. Old turns of a long chat are folded into a summary.

**How.** The Memory tab: switch or create a project, edit or add notes, see tasks and chat logs. Say "remember: ..." in the chat to store something.

**Switch.** "Project memory" (Память проекта) (Protection (Защита) tab).

**Limits.** Search by meaning needs the embedding model (ollama pull bge-m3); without it, or when switched off, notes are found by words only. The scribe is a model and can note things inexactly, so notes are short and editable.

## Saved chats

**What.** Every chat is saved (secrets hidden). The side bar lists them; a saved chat can be read or continued with its history.

**How.** Click a chat in the side bar; "Continue this chat" gives it back to the manager. "New chat" starts clean.

**Switch.** "Save chat history on disk" (Сохранять историю чатов на диск) (Protection (Защита) tab).

## Model control

**What.** The Models tab starts a model (loads it into memory and keeps it), kills it at once, or kills all. Models can be started with the app. One model at a time fits the 16 GB card.

**How.** Models tab: Start, Kill, Kill all. The "Kill" button also sits next to a loaded model on the board.

**Limits.** Switching between the big coder and the other models takes 5-15 seconds.

## Board and monitoring

**What.** The right column shows the live tree of tasks and their helpers, requests of outside programs with a Stop button, guard events, video memory (models versus other programs), loaded models and the context meter.

**How.** Watch it; use Kill or Stop where shown.

## Context and long input

**What.** The context size is chosen per request. A long message is attached to the task unchanged (the manager sees only its start); if it does not fit the context, the worker handles it in parts and merges the results. A request that cannot fit the largest allowed context is refused, never cut.

**How.** Automatic. Limits are on the Protection (Защита) tab ("Largest context", "Smallest context").

## Languages

**What.** The interface is Russian or English (RU/EN switch). Workers answer in the language of your request, unless you name another language.

**How.** The RU/EN button in the side bar.

## Critic and track record

**What.** After a task a critic judges whether your request was done (yes, partly, no, with a score) and lists what is missing. The verdicts and results are counted per role in the track record. A text answer scored 6 or lower is rewritten once (switch "Improve weak text answers once"), and the new version is shown only if the critic scores it higher.

**How.** Automatic; switch off on the Protection (Защита) tab. When something is missing, the "Finish what is missing" button sends it back.

**Switch.** "Critic checks every finished task" (Критик проверяет каждую задачу) (Protection (Защита) tab).

## Protection settings

**What.** Everything protective is a switch you own: local models only, window without network, secret scan, tool rights, limits. Switching on something risky (scripts, tests, file access, operator) or switching off a protection asks a native confirmation.

**How.** The Protection (Защита) tab; each setting says what it does.

## Requests of outside programs

**What.** Other programs that use the same local models through the shared client appear on the board; a guard stops stalled ones (the program then does the task itself).

**How.** Shown on the board with a Stop button when the shared folder is set on the Protection (Защита) tab.

## Swarm (big request as cards)

**What.** A big request is split into cards. Each card is done by the project agent, checked by the app code and by a separate checker, and rolled back when it fails. Questions the app needs answered are asked in the chat first.

**How.** Switch on "Swarm: big requests as cards" on the Models tab, then write the request in the chat. Some cards may wait for your answer: reply in the chat.

**Switch.** "Swarm: big requests as cards (Protection (Защита) tab).

**Limits.** Needs the project folder and the project agent. Risky or irreversible changes wait for your yes. Time and rounds are limited by the swarm settings. The checker is a model and can be wrong.

## Project map

**What.** The app gives the project agent an overview of the project map.

**How.** Switch on "Project map" on the Models tab. Nothing is added when it is off.

**Switch.** "Project map (Protection (Защита) tab).

**Limits.** The overview is cut to its budget; the agent still reads the files for their content.

