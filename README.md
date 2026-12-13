# Hyperskill Anywhere

**Lightweight, open-source Hyperskill Academy (JetBrains Academy) client for VS Code, Neovim (LazyVim), Android Termux, and the Terminal — with 100% bidirectional IntelliJ IDEA `storage_v3` compatibility.**

Solve Hyperskill projects anywhere without IntelliJ IDEA's multi-gigabyte RAM overhead, switch seamlessly back and forth between IntelliJ IDEA and VS Code / Neovim / Termux on the same project folder, and avoid the data-loss and history bugs present in JetBrains' `HyperskillAcademy 2026.23` plugin.

---

## Why Hyperskill Anywhere?

1. **Works Everywhere (Desktop & Mobile)**:
   - **VS Code Extension** (`packages/vscode`): Lightweight single-file `esbuild` bundle with Activity Bar views, themed Webview Task Panel, Problems tab compiler diagnostics, and native side-by-side snapshot diffs.
   - **Neovim / LazyVim Plugin** (`packages/nvim`): Async `vim.system` client with **Snacks.picker / Telescope / fzf-lua**, `which-key` v3, `lualine`, quickfix compiler diagnostics, and responsive Android Termux tablet/phone floats.
   - **Cross-Platform CLI** (`packages/cli`): Standalone `hyperskill` / `hs` binary with human-readable output and strict `--json` envelopes for editor integrations and scripting (zero native C++ addons — installs cleanly on Android Termux!).
2. **100% Bidirectional IntelliJ IDEA Compatibility**:
   - Reads and writes IntelliJ's exact **YAML v5** course files (`course-info.yaml`, `course-remote-info.yaml`, `lesson-info.yaml`, `task-info.yaml`, `task-remote-info.yaml`), SQLite template store (`.idea/.author_contents_storage_db`), and **binary `storage_v3` snapshot DAG** (`.idea/frameworkLessonHistory/storage_v3` — 6-bit recursive varints, Java Modified UTF-8, RFC 1950 zlib framing, exact Blob/Snapshot/Commit SHA-256 hashing).
3. **Fixes 3 Critical IntelliJ `HyperskillAcademy 2026.23` Bugs**:

| Bug | Behavior in IntelliJ `HyperskillAcademy 2026.23` | Fixed Behavior in Hyperskill Anywhere |
|---|---|---|
| **Bug A — Silent File Loss** | `FrameworkLessonManagerImpl.withoutDeletedTemplateFiles` silently deletes learner-created files during stage switching whenever `learnerModified` metadata is absent or `task-info.yaml` lacks those files. | **Lossless Stage Switching**: Removes the destructive filter completely, self-heals `learner_created: true` in `task-info.yaml`, verifies pre-switch commits before any write, and supports `keep` / `replace` / lossless `merge` conflict strategies. |
| **Bug B — Blind History Diff & Broken Restore** | `HistoryLinkHandler.showDiff` only diffs files currently existing on disk (`mapNotNull`), falsely reporting `"Contents are identical"` when learner files were deleted; `ApplyCodeAction` throws `IllegalStateException` on deleted files. | **Full Union Diff (`disk ∪ snapshot`) & Atomic Restore**: Displays every `DELETED`, `MODIFIED`, `ADDED`, and `UNCHANGED` file, opens side-by-side diffs even for deleted files, and provides one-click single-file and full-snapshot restore (auto-saving first so every restore is undoable). |
| **Bug C — 20-Commit History Ceiling** | `HistoryTab.collectCommitsForRef` uses recursive DFS hardcoded to stop at `depth > 20`, hiding older commits once a project accumulates auto-saves. | **Unbounded Chronological DAG Pagination**: Priority-queue (`max-heap` by timestamp) cursor pagination traverses arbitrarily deep histories (hundreds/thousands of commits + merges) all the way back to the root commit. |

---

## Repository Layout

```text
hyperskill-anywhere/
├── packages/
│   ├── core/          # @hyperskill-anywhere/core — Auth (PKCE), REST/WS API, storage_v3, YAML v5, StageSwitcher, runners
│   ├── cli/           # @hyperskill-anywhere/cli  — `hyperskill` / `hs` CLI + `--json` protocol
│   ├── vscode/        # hyperskill-anywhere       — Lightweight VS Code Extension (esbuild bundle)
│   └── nvim/          # hyperskill.nvim           — Neovim 0.10+ / LazyVim plugin
├── scripts/
│   └── termux-install.sh  # One-step Android Termux + LazyVim installer
└── docs/
    ├── SPEC_API_AND_RUNNERS.md     # Full OAuth2 PKCE, REST/Centrifugo WS API & test runner spec
    └── SPEC_FORMAT_AND_STORAGE.md  # Full storage_v3 binary spec, YAML v5 schema & Bug A/B/C analysis
```

