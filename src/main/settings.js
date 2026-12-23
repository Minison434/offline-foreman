const fs = require('fs');
const path = require('path');
const { DEFAULT_ALLOWLIST } = require('./runcmd');

/**
 * Every protection parameter the owner can read and change.
 * status 'active' = enforced by the code today; 'planned' = stored now,
 * enforced as soon as the feature it guards exists.
 * hidden = true: the key stays in the schema (defaults, the bench arm), but the settings window does not show it.
 */
const SCHEMA = [
  // Network
  { key: 'localOnly', group: 'Network', type: 'boolean', default: true, status: 'active',
    title: 'Local models only',
    description: 'Refuse any model server that is not on this computer (127.0.0.1, localhost, ::1).' },
  { key: 'allowedHosts', group: 'Network', type: 'list', default: ['127.0.0.1:11434'], status: 'active',
    title: 'Allowed network hosts',
    description: 'Hosts (host:port) the app may contact. Everything else is blocked. One per line.' },
  { key: 'blockPageNetwork', group: 'Network', type: 'boolean', default: true, status: 'active',
    title: 'Window cannot use the network',
    description: 'The window itself may load only its own files; all network calls go through the app core.' },
  { key: 'webSearchEnabled', group: 'Network', type: 'boolean', default: false, status: 'active',
    title: 'Allow web research (search and read pages)',
    description: 'Let the operator search the web and read public pages as plain text, then report with sources. The app core makes the requests (DuckDuckGo, then Bing, for search); no cookies or logins; addresses of this computer and the home network are never read. Off by default.' },
  { key: 'browserEnabled', group: 'Network', type: 'boolean', default: false, status: 'planned',
    title: 'Browser tools for the assistant (experimental)',
    description: 'Off by default. The assistant gets a separate, controlled browser; the page content stays on this computer.' },
  { key: 'voiceEnabled', group: 'Network', type: 'boolean', default: false, status: 'active',
    title: 'Voice commands by wake word (experimental)',
    description: 'Off by default. A chat message that starts with a wake word runs a quick command (open a program or site, search) without the model.' },
  { key: 'voiceSttModel', group: 'Network', type: 'enum', default: 'small', options: ['turbo', 'small'], status: 'active',
    title: 'Voice recognition model',
    description: 'turbo: large-v3-turbo q5_0 (more accurate, heavier); small: small q5_1 (lighter). Applies the next time listening is started.' },
  { key: 'browserCabinet', group: 'Network', type: 'string', allowEmpty: true, default: '', status: 'planned',
    title: 'Browser cabinet profile',
    description: 'Name of the browser profile (cabinet) the assistant uses. Empty = none.' },
  { key: 'browserChromePath', group: 'Network', type: 'string', allowEmpty: true, default: '', status: 'planned',
    title: 'Chrome program for the browser tools',
    description: 'Path of the Chrome program the assistant browser starts. Empty = found automatically.' },
  { key: 'browserMaxTurns', group: 'Network', type: 'number', default: 60, min: 1, max: 300, status: 'planned',
    title: 'Browser steps per task',
    description: 'Most steps (model calls) the assistant may take in one browser task; then it reports what it has.' },
  { key: 'browserMaxActions', group: 'Network', type: 'number', default: 90, min: 1, max: 500, status: 'planned',
    title: 'Browser actions per task',
    description: 'Most browser actions (clicks, typing, opening pages) in one task.' },
  { key: 'browserMaxMinutes', group: 'Network', type: 'number', default: 45, min: 1, max: 600, status: 'planned',
    title: 'Browser minutes per task',
    description: 'Time limit of one browser task in minutes; then the browser stops.' },
  { key: 'blockedDomains', group: 'Network', type: 'list', default: [], status: 'active',
    title: 'Blocked web domains',
    description: 'Sites the researcher must never open. One per line.' },
  { key: 'maxPagesPerResearch', group: 'Network', type: 'number', default: 10, min: 1, max: 100, status: 'active',
    title: 'Pages per research task',
    description: 'Upper limit of web pages opened for one question.' },

  { key: 'cloudEnabled', group: 'Network', type: 'boolean', default: false, status: 'active',
    title: 'Allow cloud models (API)',
    description: 'Let a model name written as cloud:<name> (for example cloud:some-model) be used through the provider below. What is sent to such a model leaves this computer and may cost money; the provider sees it. The rule "Local models only" stays as it is for everything else. Off by default.' },
  { key: 'cloudBaseUrl', group: 'Network', type: 'string', chars: 'url', allowEmpty: true, default: '', status: 'active',
    title: 'Cloud provider address',
    description: 'The base address of an OpenAI-compatible API. Filled in for you when you paste a key on the Models tab. Only https. The key is saved apart from the settings, encrypted by the system.' },

  { key: 'llamaServerCommand', group: 'Models', type: 'string', chars: 'path', allowEmpty: true, default: '', status: 'active',
    title: 'Start the model server with OfflineForeman',
    description: 'Path of a .bat, .cmd or .exe file that starts the local model server (for example C:\\models\\start-server.bat). OfflineForeman runs it when it opens, only if llama.cpp server address is set and nothing answers there yet, and stops it when OfflineForeman closes. Empty = OfflineForeman starts nothing.' },
  { key: 'llamaServerUrl', group: 'Models', type: 'string', chars: 'url', allowEmpty: true, default: '', status: 'active',
    title: 'llama.cpp server address',
    description: 'Address of a llama-server running on this computer (for example http://127.0.0.1:8080/v1). A model written as llama:<name> is then served by it instead of Ollama. Only this computer is allowed. Empty = off, everything goes through Ollama. You start the server yourself or with the setting "Start the model server with OfflineForeman"; its context size is set when it starts.' },

  // Secrets and personal data
  { key: 'secretScan', group: 'Data', type: 'boolean', default: true, status: 'active',
    title: 'Scan prompts for secrets',
    description: 'Look for API keys, tokens, private keys and passwords before a prompt reaches a model.' },
  { key: 'secretAction', group: 'Data', type: 'enum', default: 'block', options: ['block', 'warn'], status: 'active',
    title: 'When a secret is found',
    description: 'block = do not send; warn = ask you first.' },
  { key: 'redactLogs', group: 'Data', type: 'boolean', default: true, status: 'active',
    title: 'Hide secrets in logs',
    description: 'Replace found secrets with [hidden] in saved chats and logs.' },
  { key: 'saveChatHistory', group: 'Data', type: 'boolean', default: true, status: 'active',
    title: 'Save chat history on disk',
    description: 'Turn off to keep chats only until the window is closed.' },
  { key: 'historyRetentionDays', group: 'Data', type: 'number', default: 90, min: 0, max: 3650, status: 'active',
    title: 'Keep history (days)',
    description: 'Older chats and logs are deleted. 0 = keep until deleted by hand.' },
  { key: 'memoryEnabled', group: 'Data', type: 'boolean', default: true, status: 'active',
    title: 'Project memory',
    description: 'Keep notes of decisions and a task list for the current project, and give the manager the notes that match each request. Off = every chat starts from nothing.' },
  { key: 'semanticMemory', group: 'Data', type: 'boolean', default: true, status: 'active',
    title: 'Search notes by meaning',
    description: 'Find project notes by meaning with an embedding model in Ollama, in addition to matching words. If the model is missing or Ollama does not answer, word matching is used alone.' },
  { key: 'embeddingModel', group: 'Data', type: 'string', default: 'bge-m3', status: 'active',
    title: 'Embedding model',
    description: 'The Ollama model that turns notes and requests into vectors (install it once: ollama pull bge-m3). It runs on the processor, not on the graphics card.' },
  { key: 'embeddingsOnCpu', group: 'Data', type: 'boolean', default: true, status: 'active',
    title: 'Embeddings on the processor',
    description: 'On (default): the embedding model runs on the processor and leaves the graphics card to the working models. Off: Ollama decides, it may use the graphics card.' },
  { key: 'currentProject', group: 'Data', type: 'string', default: 'default', status: 'active',
    title: 'Current project',
    description: 'Name of the project whose notes, tasks and chat logs are used (lowercase letters, digits, dashes). Switch it on the Memory tab.' },
  { key: 'maxPromptChars', group: 'Data', type: 'number', default: 200000, min: 100, max: 2000000, status: 'active',
    title: 'Longest prompt (characters)',
    description: 'Refuse longer prompts, to avoid pasting whole files by accident.' },

  // What agents may do
  { key: 'allowFileRead', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Models may read files',
    description: 'Let tools read files from the allowed folders.' },
  { key: 'allowFileWrite', group: 'Agent rights', type: 'boolean', default: false, status: 'planned',
    title: 'Models may write files',
    description: 'Let tools create or change files in the allowed folders.' },
  { key: 'workspaceFolder', group: 'Agent rights', type: 'string', chars: 'path', allowEmpty: true, default: '', status: 'active',
    title: 'Project folder',
    description: 'The folder of a project the project agent works in (search, read, change files). Needs "Models may read files". Empty = the agent is off. Use forward slashes.' },
  { key: 'allowWorkspaceEdit', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Project agent may change files',
    description: 'Let the project agent edit and create files inside the project folder. Every change is kept so you can undo it, and (see the next switch) shown to you first.' },
  { key: 'confirmWorkspaceEdits', group: 'Agent rights', type: 'boolean', default: true, status: 'active',
    title: 'Show every file change before it is written',
    description: 'A window shows what the agent wants to change, and the file is written only after you press Allow.' },
  { key: 'allowWorkspaceCommand', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Project agent may run the test command',
    description: 'Let the project agent run the one command you set below (for example npm test) in the project folder. It cannot run any other command.' },
  { key: 'workspaceTestCommand', group: 'Agent rights', type: 'string', chars: 'command', allowEmpty: true, default: '', status: 'active',
    title: 'Test command of the project',
    description: 'The command that checks the project, for example "npm test" or "python -m pytest". Empty = none.' },
  { key: 'allowedFolders', group: 'Agent rights', type: 'list', default: [], status: 'active',
    title: 'Allowed folders',
    description: 'The only folders file tools may touch. One full path per line.' },
  { key: 'allowComputerActions', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Operator may act on this computer',
    description: 'Let the operator open installed programs, websites and web searches in your browser, and open files and folders with their default program. Running an executable or a script always asks first.' },
  { key: 'confirmActions', group: 'Agent rights', type: 'enum', default: 'risky', options: ['risky', 'all'], status: 'active',
    title: 'Ask before operator actions',
    description: 'risky = ask only before running a program file or a script; all = ask before every action.' },
  { key: 'searchEngine', group: 'Agent rights', type: 'enum', default: 'google', options: ['duckduckgo', 'google', 'bing'], status: 'active',
    title: 'Search engine for web searches',
    description: 'The site the operator opens in your browser for a web search.' },
  { key: 'allowShell', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Models may run commands',
    description: 'Let tools run shell commands. Strongly recommended to keep off. ws_run only: allowlisted commands run, others ask first.' },
  { key: 'strataSessionSave', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Keep the llama.cpp cache of the chat sessions',
    description: 'For llama: models with a llama.cpp server address set: the server saves its cache of each chat after an answer of the agent or the manager (files <chat>-agent.bin and <chat>-manager.bin) and restores it when that chat comes back. Off by default. A server without this support just ignores it.' },
  { key: 'strataSessionMaxFiles', group: 'Agent rights', type: 'number', default: 20, min: 1, max: 500, status: 'active',
    title: 'Most saved chat sessions',
    description: 'How many saved chat sessions (cache files) are kept; the oldest are removed first.' },
  { key: 'strataSessionMaxGB', group: 'Agent rights', type: 'number', default: 20, min: 1, max: 2000, status: 'active',
    title: 'Largest size of saved sessions (GB)',
    description: 'The saved chat sessions together may not take more than this; the oldest are removed first.' },
  { key: 'strataSessionDir', group: 'Agent rights', type: 'string', chars: 'path', allowEmpty: true, default: '', status: 'active',
    title: 'Folder of the llama.cpp sessions',
    description: 'The folder where the server keeps the sessions (its --slot-save-path). Empty = OfflineForeman does not delete any files there.' },
  { key: 'strataSessionMinTokens', group: 'Agent rights', type: 'number', default: 16000, min: 0, max: 1000000, status: 'active',
    title: 'Smallest chat to save (tokens)',
    description: 'A chat session is saved only when it has at least this many tokens (prompt plus answer).' },
  { key: 'strataSessionIdleSec', group: 'Agent rights', type: 'number', default: 120, min: 5, max: 3600, status: 'active',
    title: 'Save a chat after this idle time (seconds)',
    description: 'The chat session is saved when the chat has been idle this long, or when another chat takes the slot.' },
  { key: 'strataSessionMinGrowTokens', group: 'Agent rights', type: 'number', default: 8000, min: 0, max: 1000000, status: 'active',
    title: 'Save only after this much growth (tokens)',
    description: 'A chat session is saved again only when it has grown by at least this many tokens since its last save.' },
  { key: 'strataSessionMaxGBPerDay', group: 'Agent rights', type: 'number', default: 50, min: 1, max: 10000, status: 'active',
    title: 'Largest amount of session saves per day (GB)',
    description: 'When the saves of one day reach this size, the sessions are not saved until the next day.' },
  { key: 'wsRunAllowlist', group: 'Agent rights', type: 'string', chars: 'command', allowEmpty: true, default: DEFAULT_ALLOWLIST.join(','), status: 'active',
    title: 'Commands that run without asking',
    description: 'Comma-separated starts of commands the project agent (ws_run) may run without asking, for example "npm test,git status". Empty = the built-in list.' },
  { key: 'wsRunTimeoutSec', group: 'Agent rights', type: 'number', default: 120, min: 5, max: 1800, status: 'active',
    title: 'Command time limit (seconds)',
    description: 'A command run by the project agent (ws_run) that takes longer is stopped.' },
  { key: 'allowTestRun', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Run the manager\'s tests on code',
    description: 'After a coder task in JavaScript, run the test script the manager wrote against the worker\'s code on this computer (empty environment, time limit). It executes model-written code, and the code is not isolated from the network or your files. Off by default.' },
  { key: 'allowDataRun', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Run data scripts',
    description: 'For tasks that count, sum, compare or validate data, a worker writes a short Python script and this computer runs it on the data (standard library only; network, subprocesses and file deletion are switched off, there is a time limit). It executes model-written code and is not a full sandbox. Off by default.' },
  { key: 'testTimeoutSec', group: 'Agent rights', type: 'number', default: 20, min: 3, max: 300, status: 'active',
    title: 'Test time limit (seconds)',
    description: 'A test run that takes longer is stopped and counted as failed.' },
  { key: 'planOnly', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Plan-only mode',
    description: 'On: OfflineForeman only plans. Every request gets a plan (steps and what each would do) and nothing is carried out: no tasks, no missions, no file changes. Switch it off, or press "Carry out the plan", to let OfflineForeman work.' },
  { key: 'confirmToolCalls', group: 'Agent rights', type: 'boolean', default: false, status: 'active',
    title: 'Ask before running each task',
    description: 'On: every task waits for your "Run" click. Off (default): a ready task starts at once. Dangerous things have their own switches and confirmation windows (scripts, tests, the operator, web research), whatever this is set to.' },

  // Models
  { key: 'managerModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Manager model',
    description: 'Talks with you and writes the task (TZ) for the workers.' },
  { key: 'coderModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Coder worker model',
    description: 'Does tasks with the role "coder".' },
  { key: 'coderMatrix', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Matrix of inputs for coder tasks',
    description: 'The coder worker lists the inputs and edge cases of the task first, and the reviewer checks the code against them.' },
  { key: 'coderSelfTests', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Self-tests from the matrix',
    description: 'The worker\'s own selftest block (JavaScript, written from the matrix) runs next to the manager\'s tests. It executes model-written code, like the tests do. Needs "Matrix of inputs for coder tasks" and the test run.' },
  { key: 'coderCandidates', group: 'Models', type: 'number', default: 3, min: 1, max: 5, status: 'active',
    title: 'Coder candidates (best of N)',
    description: 'How many code variants the coder writes and checks with the tests; the best one is taken. 1 = as before. Only for coder tasks with tests.' },
  { key: 'edgeTests', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Edge tests for coder candidates',
    description: 'Extra edge-case tests written by the reviewer model for coder tasks with candidates (best of N); used to pick the winner and for one extra fix round; the reviewer model is used.' },
  { key: 'edgeTestsMax', group: 'Models', type: 'number', default: 8, min: 4, max: 12, status: 'active',
    title: 'Edge tests: how many at most',
    description: 'The most extra edge-case tests the reviewer model writes for one coder task (4 to 12).' },
  { key: 'edgeFixRounds', group: 'Models', type: 'number', default: 1, min: 0, max: 3, status: 'active',
    title: 'Edge tests: fix rounds',
    description: 'How many times the coder gets the failed edge tests of the winner and writes the answer again (0 = none).' },
  { key: 'agentModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Project agent model',
    description: 'The model that works on project files with tools. It must support tool calling. Examples: llama:qwen4-35b-a3b-ud-q4_k_xl (default, served by your llama.cpp or Strata server) or an Ollama model name such as qwen3.8:27b.' },
  { key: 'visionModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Vision model',
    description: 'The model that looks at attached pictures. The server or the model must have vision turned on; OfflineForeman checks it and says so when it is off.' },
  { key: 'agentFallbackModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Second model for a stuck project agent',
    description: 'When the project agent goes in circles with its main model, the work continues with this one for a while. It must support tool calling.' },
  { key: 'missionMaxRounds', group: 'Resources', type: 'number', default: 40, min: 1, max: 500, status: 'active',
    title: 'Rounds of a mission',
    description: 'The most steps a mission (a long job with a goal) takes before it stops and reports.' },
  { key: 'missionMaxMinutes', group: 'Resources', type: 'number', default: 480, min: 1, max: 10080, status: 'active',
    title: 'Minutes of a mission',
    description: 'The longest time a mission runs before it stops and reports.' },
  { key: 'decisionModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Decision model for checks',
    description: 'A model that answers yes/no questions about evidence with probabilities (nimble-v3). The mission uses it to check every requirement of the goal against the real project. Empty or not installed = off (the agent check and the critic are used alone).' },
  { key: 'agentMaxSteps', group: 'Resources', type: 'number', default: 150, min: 5, max: 3000, status: 'active',
    title: 'Steps of the project agent',
    description: 'The most tool calls the project agent makes in one task. It works as long as it makes progress; this only stops a run that never ends.' },
  { key: 'subagentMaxSteps', group: 'Resources', type: 'number', default: 25, min: 5, max: 200, status: 'active',
    title: 'Steps of a sub-agent',
    description: 'The most tool calls the read-only sub-agent (ws_task) makes for one search. Then it gives a summary of what it has found so far.' },
  { key: 'agentMaxMinutes', group: 'Resources', type: 'number', default: 120, min: 1, max: 1440, status: 'active',
    title: 'Minutes of the project agent',
    description: 'The longest time the project agent works on one task.' },
  { key: 'operatorModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Operator model',
    description: 'Acts on the computer with tools: programs, browser, files. Needs a model with tool calling.' },
  { key: 'generalModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'General worker model',
    description: 'Does tasks with the role "general".' },
  { key: 'disabledSkills', group: 'Models', type: 'list', default: [], status: 'active',
    title: 'Switched-off skills',
    description: 'Names of skills the manager may not choose. Managed on the Skills tab. One per line.' },
  { key: 'reviewEnabled', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Reviewer checks every result',
    description: 'A second model compares the worker\'s answer with the task. If it finds a problem, the worker gets a chance to fix it.' },
  { key: 'criticEnabled', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Critic checks every finished task',
    description: 'After a task, a model compares the result with your request and says whether it is done, partly done or not done. The verdict is shown and counted in the track record.' },
  { key: 'autoRefine', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Improve weak text answers once',
    description: 'When the critic finds a text answer partly or not done (score 6 or lower), the worker rewrites it once, fixing exactly what the critic listed. The new version is shown only if the critic scores it higher, so an answer is never made worse.' },
  { key: 'reviewerModel', group: 'Models', type: 'string', default: 'llama:qwen4-35b-a3b-ud-q4_k_xl', status: 'active',
    title: 'Reviewer model',
    description: 'Checks the worker\'s answer and the finished task. By default the main model through Strata.' },
  { key: 'splitCodeTasks', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Split big coding tasks into parts',
    description: 'When the manager lists separate parts of a big coding task, a worker writes each part first, then one more pass assembles them into the module, and the tests and reviewer run on the result. Experimental: measured against writing the whole module at once before you rely on it.' },
  { key: 'agentSecondReview', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Second review of the project agent',
    description: 'Before the project agent reports, the reviewer model reads the task statement and the changed files and names the requirements that are certainly not met, each with a counterexample. The agent gets them back and fixes what is really missing, twice at most. Experimental: measured on the hard benchmark before you rely on it.' },
  { key: 'agentStrictReview', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Strict review before the report',
    description: 'Before the project agent reports on a task with changes, a reviewer with a fresh context (the task, the diff of the changes and the input/error matrix) answers whether the work is complete. If it names defects, the agent fixes them once. Turn off to skip this extra model call.' },
  { key: 'agentSelfReview', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Self review before the report',
    description: 'After the project agent changes files and before it reports, it is asked once to review its own work (requirements, edge cases, project fit, real tests). Turn off to skip this nudge; the other reviews still run.' },
  { key: 'agentSkillChecklists', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Checklists for the project agent',
    description: 'The checklists (skills) that fit the task go into the project agent\'s system message at the start of the run. Turn off to give the agent no checklists.' },
  { key: 'traceTurns', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Trace every model turn',
    description: 'Writes every answer of the model into the event stream (content, thinking, tool calls, token counts, time). Used by the benchmark; leave off in normal work.' },
  { key: 'agentReviewParallel', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Second review in parallel',
    description: 'With the second review on, the reviewer starts in the background as soon as the project tests first pass, while the agent goes on writing its own tests. Its findings are handed over at the agent\'s next step, or before the report. Uses the processor at the same time as the agent. Experimental.' },
  { key: 'agentDiffCheck', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Old code against new code check',
    description: 'Before the project agent reports, OfflineForeman runs the version of each changed JavaScript file from before the work and the current one on the same inputs (the calls found in the old tests of the project, plus edge values: empty, "constructor", NaN, fewer arguments) and shows the agent every input where the results differ, so that it can restore behaviour that worked. Runs in a separate process with a time limit. Experimental: measured on the hard benchmark before you rely on it.' },
  { key: 'agentOrigStore', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Keep the original files for the project agent',
    description: 'At the start of a task that changes files, OfflineForeman copies the project files as they were into a read-only folder (.hub-orig) for the run. The agent can read them and check new code against them. The copy is removed when the run ends. Experimental.' },
  { key: 'agentOrigMaxFiles', group: 'Models', type: 'number', default: 3000, min: 100, max: 20000, status: 'active',
    title: 'Most files in the original copy',
    description: 'If the project has more files than this, the original copy is not made for the run.' },
  { key: 'agentOrigMaxMB', group: 'Models', type: 'number', default: 30, min: 1, max: 500, status: 'active',
    title: 'Biggest original copy, MB',
    description: 'If the files to copy add up to more than this many megabytes, the original copy is not made for the run.' },
  { key: 'agentNodeTool', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Node tool for the project agent',
    description: 'Gives the project agent the ws_node tool that runs a piece of JavaScript in a sandbox.' },
  { key: 'agentNodeTimeoutSec', group: 'Models', type: 'number', default: 10, min: 1, max: 60, status: 'active',
    title: 'Node tool time limit, seconds',
    description: 'Time limit of one ws_node run, in seconds.' },
  { key: 'agentNodeMaxRuns', group: 'Models', type: 'number', default: 60, min: 1, max: 500, status: 'active',
    title: 'Node tool runs per task',
    description: 'ws_node runs allowed per task.' },
  { key: 'agentMetricsTool', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Metrics tool for the project agent',
    description: 'Gives the agent the ws_metrics tool (code size and complexity of files).' },
  { key: 'agentAcceptance', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Acceptance check for the project agent',
    description: 'Before the work starts the model turns the task statement into checks (tests in .hub-accept) that ws_check runs.' },
  { key: 'agentAcceptMax', group: 'Models', type: 'number', default: 10, min: 3, max: 16, status: 'active',
    title: 'Acceptance checks: most per task',
    description: 'Most checks the acceptance step may build for one task.' },
  { key: 'agentAcceptEvidence', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Acceptance: no silent requirements',
    description: 'A requirement without a test is not counted as passed: one more try to write the test, project rules are collected for "do it like the others" requests, and the gate asks for file and line evidence. Needs the acceptance check and the gate.' },
  { key: 'agentAudit', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Audit: project against its documents',
    description: 'Before any change the system lists the rules of the documents and of the task that touch the work and checks which of them the code breaks or lacks. The agent is sent back with those points, then an independent check of the changes runs against the same list.' },
  { key: 'agentAuditMaxTokens', group: 'Models', type: 'number', default: 40000, min: 2000, max: 200000, status: 'active',
    title: 'Audit: project text budget, tokens',
    description: 'Most tokens of project files one audit call may send.' },
  { key: 'agentAuditReasoningBudget', group: 'Models', type: 'number', default: 8000, min: 0, max: 32000, status: 'active',
    title: 'Audit: reasoning budget, tokens',
    description: 'Reasoning budget for the model that compares the project with its documents.' },
  { key: 'agentAuditRounds', group: 'Models', type: 'number', default: 2, min: 0, max: 5, status: 'active',
    title: 'Audit: rounds of fixes',
    description: 'How many times the agent may be sent back with the audit points before the report.' },
  { key: 'agentAuditMaxItems', group: 'Models', type: 'number', default: 40, min: 5, max: 100, status: 'active',
    title: 'Audit: most points',
    description: 'Most audit points kept for one task.' },
  { key: 'agentAuditFacts', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Audit: facts from the system for the check',
    description: 'The check of the changes also gets the full list of changed files and a test run made by the system.' },
  { key: 'agentDeleteTool', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Agent: delete files',
    description: 'The agent gets a tool that deletes one file. A file it did not create needs your yes; a copy is kept for undo.' },
  { key: 'agentRepeatGuard', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Agent: no repeated calls',
    description: 'A call that already ran and whose result cannot have changed is not run again.' },
  { key: 'agentStopTests', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Agent: tests at the stop',
    description: 'When the agent stops, the system runs the project tests. Red tests send it back once; the report says if they are still red. Not used with the quality gate.' },
  { key: 'agentSecondTry', group: 'Models', type: 'boolean', default: false, status: 'active', hidden: true,
    title: 'Agent: second attempt on a red signal',
    description: 'When the work ends with red tests, at the step limit or with remarks of the check, the agent starts over once from the original files in a fresh window; the better attempt is kept by the tests. Experimental.' },
  { key: 'agentStableTail', group: 'Models', type: 'boolean', default: false, status: 'active', hidden: true,
    title: 'Agent: the request only grows',
    description: 'Notes and the plan are not repeated at the end of every request: they are in the results of the notes and plan calls, and a block of them is put in the history after a summary and every 20 steps. Old results are shortened only under pressure. Keeps the server cache of the request. Experimental.' },
  { key: 'agentUnstick', group: 'Models', type: 'boolean', default: true, status: 'active', hidden: true,
    title: 'Agent: break a repeated call',
    description: 'When the same tool call gets the same answer twice in a row, the repeated pairs are cut from the history, the next request gets a higher temperature once, and the model is told what to do next. Off: the old behaviour. Experimental.' },
  { key: 'agentClaimsCheck', group: 'Models', type: 'boolean', default: false, status: 'active', hidden: true,
    title: 'Agent: check the claims of texts',
    description: 'When the agent wrote text for readers (pages, letters, replies), one extra model call compares its prices, terms, guarantees, promises and facts with the source materials; the quotes are checked by code. Unconfirmed claims go back to the agent (two rounds at most), what stays is named in the report. Not run for code. Experimental.' },
  { key: 'agentStopTestSteps', group: 'Models', type: 'number', default: 15, min: 3, max: 40, status: 'active',
    title: 'Tests at the stop: reserve steps',
    description: 'Steps the agent gets to fix red tests after it was sent back.' },
  { key: 'agentAuditNeedsEvidence', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Audit: a remark needs evidence',
    description: 'A remark of the check of the changes without a file and line or an exact quote does not send the agent back; it stays in the report. Experimental.' },
  { key: 'agentProjectMemory', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Agent: project memory',
    description: 'Lessons from stopped runs and the project rules stay in front of the agent. Lessons are kept in the app data folder, one text file per project; delete a line to forget it.' },
  { key: 'agentLessonsMax', group: 'Models', type: 'number', default: 20, min: 1, max: 100, status: 'active',
    title: 'Project memory: lessons kept',
    description: 'The oldest lesson is dropped when there are more.' },
  { key: 'agentConsumersCheck', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Agent: check the users of changed exports',
    description: 'After a change of what a JS/TS module exports, the files that use it and were not opened are named to the agent once.' },
  { key: 'swarmEnabled', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Swarm: big requests as cards',
    description: 'A big request is split into cards by a brief model call; each card is done by the project agent, checked by code and by a checker, and rolled back when it fails. Off = the usual path.' },
  { key: 'swarmMaxRounds', group: 'Models', type: 'number', default: 2, min: 1, max: 5, status: 'active',
    title: 'Swarm: most rounds per card',
    description: 'How many times a failed card is sent back to the project agent before it is rolled back.' },
  { key: 'swarmMaxMinutes', group: 'Models', type: 'number', default: 120, min: 5, max: 600, status: 'active',
    title: 'Swarm: time budget, minutes',
    description: 'Time budget of one swarm request; after it the request stops and reports what is done.' },
  { key: 'swarmCardMaxMinutes', group: 'Models', type: 'number', default: 40, min: 1, max: 240, status: 'active',
    title: 'Swarm: time budget per card, minutes',
    description: 'Time budget of one card run by the project agent.' },
  { key: 'swarmBriefReasoningBudget', group: 'Models', type: 'number', default: 4000, min: 0, max: 16000, status: 'active',
    title: 'Swarm: brief reasoning budget, tokens',
    description: 'Reasoning budget for the model call that splits the request into items.' },
  { key: 'swarmScout', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Swarm: read-only look at the project first',
    description: 'Before the cards are made, a read-only sub-agent looks at the project for the request.' },
  { key: 'swarmChecker', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Swarm: independent checker',
    description: 'Each card that passed the code checks is also checked by a separate model call.' },
  { key: 'swarmSandbox', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Swarm: sandbox for scripts',
    description: 'node/npm commands and the swarm test runs read and write only in the copy and a temporary folder. Python and other programs are not limited.' },
  { key: 'checkerBudgetTokens', group: 'Models', type: 'number', default: 24000, min: 2000, max: 200000, status: 'active',
    title: 'Swarm: checker text budget, tokens',
    description: 'How much of the changed files the checker reads.' },
  { key: 'projectMapEnabled', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Project map',
    description: 'The app builds a map of the project (file names, sizes, symbols) and puts a short overview of it into the project agent\'s instructions. Off = nothing is added.' },
  { key: 'projectMapBudgetTokens', group: 'Models', type: 'number', default: 2000, min: 200, max: 20000, status: 'active',
    title: 'Project map: overview budget, tokens',
    description: 'Size of the project overview put into the agent\'s instructions.' },
  { key: 'agentSpecReasoningBudget', group: 'Models', type: 'number', default: 4096, min: 0, max: 16000, status: 'active',
    title: 'Spec checks: reasoning budget, tokens',
    description: 'Reasoning budget for the model that turns the task statement into checks.' },
  { key: 'agentGate', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Gate before the report',
    description: 'Before the agent report the system runs the project tests, the requirement tests and the size limits of the task and sends the agent back while they fail. Needs the acceptance check for the requirement tests.' },
  { key: 'agentGateRounds', group: 'Models', type: 'number', default: 4, min: 1, max: 8, status: 'active',
    title: 'Gate: most rounds per task',
    description: 'How many times the gate may send the agent back before the report for one task.' },
  { key: 'agentDisputeMax', group: 'Models', type: 'number', default: 3, min: 0, max: 10, status: 'active',
    title: 'Gate: most disputes per task',
    description: 'How many times a requirement test may be disputed for one task (by the agent or by the system).' },
  { key: 'agentGateBehaviour', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Gate: check the behaviour of the task',
    description: 'The gate also checks that the behaviour of the code is kept when the task asks for it.' },
  { key: 'agentBestState', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Keep the best state of the project',
    description: 'After each gate evaluation the best checked state of the files the agent changed is remembered; when the run ends on a worse state, the files go back to the best one. Needs the gate. "Original" files are those at the start of this task, not of the chat.' },
  { key: 'agentThinkOnEdit', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Reasoning before the first code edit',
    description: 'Experimental. The agent also thinks (reasoning budget) on up to 3 steps before its first edit of a non-test file once it has a plan, and on the step right after the gate sent it back.' },
  { key: 'agentSubstitute', group: 'Models', type: 'boolean', default: false, status: 'active',
    title: 'Substitute the agent model when it is stuck',
    description: 'When the agent was sent back twice because the project tests keep failing, the second agent model (Models tab) takes over for six steps, then the main model returns. Experimental.' },
  { key: 'agentReviewerOnCpu', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Run the second review on the processor',
    description: 'The reviewer for the second review runs on the processor, so it stays in memory next to the agent model on the graphics card and no model is reloaded. Slower to read (about 34 tokens a second for a 12B model), so the reviewer only gets the task statement and the changed files.' },
  { key: 'arbitrateTests', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Check a test that keeps failing',
    description: 'When the same assertion fails in two attempts in a row, the reviewer model works out the right value from the specification. If the test itself is wrong, that one assertion is dropped and the code is not blamed.' },
  { key: 'maxAnswerTokens', group: 'Models', type: 'number', default: 8000, min: 500, max: 32000, status: 'active',
    title: 'Longest worker answer (tokens)',
    description: 'One attempt is cut off after this many tokens, so a worker that rambles does not run for ten minutes. A cut answer counts like any other and goes to the checks.' },
  { key: 'workerThinking', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Let workers think first',
    description: 'Turn on the model\'s reasoning mode for the coder and worker models. Slower, and some models then spend the whole answer budget on reasoning. On by default; turn it off if a model spends the whole answer budget on reasoning.' },
  { key: 'workerReasoningBudget', group: 'Models', type: 'number', default: 4096, min: 0, max: 16000, status: 'active',
    title: 'Worker reasoning budget (tokens)',
    description: 'Reasoning tokens for the coder and worker models when thinking is on. The budget is added to the answer limit, so a model that thinks first still has room to write the code. 0 = no extra budget. If a worker still answers with no code, the step is retried once with thinking off.' },
  { key: 'workerTemperature', group: 'Models', type: 'number', float: true, allowEmpty: true, default: 0.6, min: 0, max: 2, status: 'active',
    title: 'Worker temperature (llama.cpp only)',
    description: 'Sampling temperature for the coder and worker models served by llama.cpp (llama: models). Empty = the built-in value of each step. Ollama and cloud models ignore it.' },
  { key: 'workerTopP', group: 'Models', type: 'number', float: true, allowEmpty: true, default: 0.95, min: 0, max: 1, status: 'active',
    title: 'Worker top-p (llama.cpp only)',
    description: 'Nucleus sampling for the coder and worker models served by llama.cpp (llama: models). Empty = the server default. Ollama and cloud models ignore it.' },
  { key: 'workerTopK', group: 'Models', type: 'number', allowEmpty: true, default: 20, min: 0, max: 200, status: 'active',
    title: 'Worker top-k (llama.cpp only)',
    description: 'Top-k sampling for the coder and worker models served by llama.cpp (llama: models). Empty = the server default. Ollama and cloud models ignore it.' },
  { key: 'agentTemperature', group: 'Models', type: 'number', float: true, allowEmpty: true, default: null, min: 0, max: 2, status: 'active',
    title: 'Agent temperature (llama.cpp only)',
    description: 'Sampling for the project agent and the manager models served by llama.cpp (llama: models): temperature. Empty = the server default, as before. Ollama and cloud models ignore it.' },
  { key: 'agentTopP', group: 'Models', type: 'number', float: true, allowEmpty: true, default: null, min: 0, max: 1, status: 'active',
    title: 'Agent top-p (llama.cpp only)',
    description: 'Sampling for the project agent and the manager models served by llama.cpp (llama: models): nucleus top-p. Empty = the server default, as before. Ollama and cloud models ignore it.' },
  { key: 'agentTopK', group: 'Models', type: 'number', allowEmpty: true, default: null, min: 0, max: 200, status: 'active',
    title: 'Agent top-k (llama.cpp only)',
    description: 'Sampling for the project agent and the manager models served by llama.cpp (llama: models): top-k. Empty = the server default, as before. Ollama and cloud models ignore it.' },
  { key: 'agentReasoningBudget', group: 'Models', type: 'number', default: 1024, min: 0, max: 16000, status: 'active',
    title: 'Project agent reasoning budget (tokens)',
    description: 'Reasoning tokens for the project agent. 0 = thinking always off. The budget is used on the first step, on the step after a failed tool call, and after red tests that were not changed since. Other steps run without thinking. Only llama.cpp server (llama: models) gets the budget; Ollama models ignore it.' },
  { key: 'agentPlanMaxConsecutive', group: 'Models', type: 'number', default: 3, min: 1, max: 50, status: 'active',
    title: 'Project agent: plan calls in a row (limit)',
    description: 'How many ws_plan calls in a row the project agent may make without another tool call. After that a call that creates or changes plan items is refused, and the agent is told to act. Marking a matrix row (check and how) is never refused.' },
  { key: 'agentThinking', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Project agent thinking',
    description: 'Reasoning for the project agent. Off = the agent never thinks, on any step, even with a reasoning budget. Planner, coder and reviewers are not changed. Only llama.cpp server (llama: models) gets reasoning.' },
  { key: 'planReasoningBudget', group: 'Models', type: 'number', default: 4096, min: 0, max: 16000, status: 'active',
    title: 'Plan reasoning budget on step 1 (tokens)',
    description: 'Reasoning tokens for the project agent on step 1 of a change task, when it writes the plan and the input/error matrix. The larger of this and the agent reasoning budget is used there. 0 = only the agent reasoning budget. Only llama: models get it.' },
  { key: 'planRequireMatrix', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'A change plan must have an input/error matrix',
    description: 'The plan of a change task must list the inputs and edge cases with the expected behaviour (the matrix). Before the report the agent marks each row with how it was checked. Off = the plan needs only its items.' },
  { key: 'inlineInputChars', group: 'Models', type: 'number', default: 3000, min: 500, max: 50000, status: 'active',
    title: 'Longest message the manager reads in full (characters)',
    description: 'A longer message is attached to the task as it is and passed to the worker unchanged; the manager only sees its beginning. This way long code or text is never retyped, cut or altered by the manager. If the attached text does not fit the context, the worker processes it in parts.' },
  { key: 'maxFixAttempts', group: 'Models', type: 'number', default: 5, min: 1, max: 12, status: 'active',
    title: 'Attempts per task',
    description: 'How many times the worker may try: the first answer plus fixes after failed tests or a reviewer problem. 1 = no fixing. While every new attempt is better than all earlier ones, the loop goes on past this number, up to twice as many (at most 12).' },
  { key: 'contextTokens', group: 'Models', type: 'number', default: 32768, min: 2048, max: 131072, status: 'active',
    title: 'Largest context (tokens)',
    description: 'The most a request may use. With adaptive context on, each request gets only what it needs up to this limit; a request that needs more is refused instead of being silently cut. Bigger needs more video memory.' },
  { key: 'llamaContextTokens', group: 'Models', type: 'number', allowEmpty: true, default: null, min: 2048, max: 262144, status: 'active',
    title: 'Context window for llama: models',
    description: 'Empty = ask the llama.cpp server for its real window (n_ctx); a number overrides. Ollama models keep using "Largest context". Same rules: with adaptive context each request gets only what it needs up to this limit. Bigger needs more video memory.' },
  { key: 'adaptiveContext', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Adaptive context',
    description: 'Pick the context size per request from the prompt length and the answer budget. If the model reports that the window was too small, the request is repeated with a bigger one. Off = always use the largest context.' },
  { key: 'minContextTokens', group: 'Models', type: 'number', default: 8192, min: 2048, max: 65536, status: 'active',
    title: 'Smallest context (tokens)',
    description: 'The floor for adaptive context. Changing the context size makes Ollama reload the model (5-15 s), so a floor of 8192 avoids reloads for small requests and matches the shared client.' },
  { key: 'keepAlive', group: 'Models', type: 'string', default: '30m', status: 'active',
    title: 'Keep models loaded for',
    description: 'How long a started model waits in memory for the next task (30m, 2h, -1 = until you kill it).' },
  { key: 'prewarmModels', group: 'Models', type: 'list', default: [], status: 'active',
    title: 'Models to start with the app',
    description: 'Loaded into memory when the window opens, so the first task does not wait. The big coder and the general model do not fit on the 16 GB card together. One per line.' },
  { key: 'externalRequestsDir', group: 'Models', type: 'string', allowEmpty: true, default: '', status: 'active',
    title: 'Folder with outside model requests',
    description: 'Show model requests made by other programs on this computer on the board, and let you stop them. A folder with one .json file per request. Empty = off. Use forward slashes.' },
  { key: 'externalEventsFile', group: 'Models', type: 'string', allowEmpty: true, default: '', status: 'active',
    title: 'File with outside-guard events',
    description: 'A JSON-lines file where the guard of outside requests writes why it stopped a request. The board shows the recent warnings and errors. Empty = off. Use forward slashes.' },
  { key: 'hardKill', group: 'Resources', type: 'boolean', default: true, status: 'active',
    title: 'Kill button may end the model process',
    description: 'If a model is still in memory 1.5 s after the polite unload request, end its runner process. Other programs using the same model lose their request.' },

  // Shared GPU
  { key: 'gpuLock', group: 'Resources', type: 'boolean', default: true, status: 'active',
    title: 'Wait in line for the graphics card',
    description: 'One request at a time, so a full card does not crash the model server.' },
  { key: 'minFreeVramMb', group: 'Resources', type: 'number', default: 1024, min: 0, max: 16384, status: 'planned',
    title: 'Free video memory required (MB)',
    description: 'Do not start a request when less is free.' },
  { key: 'requestTimeoutMin', group: 'Resources', type: 'number', default: 30, min: 1, max: 240, status: 'active',
    title: 'Longest request (minutes)',
    description: 'Stop a request that runs longer.' },

  // Strata start before an agent run
  { key: 'strataAutoStart', group: 'Models', type: 'boolean', default: true, status: 'active',
    title: 'Start Strata before an agent run',
    description: 'When the project agent model is llama: and the llama.cpp server does not answer, OfflineForeman starts Strata with the command below before the run and waits for it. Off = OfflineForeman starts nothing.' },
  { key: 'strataLaunchCmd', group: 'Models', type: 'string', chars: 'command', allowEmpty: true, default: '', status: 'active',
    title: 'Command that starts Strata',
    description: 'The command line that starts the model server before an agent run (for example C:\\models\\start-server.bat). Empty = you start the server yourself.' },
  { key: 'strataStartTimeoutSec', group: 'Models', type: 'number', default: 180, min: 10, max: 900, status: 'active',
    title: 'Wait for Strata (seconds)',
    description: 'How long OfflineForeman waits for the model server to answer after the start command. Longer = the run is refused with a timeout.' },
  { key: 'strataStopCmd', group: 'Models', type: 'string', chars: 'command', allowEmpty: true, default: '', status: 'active',
    title: 'Command that stops Strata',
    description: 'The command line that stops the model server (button "Stop the model"). Empty = the button cannot stop it.' },
];

