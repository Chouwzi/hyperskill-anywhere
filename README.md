# Hyperskill Anywhere

**Open-source Hyperskill Academy (JetBrains Academy) client for VS Code, Neovim (LazyVim), Android Termux, and the terminal, compatible with IntelliJ IDEA's YAML v5 and `storage_v3` project format.**

Work on Hyperskill projects in VS Code, Neovim, Termux, or the terminal while keeping the same project directory readable and writable by IntelliJ IDEA, and address three stage-switching and history bugs present in JetBrains' `HyperskillAcademy 2026.23` plugin.

---

## Overview

1. **Supported Clients (Desktop and Android Termux)**:
   - **VS Code Extension** (`packages/vscode`): Bundled into a single JavaScript file (`dist/extension.js`) with `esbuild`, providing Activity Bar views, a Webview Task Panel, Problems tab compiler diagnostics, and side-by-side snapshot diffs.
   - **Neovim / LazyVim Plugin** (`packages/nvim`): Async `vim.system` client with **Snacks.picker / Telescope / fzf-lua**, `which-key` v3, `lualine`, quickfix compiler diagnostics, and responsive Android Termux tablet/phone floats.
   - **CLI** (`packages/cli`): Standalone `hyperskill` / `hs` binary written in TypeScript/Node.js without native C++ addons (depends only on Node.js built-ins and `yaml`), providing text output and `--json` envelopes for editor integrations and scripting on desktop and Android Termux.
2. **Bidirectional IntelliJ IDEA Format Compatibility**:
   - Reads and writes IntelliJ's **YAML v5** course files (`course-info.yaml`, `course-remote-info.yaml`, `lesson-info.yaml`, `task-info.yaml`, `task-remote-info.yaml`), SQLite template store (`.idea/.author_contents_storage_db`), and **binary `storage_v3` snapshot DAG** (`.idea/frameworkLessonHistory/storage_v3` — 6-bit recursive varints, Java Modified UTF-8, RFC 1950 zlib framing, exact Blob/Snapshot/Commit SHA-256 hashing).
3. **Fixes for 3 IntelliJ `HyperskillAcademy 2026.23` Bugs**:

| Bug | Behavior in IntelliJ `HyperskillAcademy 2026.23` | Behavior in Hyperskill Anywhere |
|---|---|---|
| **Bug A — Silent File Loss** | `FrameworkLessonManagerImpl.withoutDeletedTemplateFiles` silently deletes learner-created files during stage switching whenever `learnerModified` metadata is absent or `task-info.yaml` lacks those files. | **Preserves Learner Files on Stage Switch**: Removes the `withoutDeletedTemplateFiles` filter, adds missing `learner_created: true` entries in `task-info.yaml`, verifies pre-switch commits before writing, and supports `keep` / `replace` / `merge` conflict strategies. |
| **Bug B — Blind History Diff & Broken Restore** | `HistoryLinkHandler.showDiff` only diffs files currently existing on disk (`mapNotNull`), falsely reporting `"Contents are identical"` when learner files were deleted; `ApplyCodeAction` throws `IllegalStateException` on deleted files. | **Union Diff (`disk ∪ snapshot`) & Snapshot Restore**: Lists `DELETED`, `MODIFIED`, `ADDED`, and `UNCHANGED` files across disk and snapshot, opens side-by-side diffs for deleted files, and supports single-file and whole-snapshot restore (auto-saving current state first so restores can be reverted). |
| **Bug C — 20-Commit History Ceiling** | `HistoryTab.collectCommitsForRef` uses recursive DFS hardcoded to stop at `depth > 20`, hiding older commits once a project accumulates auto-saves. | **Paginated DAG Traversal**: Priority-queue (`max-heap` by timestamp) cursor pagination traverses commit history and merge parents back to the root commit without a 20-commit depth limit. |

---

## Repository Layout

```text
hyperskill-anywhere/
├── packages/
│   ├── core/          # @hyperskill-anywhere/core — Auth (PKCE), REST/WS API, storage_v3, YAML v5, StageSwitcher, runners
│   ├── cli/           # @hyperskill-anywhere/cli  — `hyperskill` / `hs` CLI + `--json` protocol
│   ├── vscode/        # hyperskill-anywhere       — VS Code extension (esbuild bundle)
│   └── nvim/          # hyperskill.nvim           — Neovim 0.10+ / LazyVim plugin
├── scripts/
│   └── termux-install.sh  # Android Termux + LazyVim setup script
└── docs/
    ├── SPEC_API_AND_RUNNERS.md     # OAuth2 PKCE, REST/Centrifugo WS API & test runner spec
    └── SPEC_FORMAT_AND_STORAGE.md  # storage_v3 binary spec, YAML v5 schema & Bug A/B/C analysis
```

---

## Quickstart

### 1. VS Code Extension

See [`packages/vscode/README.md`](packages/vscode/README.md) for details.

