# Hyperskill Anywhere for VS Code

Lightweight, full-featured **Hyperskill Academy (JetBrains Academy)** integration for Visual Studio Code — **100% bidirectionally compatible** with IntelliJ IDEA's YAML v5 course format and `.idea/frameworkLessonHistory/storage_v3` snapshot engine.

## Features

- **Zero-Bloat Bundle**: Compiled with `esbuild` into a single lightweight `dist/extension.js` (no heavy `node_modules` shipped inside the `.vsix`).
- **Fixes 3 IntelliJ HyperskillAcademy (`2026.23`) Bugs**:
  1. **Lossless Stage Switching**: Never silently deletes learner-created files (`withoutDeletedTemplateFiles` removed); self-heals `learner_created: true` in `task-info.yaml` and commits a verified pre-switch snapshot before writing.
  2. **Full Multi-File Union History Diff & One-Click Restore**: Expanding any commit in **History (Fixed Union Diff)** runs `(disk ∪ snapshot)` showing every `DELETED`, `MODIFIED`, `ADDED`, and `UNCHANGED` file. Clicking any file — even a `DELETED` file missing from disk — opens VS Code's native side-by-side Diff Editor via `hyperskill-snapshot://`, with one-click **Restore File** and **Restore Snapshot**.
  3. **Unbounded Paginated History**: Browse hundreds of `storage_v3` commits with `"Load more commits..."` cursor pagination instead of IntelliJ's 20-commit DFS cutoff.
- **Rich Activity Bar Views**:
  - **Stages**: All project stages with pass/fail/active status icons and safe stage switching.
  - **History (Fixed Union Diff)**: Paginated `storage_v3` DAG explorer, diff viewer, and atomic restore actions.
  - **Submissions**: Browse and diff remote Hyperskill submissions against your current workspace.
- **Themed Task Panel Webview**:
  - **Description** (strict-CSP sanitized `task.html` styled with VS Code theme tokens + last check feedback), **Topics**, **Submissions**, and **History** tabs, plus **Check**, **Submit**, **Prev**, **Next**, and **Sync** buttons.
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
| `Hyperskill: Open Project` | Scaffold a Hyperskill project by ID or URL and open it in VS Code |
| `Hyperskill: Open Task Panel` | Open the themed 4-tab Task Panel (Description, Topics, Submissions, History) |
| `Hyperskill: Check Stage` | Run local stage tests (and optionally submit) + populate Problems diagnostics |
| `Hyperskill: Submit Solution` | Check and submit solution directly to Hyperskill |
| `Hyperskill: Next Stage` / `Previous Stage` / `Switch Stage` | Losslessly switch stages with optional conflict prompt (`keep` / `merge` / `replace`) |
| `Hyperskill: Sync with Hyperskill` | Refresh stage descriptions, completion flags, and canonical tests from Hyperskill |
| `Hyperskill: Refresh` | Reload project metadata, stages, history, and submissions |
| `Hyperskill: Load More History Commits` | Load the next cursor page of `storage_v3` commits |
| `Hyperskill: Diff Snapshot File Against Workspace` | Open side-by-side diff for any file in a commit (including deleted files) |
| `Hyperskill: Restore File from Snapshot` | Non-destructively restore a single file from any historical commit |
| `Hyperskill: Restore Full Snapshot from Commit` | Restore an entire commit snapshot (safe merge or exact mode) |
| `Hyperskill: View Submission` | Inspect or diff a past remote submission |

## Settings

| Setting | Default | Description |
|---|---|---|
| `hyperskill.autoSaveSnapshot` | `true` | Auto-commit deduplicated `storage_v3` snapshots on save inside `task/` |
| `hyperskill.autoSubmitOnPass` | `true` | Submit local stage checks to Hyperskill automatically when signed in |
| `hyperskill.defaultConflictStrategy` | `"prompt"` | Strategy on forward stage conflict (`"prompt"`, `"keep"`, `"replace"`, `"merge"`) |
| `hyperskill.historyPageSize` | `50` | Commits fetched per page (`10..200`) |

## Build & Package Locally

```bash
# From repository root
npm install
npm run build
npm test

# Package a lean .vsix
npm run package -w hyperskill-anywhere
```
