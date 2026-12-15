# Hyperskill Anywhere for VS Code

VS Code extension for **Hyperskill Academy (JetBrains Academy)** projects, reading and writing IntelliJ IDEA's YAML v5 course format and `.idea/frameworkLessonHistory/storage_v3` snapshots.

## Features

- **Single-File Bundle**: Bundled with `esbuild` into `dist/extension.js` without shipping `node_modules` in the `.vsix` package.
- **Fixes for 3 IntelliJ HyperskillAcademy (`2026.23`) Bugs**:
  1. **Preserves Learner Files on Stage Switch**: Removes IntelliJ's `withoutDeletedTemplateFiles` filter, adds missing `learner_created: true` entries in `task-info.yaml`, and commits a verified pre-switch snapshot before writing.
  2. **Union History Diff & Snapshot Restore**: Expanding a commit in **History (Fixed Union Diff)** runs `(disk ∪ snapshot)` showing `DELETED`, `MODIFIED`, `ADDED`, and `UNCHANGED` files. Selecting any file — including a `DELETED` file missing from disk — opens VS Code's side-by-side Diff Editor via `hyperskill-snapshot://`, with **Restore File** and **Restore Snapshot** actions.
  3. **Paginated History**: Browse `storage_v3` commits beyond IntelliJ's 20-commit DFS cutoff using `"Load more commits..."` cursor pagination.
- **Activity Bar Views**:
  - **Stages**: Project stages with pass/fail/active status icons, stage switching, and a toolbar button to jump directly to the latest active stage.
  - **History (Fixed Union Diff)**: Paginated `storage_v3` DAG explorer, diff viewer, and file/snapshot restore actions.
  - **Submissions**: Browse, diff, and pull remote Hyperskill submissions into your workspace (backing up current workspace files in `storage_v3` History first), with both a toolbar button to pull the latest submission and an inline pull action on each submission item.
- **Automatic Active Stage & Submission Restore on Open**:
  - `Hyperskill: Open Project` opens the latest active (first uncompleted) stage and restores the latest server submission files when signed in, reporting the opened stage and loaded submission ID.
- **Task Panel Webview**:
  - **Description** (strict-CSP sanitized `task.html` styled with VS Code theme tokens + last check feedback), **Topics**, **Submissions** (with **Pull Latest Submission** and per-submission **Pull to Workspace** actions), and **History** tabs, plus **Check**, **Submit**, **Prev**, **Next**, **Latest Stage** (shown when not on the latest active stage), and **Sync** buttons.
- **Multi-Language Compilation Diagnostics**:
  - Failed local checks parse Java, Kotlin, Rust, Go, Python, TypeScript/JavaScript, and C/C++ compiler errors directly into VS Code's **Problems** tab.
- **Automatic `storage_v3` Snapshots**:
  - Debounced auto-save commits deduplicated snapshots whenever you save files inside `task/`.
- **Desktop + SSH / Headless Auth**:
  - Supports loopback PKCE OAuth (`127.0.0.1:63342..63362`), manual redirect URL / code paste, and access token import — sharing credentials cleanly with the `@hyperskill-anywhere/cli`.

## Commands

| Command | Description |
|---|---|
| `Hyperskill: Login` | Sign in via browser loopback OAuth, manual URL/code paste, or token import |
| `Hyperskill: Logout` | Clear stored Hyperskill credentials |
| `Hyperskill: Open Project` | Scaffold a Hyperskill project by ID or URL, open its latest active stage, and restore the latest server submission files when signed in |
| `Hyperskill: Open Task Panel` | Open the themed 4-tab Task Panel (Description, Topics, Submissions, History) |
| `Hyperskill: Check Stage` | Run local stage tests (and optionally submit) + populate Problems diagnostics |
| `Hyperskill: Submit Solution` | Check and submit solution directly to Hyperskill |
| `Hyperskill: Next Stage` / `Previous Stage` / `Switch Stage` | Switch stages while preserving learner-created files, with optional conflict prompt (`keep` / `merge` / `replace`) |
| `Hyperskill: Jump to Latest Active Stage` | Switch directly to the latest active (first uncompleted) stage |
| `Hyperskill: Sync with Hyperskill` | Refresh stage descriptions, completion flags, and canonical tests from Hyperskill, with notification actions to jump to the latest active stage or pull the latest submission |
| `Hyperskill: Refresh` | Reload project metadata, stages, history, and submissions |
| `Hyperskill: Load More History Commits` | Load the next cursor page of `storage_v3` commits |
| `Hyperskill: Diff Snapshot File Against Workspace` | Open side-by-side diff for any file in a commit (including deleted files) |
| `Hyperskill: Restore File from Snapshot` | Non-destructively restore a single file from any historical commit |
| `Hyperskill: Restore Full Snapshot from Commit` | Restore an entire commit snapshot (safe merge or exact mode) |
| `Hyperskill: View Submission` | Inspect or diff a past remote submission |
| `Hyperskill: Pull Submission from Server` | Pull a specific or latest remote submission into the workspace after creating a `storage_v3` backup commit in History |

## Settings

| Setting | Default | Description |
|---|---|---|
| `hyperskill.autoSaveSnapshot` | `true` | Auto-commit deduplicated `storage_v3` snapshots on save inside `task/` |
| `hyperskill.autoSubmitOnPass` | `false` | Automatically submit to Hyperskill when local stage checks pass and you are signed in |
| `hyperskill.defaultConflictStrategy` | `"prompt"` | Strategy on forward stage conflict (`"prompt"`, `"keep"`, `"replace"`, `"merge"`) |
| `hyperskill.historyPageSize` | `50` | Commits fetched per page (`10..200`) |

## Build & Package Locally

```bash
# From repository root
npm install
npm run build
npm test

# Package the .vsix
npm run package -w hyperskill-anywhere
```
