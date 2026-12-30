# olisikh Pi extensions

A monorepo of independent Pi extension packages. The root `package.json` exposes the 17 active entrypoints in the original loader order. `git-guard` is available separately and is not enabled by the root manifest.

Each `packages/<name>/package.json` also declares that package's own `pi.extensions` entrypoint and direct runtime dependencies. Relative helper modules and runtime data are copied inside each plugin package, not imported from the monorepo or another package. Duplicate copies of `lib/pi-constants.ts` deliberately retain the same event strings and `Symbol.for` keys. This keeps cross-plugin events interoperable even when plugins are selected independently; don't rename those constants in only one package.

## Packages

| Package | Notes / external requirements |
| --- | --- |
| statusline, upper-statusline | Pi status APIs and TUI; status rendering only. |
| prompt-latency | Pi lifecycle events. |
| welcome | Pi TUI; reads session metadata and bundled ANSI artwork; standard Node/Bun filesystem access. |
| code-highlighter | Pi TUI and installed Pi syntax-highlighting facilities. |
| pi-lens-warning-history | Hard-requires separately installed `pi-lens` at `$PI_CODING_AGENT_DIR/npm/node_modules/pi-lens/dist/index.js` (normally `~/.pi/agent/npm/node_modules/pi-lens/dist/index.js`). If absent or unloadable it warns clearly and disables warning-history only; it returns without preventing other root-listed plugins from loading. |
| wiki-memory | Pi coding agent and `typebox`; local Wiki registry/filesystem access. Uses `~/.config/llm-wiki/config.json` `hub_path` if present, otherwise the conventional `~/notes/50 Knowledge/LLM Wiki` fallback. Its automatic capture behavior is configurable with `PI_WIKI_AUTO_CAPTURE=0`; requires Pi's `finalize_wiki` tool for automatic captures. |
| graphify-integration | Pi coding agent; optionally invokes the external `graphify` executable and expects a Graphify project/output layout. Its test script preloads the real installed Pi `typebox` dependency; normal tests stub the CLI, while the opt-in Python shadow-package test runs only with `GRAPHIFY_LIVE_TESTS=1`. |
| working-indicator | Pi coding agent and shared event channels; may use shell/process info for display. |
| wezterm-attention | Pi coding agent; requires WezTerm environment/CLI for notifications; inactive outside supported WezTerm sessions. Herdr integration is conditional on `HERDR_ENV`, `HERDR_PANE_ID`, and `HERDR_SOCKET_PATH`. |
| yolo-mode | Pi coding agent; responds to shared mode events. |
| modes | Pi coding agent and `typebox`; stores/restores mode state via Pi session custom entries. |
| openai-context-variants | Pi coding agent; includes package-local `gpt-catalog.json`. |
| compaction-models | Pi AI and coding-agent APIs; uses configured provider/model availability and session data. |
| skill-command-visibility | Pi coding agent skill/frontmatter APIs. |
| session-naming | Pi coding agent and `typebox`. |
| pi-vim-extras | Requires the separately installed `pi-vim` extension to have registered its editor factory first; load this extension after `pi-vim`. It safely does nothing when that factory/API seam is absent. Clipboard reads and native writes depend on Pi's installed `@mariozechner/clipboard` or a supported native platform addon; terminal and OS support varies. |
| git-guard | Local adaptation of oh-pi's git-guard; install separately. Includes its upstream MIT notice. |

Pi-provided API packages and `typebox` are declared as `peerDependencies: "*"` in the root and relevant standalone manifests so extensions reuse Pi's host module instances. The legacy `@mariozechner/pi-*` imports were migrated to matching `@earendil-works/pi-*` names to avoid duplicate host packages. Node built-ins require no package install. Bun is used to run the included tests. Extensions needing local executables, terminal capabilities, Graphify, or WezTerm degrade or remain inactive when those prerequisites are absent. Clipboard and terminal integrations are platform-specific; the implementation is not a promise of uniform behavior on non-macOS terminals.

## Installation

Install the default collection with `pi install git:github.com/olisikh/pi-extensions`. To install just one plugin, clone this repository and run `pi install "$PWD/packages/<name>"` from its root; keep that checkout available because Pi loads local packages in place. Alternatively, use the object form of Pi's package settings to filter the root manifest by `packages/<name>/index.ts`. Install `pi-vim` and `pi-lens` separately when using their adapters.

## Tests

For development, run `npm install` once at the repository root to install the declared Pi peer packages for tests outside the Pi runtime. Run package suites with `bun run --cwd packages/<name> test`; most package scripts invoke `bun test`. `graphify-integration` preloads `graphify-test-preload.ts` to resolve Pi's installed `typebox` and runs both lifecycle and Graphify-tools tests. `pi-vim-extras` runs its main, clipboard, navigation, and visual test files in separate Bun processes because the main suite mocks Pi TUI. The visual-line integration cases skip unless `PI_VIM_OFFICIAL_ENTRY` points to an installed official pi-vim entrypoint. Run the cross-package YOLO/statusline integration test with `bun run test:cross-plugin` from the repository root. The remaining suites cover welcome, compaction-models, modes, openai-context-variants, pi-lens-warning-history, session-naming, wezterm-attention, wiki-memory, working-indicator, and yolo-mode. The OpenAI configuration integration assertion requires `PI_TEST_CONFIGS_JSON` pointing to evaluated dotfiles configuration; without it, that assertion skips while the standalone request-rewriting tests run. Tests are intentionally package-local unless they exercise multiple plugins.

## Attribution

`git-guard` is adapted from [ifiokjr/oh-pi](https://github.com/ifiokjr/oh-pi); its upstream MIT notice is included in `packages/git-guard/LICENSE.upstream`. The `pi-vim-extras` double-Escape state machine is adapted from [pi-double-esc](https://github.com/monotykamary/pi-double-esc), which declares MIT in its package metadata. No repository-wide license has been specified.