```bash
git clone https://github.com/Chouwzi/hyperskill-anywhere.git
cd hyperskill-anywhere
npm install
npm run build

# Package the .vsix and install it into VS Code
npm run package -w hyperskill-anywhere
code --install-extension packages/vscode/hyperskill-anywhere-0.1.0.vsix
```

Once installed:
1. Open any existing Hyperskill project folder (containing `course-info.yaml`), **or** run **`Hyperskill: Login`** followed by **`Hyperskill: Open Project`** from the Command Palette (automatically opens the latest active stage and restores the latest server submission files when signed in).
2. Click the **Hyperskill** icon in the Activity Bar to access **Stages** (including **Jump to Latest Active Stage**), **History (Fixed Union Diff)**, and **Submissions** (including **Pull Submission from Server**), or click the status bar item (`Hyperskill: Stage N/M`) to open the themed **Task Panel**.

---

### 2. Android Termux + Neovim (LazyVim)

See [`packages/nvim/README.md`](packages/nvim/README.md) for details.

#### Termux Setup Script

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
      { "<leader>hL", "<cmd>Hyperskill latest<cr>", desc = "Hyperskill: Jump to latest active stage" },
      { "<leader>hg", "<cmd>Hyperskill stages<cr>", desc = "Hyperskill: Stages picker" },
      { "<leader>hh", "<cmd>Hyperskill history<cr>", desc = "Hyperskill: History / Diff / Restore" },
      { "<leader>hS", "<cmd>Hyperskill submissions<cr>", desc = "Hyperskill: Past submissions" },
      { "<leader>hP", "<cmd>Hyperskill pull-submission<cr>", desc = "Hyperskill: Pull latest submission" },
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

# Open a Hyperskill project by ID or URL (auto-opens latest active stage & restores server submissions; add --no-submissions to skip)
hyperskill open 125 --dir ./my-projects

# Daily workflow inside any project directory
hyperskill status
hyperskill desc
hyperskill stages
hyperskill check                 # Run local tests only (default)
hyperskill check --submit        # Run local tests + submit result
hyperskill next                  # Switch to next stage (preserves learner files)
hyperskill prev                  # Switch to previous stage (preserves learner files)
hyperskill latest                # Jump to latest active stage (same as: hyperskill switch latest)
hyperskill switch latest         # Jump to latest active stage
hyperskill switch 3 --strategy keep|replace|merge

# Pull remote submissions into workspace (backs up current files in storage_v3 first)
hyperskill submissions
hyperskill pull-submission [submissionId] [--stage <n>] [--solved-only]
hyperskill pull                  # Alias for pull-submission

# storage_v3 History, Union Diff & Restore
hyperskill history --limit 50
hyperskill history --cursor <nextCursor>
hyperskill diff <commitHash>
hyperskill restore <commitHash> --file src/Main.java
hyperskill restore <commitHash> --all

# Sync remote metadata (optionally jump to latest stage & pull latest submission) & check local toolchains
hyperskill sync
hyperskill sync --pull-submissions --latest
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

- **[`docs/SPEC_API_AND_RUNNERS.md`](docs/SPEC_API_AND_RUNNERS.md)** — OAuth2 PKCE (`127.0.0.1:63342..63362`), 20 Hyperskill REST endpoints, Centrifugo v2 WebSocket state machine, submission/quiz contracts, and multi-language test runner protocols.
- **[`docs/SPEC_FORMAT_AND_STORAGE.md`](docs/SPEC_FORMAT_AND_STORAGE.md)** — Byte-level `storage_v3` specification with verified test vectors, YAML v5 schemas, StageSwitcher state machine, and bytecode-verified root cause analyses for Bugs A, B, and C.

---

## Tóm tắt nhanh (Tiếng Việt)

**Hyperskill Anywhere** hỗ trợ làm các project của **Hyperskill (JetBrains Academy)** trên **VS Code**, **Neovim (LazyVim)** (bao gồm **Android Termux**) hoặc **Terminal CLI**, đọc và ghi cùng định dạng `course-info.yaml` (YAML v5) và lịch sử `storage_v3` của IntelliJ IDEA.

- **Khắc phục 3 lỗi của plugin IntelliJ (`2026.23`)**: giữ lại các file do người học tạo khi chuyển stage; hiển thị Union Diff (bao gồm file đã xóa khỏi ổ đĩa) kèm lệnh khôi phục từng file hoặc cả snapshot; phân trang lịch sử `storage_v3` không bị giới hạn 20 commit.
- **Đồng bộ stage & submission từ server**: Lệnh `open` tự động mở stage đang làm và tải submission mới nhất từ server khi đã đăng nhập; hỗ trợ nhảy thẳng tới stage mới nhất (`latest` / `switch latest`), kéo submission về workspace kèm sao lưu `storage_v3` (`pull-submission` / `pull`), và `sync --pull-submissions --latest` trên VS Code, Neovim và CLI.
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
