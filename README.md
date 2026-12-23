# OfflineForeman

[Русская версия](README.ru.md)

![OfflineForeman cover](assets/cover.png)

OfflineForeman is a desktop window and an agent for AI models that run on your own computer. The agent reads a project folder, edits files, runs your checks and compares its report with the facts.
It is for people who already run a local model (llama.cpp, Strata or Ollama) and want it to do work in a project, not only chat.

**Read this first.** On real tasks the result still often needs a human fix. Always check what the agent did.

![The main window](assets/window.png)

## How it works

```
 your request
      |
      v
 manager model ----> answers, asks a question, or writes a task
      |
      v
 project agent ----> reads files, edits them, runs the test command
      |                     ^
      v                     |  sends it back to fix
 code checks and reviewer --+
      |
      v
 report, compared with what really happened (changed files, test results)
```

The window is built with Electron. The models run in a separate program that you install: llama.cpp (`llama-server`), Strata or Ollama. OfflineForeman talks to it on `127.0.0.1`.

## What it does

- Chat with a manager model that answers or turns the request into a task.
- A project agent with tools: file tree, text search, reading, exact replacements, new files, your test command.
- Every file change is shown to you before it is written (default) and can be undone.
- Checks of the result: tests, a reviewer model, comparison of the report with the changed files.
- Missions (a goal in several steps), skills, notes and memory, attachments (text, PDF, pictures).
- English and Russian interface.

The full list is in [docs/FEATURES.md](docs/FEATURES.md). It is generated from the code.

## What works, what is missing, what is not verified

**Works.** The automated tests of this copy run on Linux with Node.js 22. The application was used on Windows with a local model.

**Missing.**
- No installer and no binary. You run it from source.
- The browser-control tools of the private version are not included. The browser settings in the window are marked "Planned" and do nothing.
- The benchmark task sets are not included.
- The interface and many messages are in English and Russian only. Some code comments and tests are in Russian.

**Not verified.**
- macOS was not tried. On Linux the window was only opened once on a virtual screen; it was not used for work there.
- Voice commands.
- Cloud models through an API.
- Hardware and models other than the ones below.

## Requirements

Tested on: Windows, GeForce RTX 5070 Ti 16 GB, 64 GB RAM, model Qwen4 35B A3B.

You need:
- [Node.js](https://nodejs.org) 22 or newer, and Git.
- A model server: [llama.cpp](https://github.com/ggml-org/llama.cpp), [Strata](https://github.com/Niko1221/Strata) (a separate project by Niko1221) or [Ollama](https://ollama.com).
- A model that supports tool calling. The project agent cannot work without it.
- Python, if you switch on data scripts or your project tests use it.

Models and model servers are not included. Each has its own license.

## Install and first run

```
git clone https://github.com/Minison434/offline-foreman.git
cd offline-foreman
npm ci
npm start
```

The first `npm start` downloads Electron, so you need internet for it once.

### Connect llama.cpp or Strata

1. Start the server yourself. For llama.cpp, for example:
   ```
   llama-server -m path/to/model.gguf --jinja -c 32768 --port 8080
   ```
   `--jinja` is needed for tool calls. For pictures the server also needs the vision file of the model (`--mmproj`).
2. In OfflineForeman open **Settings** and set **llama.cpp server address** to `http://127.0.0.1:8080/v1`. Only an address on this computer is accepted.
3. Model names that start with `llama:` go to this server. The default names are `llama:qwen4-35b-a3b-ud-q4_k_xl`. A server with one model answers to any name.

To let the application start the server for you, set **Start the model server with OfflineForeman** (a `.bat`, `.cmd` or `.exe` file) or **Command that starts Strata**. Both are empty by default. Set **Command that stops Strata** if you want the stop button to work.

### Connect Ollama

1. Install Ollama and download a model: `ollama pull <model>`.
2. In **Settings** replace every `llama:...` model name (manager, coder, general, operator, project agent, reviewer, vision, decision, second model) with the Ollama name of your model. The Ollama address is `127.0.0.1:11434`.

### First task

1. In **Settings** set **Project folder** and switch on **Models may read files**.
2. To let the agent change files, switch on **Project agent may change files**. Leave **Show every file change before it is written** on.
3. To let it run tests, set **Test command of the project** and switch on **Project agent may run the test command**.
4. Put the project under Git and commit.
5. Ask, for example: "find where the login is checked" or "fix the bug in parse.js and run the tests".
6. Read the diff. Run the tests yourself.

## Main settings

| Setting | Default | What it does |
|---|---|---|
| llama.cpp server address | empty | where `llama:` models are served |
| Project agent model, Manager model and others | `llama:qwen4-35b-a3b-ud-q4_k_xl` | which model does which role |
| Project folder | empty | the only folder the project agent works in |
| Models may read files | off | needed for the project agent |
| Project agent may change files | off | editing |
| Show every file change before it is written | on | you approve each change |
| Project agent may run the test command | off | runs your test command |
| Command that starts Strata / stops Strata | empty | optional start and stop of the server |

Settings and history are stored in the `data` folder next to the application. Voice files, if you download them, are stored in `%LOCALAPPDATA%\OfflineForeman\voice`.

## Safety

- The window runs with context isolation, a sandbox, no Node.js in the page and a strict content security policy. Network requests of the page are blocked.
- "Local models only" is on by default. Cloud models and web search are off. If you switch them on, your text leaves the computer.
- Prompts are scanned for keys and passwords. The scan can miss things.
- **The test command and other commands you allow run on your computer with your user rights.** This is not an isolated environment. Model-written code can do damage. Use a project under Git, keep backups, and do not run it on data you cannot lose.
- Text in files and web pages can try to give the model instructions. Read the changes before you accept them.
- Chat logs are plain text on disk.

A dated review is in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

## Undo and uninstall

- A change of the agent: the **Undo** button on the task card or in the journal on the Memory tab. Git is the reliable way back.
- The application: delete its folder. Delete the voice folder too if you downloaded voice files.

## Common problems

| Problem | What to check |
|---|---|
| "The llama.cpp server address in the settings is empty or not valid" | set the address in Settings, or switch the model names to Ollama |
| "The model server does not answer" | start the server, or set the start command |
| "Model not responding" with Ollama | Ollama is running and the model is installed (`ollama list`) |
| The agent does not edit files | the project folder and the two permissions above |
| The agent makes no tool calls | the model supports tools; llama.cpp was started with `--jinja` |
| Out of memory or very slow | a smaller model or a smaller context size |

## For developers

```
npm test
node tools/hub.js models
```

`tools/hub.js` runs the same engine without the window.

## License

[PolyForm Strict 1.0.0](LICENSE). In plain words:

- You may use the software yourself for noncommercial purposes.
- You may not change it, distribute it or sell it. You may not use it for commercial purposes.

This summary does not replace the license text. Third-party code keeps its own license: see [THIRD-PARTY.md](THIRD-PARTY.md).

Copyright 2026 Minison434. Made with Claude, an AI model by Anthropic. Not affiliated with or endorsed by Anthropic.
