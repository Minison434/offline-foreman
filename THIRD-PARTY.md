# Third-party components (checked 2026-12-23)

PolyForm Strict 1.0.0 covers only the original code of this project.
Everything below keeps its own license.

## Code included in this repository

| Component | Where | Author | License | Changes |
|---|---|---|---|---|
| [Freefall](https://github.com/walidboulanouar/freefall), commit 8fc22dd | `src/main/quick/match.js`, `src/main/voice/risk.js` | Freefall contributors (2026) | MIT, text in `docs/licenses/freefall-MIT.txt` | portions of the Python sources adapted to JavaScript |

## Installed by npm (not stored in the repository)

| Package | Version | License | Use |
|---|---|---|---|
| [pdfjs-dist](https://github.com/mozilla/pdfjs-dist) | 6.4.299 | Apache-2.0 | runtime, PDF text |
| [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) and platform builds | 1.0.13 | MIT | optional dependency of pdfjs-dist |
| [electron](https://github.com/electron/electron) | 45.0.0 | MIT (bundles Chromium and other components under their own licenses) | development / runtime shell |
| transitive npm packages | see `package-lock.json` | MIT, ISC, Apache-2.0 | install tooling |

No binary build is distributed. A future installer must ship the Electron and
Chromium license files and the licenses of the bundled npm packages.

## Separate programs (user installs them; not included)

| Program | How it is used | License |
|---|---|---|
| [Strata](https://github.com/Niko1221/Strata) by Niko1221 and contributors | starts the user's own launch script; HTTP API | [MIT](https://github.com/Niko1221/Strata/blob/main/LICENSE) |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | runs `llama-server`; HTTP API | MIT |
| [Ollama](https://github.com/ollama/ollama) | HTTP API on 127.0.0.1 | MIT |
| [whisper.cpp](https://github.com/ggml-org/whisper.cpp) v1.7.6 | `tools/voice-fetch.js` downloads the official release on the user's request | MIT (the archive also contains SDL2.dll, part of SDL, zlib license) |
| Google Chrome / Microsoft Edge | optional: opens pages on request and draws the test pictures of `tools/visionbench` | proprietary, user's own install |

## Models (not included; downloaded by the user from the publisher)

| Model | License as stated by the publisher |
|---|---|
| [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) | Apache-2.0 (quantized builds: check the page you download from) |
| [Gemma 4 12B](https://huggingface.co/google/gemma-4-12b-it) | Apache-2.0 |
| [bge-m3](https://huggingface.co/BAAI/bge-m3) | MIT |
| [Whisper GGML weights](https://huggingface.co/ggerganov/whisper.cpp) | MIT (as recorded in `src/main/voice/manifest.json`) |
| [Laguna XS 2.1](https://huggingface.co/poolside/Laguna-XS-2.1) | OpenMDW-1.1 |
| other model names in settings, docs or tests | not bundled; see the publisher's page |

## Optional online services

Cloud providers listed in `src/main/cloud-providers.js` and web search
(DuckDuckGo, Bing) are used only when the user turns them on, under the
providers' own terms. No affiliation.