---

## Quickstart

### 1. VS Code Extension

See full details in [`packages/vscode/README.md`](packages/vscode/README.md).

```bash
git clone https://github.com/Chouwzi/hyperskill-anywhere.git
cd hyperskill-anywhere
npm install
npm run build

# Package a lightweight .vsix and install it into VS Code
npm run package -w hyperskill-anywhere
code --install-extension packages/vscode/hyperskill-anywhere-0.1.0.vsix
```

Once installed:
1. Open any existing Hyperskill project folder (containing `course-info.yaml`), **or** run **`Hyperskill: Login`** followed by **`Hyperskill: Open Project`** from the Command Palette.
2. Click the **Hyperskill** icon in the Activity Bar to access **Stages**, **History (Fixed Union Diff)**, and **Submissions**, or click the status bar item (`Hyperskill: Stage N/M`) to open the themed **Task Panel**.

---

### 2. Android Termux + Neovim (LazyVim)

See full details in [`packages/nvim/README.md`](packages/nvim/README.md).

#### One-Line Termux Setup

```bash
git clone https://github.com/Chouwzi/hyperskill-anywhere.git ~/hyperskill-anywhere
bash ~/hyperskill-anywhere/scripts/termux-install.sh --from-source ~/hyperskill-anywhere --write-lazyvim
```

Optional language toolchains on Termux: add `--with-java` (installs native `openjdk-21` and configures Gradle for Android Bionic libc without glibc Foojay downloads), `--with-python`, `--with-go`, or `--with-rust`.

#### Manual LazyVim Spec

Copy [`packages/nvim/lazy.lua`](packages/nvim/lazy.lua) into `~/.config/nvim/lua/plugins/hyperskill.lua`, or add:

```lua
return {
  {
    "Chouwzi/hyperskill-anywhere",
    name = "hyperskill.nvim",
    cmd = { "Hyperskill" },
    keys = {
      { "<leader>hd", "<cmd>Hyperskill desc<cr>", desc = "Hyperskill: Task description" },
      { "<leader>hc", "<cmd>Hyperskill check<cr>", desc = "Hyperskill: Check stage" },
      { "<leader>hs", "<cmd>Hyperskill submit<cr>", desc = "Hyperskill: Submit solution" },
      { "<leader>hn", "<cmd>Hyperskill next<cr>", desc = "Hyperskill: Next stage" },
      { "<leader>hp", "<cmd>Hyperskill prev<cr>", desc = "Hyperskill: Previous stage" },
      { "<leader>hg", "<cmd>Hyperskill stages<cr>", desc = "Hyperskill: Stages picker" },
      { "<leader>hh", "<cmd>Hyperskill history<cr>", desc = "Hyperskill: History / Diff / Restore" },
      { "<leader>hS", "<cmd>Hyperskill submissions<cr>", desc = "Hyperskill: Past submissions" },
      { "<leader>ho", "<cmd>Hyperskill open<cr>", desc = "Hyperskill: Open project" },
      { "<leader>hl", "<cmd>Hyperskill login<cr>", desc = "Hyperskill: Login" },
      { "<leader>hi", "<cmd>Hyperskill status<cr>", desc = "Hyperskill: Project status" },
    },
    init = function(plugin)
      if plugin and plugin.dir then
        local subdir = plugin.dir .. "/packages/nvim"
        if vim.fn.isdirectory(subdir) == 1 then
          vim.opt.rtp:append(subdir)
        end
      end
    end,
    opts = {},
  },
}
```

> **Android Termux Login Tip**: Use `:Hyperskill login` (or `hyperskill login --manual`). Even if Android suspends Termux while Chrome is open, your PKCE verifier is persisted securely (`0600`) so pasting the final `http://127.0.0.1:63342/api/hyperskill/oauth?code=...` address bar URL completes login reliably.

---

### 3. Standalone CLI (`hyperskill` / `hs`)

```bash
# Build & link locally from this repository
npm install
npm run build
npm link -w @hyperskill-anywhere/cli

# Authenticate (desktop loopback OAuth, or --manual for SSH / Android Termux)
hyperskill login
hyperskill login --manual
hyperskill whoami

# Open a Hyperskill project by ID or URL
hyperskill open 125 --dir ./my-projects

# Daily workflow inside any project directory
hyperskill status
hyperskill desc
hyperskill stages
hyperskill check                 # Run local tests + submit result
hyperskill check --no-submit     # Local tests only
hyperskill next                  # Lossless stage propagation
hyperskill prev                  # Lossless backward switch
hyperskill switch 3 --strategy keep|replace|merge

# Fixed storage_v3 History, Union Diff & One-Click Restore
hyperskill history --limit 50
hyperskill history --cursor <nextCursor>
hyperskill diff <commitHash>
hyperskill restore <commitHash> --file src/Main.java
hyperskill restore <commitHash> --all

# Sync remote metadata & check local environment toolchains
hyperskill sync
hyperskill doctor
```