function defaults() {
  return Object.fromEntries(SCHEMA.map((s) => [s.key, structuredClone(s.default)]));
}

// What a text setting may contain. A command has no quotes, no & | ; < > $ ` % ^ ( ): nothing that chains or substitutes commands.
const STRING_CHARS = {
  plain: /^[\w.:/-]{1,260}$/,
  path: /^[\p{L}\p{N}_ .:/\\()-]{1,260}$/u,
  command: /^[\p{L}\p{N}_ .:/\\=@+,-]{1,260}$/u,
  url: /^https?:\/\/[\w.:/~%-]{1,250}$/,
};

/** Checks one value; returns {ok, value} with the cleaned value. */
function clean(spec, raw) {
  switch (spec.type) {
    case 'boolean':
      return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false };
    case 'number': {
      // allowEmpty: null or '' means "not set"; float: the value keeps its decimals
      if (spec.allowEmpty && (raw === null || raw === '')) return { ok: true, value: null };
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return { ok: false };
      return { ok: true, value: Math.min(spec.max, Math.max(spec.min, spec.float ? raw : Math.round(raw))) };
    }
    case 'string':
      if (typeof raw !== 'string') return { ok: false };
      if (spec.allowEmpty && raw.trim() === '') return { ok: true, value: '' };
      return (STRING_CHARS[spec.chars] || STRING_CHARS.plain).test(raw.trim()) ? { ok: true, value: raw.trim() } : { ok: false };
    case 'enum':
      return spec.options.includes(raw) ? { ok: true, value: raw } : { ok: false };
    case 'list': {
      if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) return { ok: false };
      const items = [...new Set(raw.map((x) => x.trim()).filter(Boolean))].slice(0, 200);
      return { ok: true, value: items };
    }
    default:
      return { ok: false };
  }
}

/** Merges user values over the defaults. Unknown keys are dropped, bad values fall back. */
function normalize(input) {
  const values = defaults();
  const problems = [];
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  for (const spec of SCHEMA) {
    if (!(spec.key in src)) continue;
    const r = clean(spec, src[spec.key]);
    if (r.ok) values[spec.key] = r.value;
    else problems.push(`${spec.key}: invalid value, default used`);
  }
  for (const k of Object.keys(src)) {
    if (!SCHEMA.some((s) => s.key === k)) problems.push(`${k}: unknown setting, ignored`);
  }
  // one folder to set: when the project folder is empty, the project agent works in the first allowed folder
  if (!values.workspaceFolder && values.allowedFolders.length) values.workspaceFolder = values.allowedFolders[0];
  return { values, problems };
}

// Files saved before the server window became the default stored 131072 for llamaContextTokens as if it were chosen.
// Once (until a file carries the marker that save() writes), that value means "not set".
const MARK = 'llamaCtxMigrated';
// Files saved before the reviewer moved to the main model (Strata) stored gemma4:12b as chosen; once, that value means "default".
const MARK_REVIEWER = 'reviewerMigrated';

function load(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw[MARK] !== true && raw.llamaContextTokens === 131072) raw.llamaContextTokens = null;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw[MARK_REVIEWER] !== true && raw.reviewerModel === 'gemma4:12b') delete raw.reviewerModel;
    if (raw && typeof raw === 'object') {
      delete raw[MARK];
      delete raw[MARK_REVIEWER];
    }
    return normalize(raw);
  } catch (e) {
    const r = normalize({});
    if (e.code !== 'ENOENT') r.problems.push(`settings file unreadable (${e.message}), defaults used`);
    return r;
  }
}

function save(file, input) {
  const { values, problems } = normalize(input);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...values, [MARK]: true, [MARK_REVIEWER]: true }, null, 2) + '\n', 'utf8');
  return { values, problems };
}

/**
 * Writes only the keys in [partial] on top of the file as it is now (read again here),
 * so a write from one process does not erase what another one saved since it last read.
 * A bad value keeps the value on disk and adds a problem; an unknown key is ignored with a problem.
 */
function patch(file, partial) {
  const disk = load(file);
  const values = { ...disk.values };
  const problems = [];
  const src = partial && typeof partial === 'object' && !Array.isArray(partial) ? partial : {};
  for (const k of Object.keys(src)) {
    const spec = SCHEMA.find((s) => s.key === k);
    if (!spec) {
      problems.push(`${k}: unknown setting, ignored`);
      continue;
    }
    const r = clean(spec, src[k]);
    if (r.ok) values[k] = r.value;
    else problems.push(`${k}: invalid value, value on disk kept`);
  }
  const saved = save(file, values);
  return { values: saved.values, problems: [...disk.problems, ...problems, ...saved.problems] };
}

module.exports = { SCHEMA, defaults, normalize, load, save, patch };