Every command supports `--json` (emitting a single `{ "ok": true, "data": ... }` or `{ "ok": false, "error": { "code", "message" } }` envelope) and `--cwd <dir>`.

---

## Supported Languages & Local Test Runners

| Language | Build / Test Runner | Notes |
|---|---|---|
| **Java / Kotlin / Scala** | Gradle Wrapper (`./gradlew :<module>:test --rerun-tasks`) | Always invokes targeted subproject task (avoids Hyperskill `settings.gradle` phantom subproject bug); JUnit XML + `hs-test` stacktrace parsing + `testClasses` compile diagnostics |
| **Python** | `python tests.py` (`hs-test-python`) & `python -m unittest` | `#educational_plugin` protocol parser + `unittest` & `PyStderrAnalyzer` |
| **JavaScript / TypeScript** | Jest (`npx jest --json --runInBand`) | Structured JSON assertion & syntax error parsing |
| **Go** | `go test -v -json ./...` | NDJSON event stream & build error parsing |
| **Rust** | `cargo test --color never` | Panic/assertion extraction + `--no-run` compiler diagnostic fallback |
| **Output / CLI Tasks** | `input.txt` → stdout vs `output.txt` | Local diff runner for `OutputTask` across languages |
| **Remote / Code / Quiz / Theory** | Hyperskill REST + Centrifugo v2 WebSocket | Real-time WS grading with automatic exponential backoff HTTP polling fallback; all 13 quiz reply schemas supported |

---

## Technical Specifications

- **[`docs/SPEC_API_AND_RUNNERS.md`](docs/SPEC_API_AND_RUNNERS.md)** — Complete OAuth2 PKCE (`127.0.0.1:63342..63362`), 20 Hyperskill REST endpoints, Centrifugo v2 WebSocket state machine, submission/quiz contracts, and multi-language test runner protocols.
- **[`docs/SPEC_FORMAT_AND_STORAGE.md`](docs/SPEC_FORMAT_AND_STORAGE.md)** — Byte-level `storage_v3` specification with verified test vectors, YAML v5 schemas, StageSwitcher state machine, and bytecode-verified root cause analyses for Bugs A, B, and C.

---

## Tóm tắt nhanh (Tiếng Việt)

**Hyperskill Anywhere** giúp bạn học và giải các project của **Hyperskill (JetBrains Academy)** trực tiếp trên **VS Code**, **Neovim (LazyVim)** (kể cả trên **Android Termux**), hoặc **Terminal CLI** mà không cần mở IntelliJ IDEA nặng RAM — đồng thời tương thích 100% hai chiều với định dạng `course-info.yaml` và lịch sử `storage_v3` của IntelliJ IDEA.

- **Khắc phục 3 lỗi nghiêm trọng của plugin IntelliJ (`2026.23`)**: không bao giờ tự xóa file do người học tạo khi chuyển stage; xem đầy đủ Union Diff (kể cả file đã bị xóa) và khôi phục 1-click; duyệt toàn bộ lịch sử `storage_v3` không bị giới hạn 20 commit.
- **VS Code**: Build bằng `npm install && npm run build && npm run package -w hyperskill-anywhere`, sau đó cài file `.vsix` sinh ra.
- **Android Termux + LazyVim**: Chạy `bash scripts/termux-install.sh --from-source . --write-lazyvim` và đăng nhập bằng `:Hyperskill login` (hỗ trợ chế độ dán URL/code `--manual` an toàn khi Android tạm dừng Termux).

---

## Development & Testing

```bash
# Install dependencies across workspaces
npm install

# Type-check & build core, cli, and VS Code extension bundle
npm run build

# Run Node test suites (core, cli, vscode)
npm test

# Run headless Neovim plugin test suite (requires Neovim >= 0.10)
nvim --headless -u NONE -l packages/nvim/tests/run_tests.lua

# Validate Termux installer syntax
bash -n scripts/termux-install.sh
```

## Security & Privacy

- OAuth2 uses public PKCE (`S256`) with strict loopback origin/state verification (`127.0.0.1:63342..63362`).
- Credentials are stored locally in `$XDG_CONFIG_HOME/hyperskill-anywhere/credentials.json` (or `%APPDATA%\hyperskill-anywhere\credentials.json` on Windows) with `0600` permissions on POSIX systems and are never printed to logs or JSON outputs.
- VS Code Task Panel webviews sanitize `task.html` and enforce a strict nonce-based Content Security Policy (`default-src 'none'`).

## License

[MIT](LICENSE)
