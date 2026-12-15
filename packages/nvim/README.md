# `hyperskill.nvim`

Neovim / LazyVim plugin for **Hyperskill Anywhere** (desktop and Android Termux).

Work on JetBrains Academy (Hyperskill) projects from Neovim while keeping on-disk compatibility with IntelliJ IDEA (`course-info.yaml`, YAML v5, and `.idea/frameworkLessonHistory/storage_v3`).

## Features

- **Async CLI execution**: Uses Neovim 0.10+ `vim.system` to invoke `@hyperskill-anywhere/cli` (`hyperskill --json`) without blocking the editor.
- **LazyVim v14+ integration**: Auto-detects **Snacks.picker**, **Telescope**, **fzf-lua**, or built-in `vim.ui.select`; registers `which-key` v3 `{ "<leader>h", group = "hyperskill" }` and an async-cached `lualine.nvim` component.
- **Fixes for 3 IntelliJ Hyperskill plugin bugs**:
  1. **Preserves Learner Files on Stage Switch**: Keeps learner-created files instead of filtering them out during stage transitions.
  2. **Union History Diff & Restore**: Lists `[DELETED]`, `[ADDED]`, `[MODIFIED]`, and `[UNCHANGED]` files across disk and snapshot, opens side-by-side `vimdiff` for deleted files, and restores a single file (`r`) or whole snapshot (`R`) with `:checktime` buffer reloading.
  3. **Paginated History**: Traverse `storage_v3` commits beyond IntelliJ's 20-commit limit using `"Load more commits..."` (`nextCursor`).
- **Compilation Error Quickfix Integration**: Failed checks parse Java, Kotlin, Rust, Go, Python, JS/TS, and C/C++ compiler diagnostics directly into Neovim's quickfix list.
- **Server Submission & Latest Stage Sync**: `open` lands on the latest active stage and restores your latest Hyperskill server submission files; `:Hyperskill pull-submission` (`<leader>hP`) and `:Hyperskill latest` (`<leader>hL`) let you pull remote submissions (with automatic `storage_v3` backups) or jump straight to the latest active stage.
- **Android Termux Support**: Detects Termux, supports 2-step `--manual` browser OAuth (`termux-open-url` + `vim.ui.input` with PKCE state persisted on disk so background suspension does not abort login), and switches splits to floating windows on narrow screens.

---

## Requirements

- **Neovim >= 0.10.0**
- **`@hyperskill-anywhere/cli`** (`hyperskill` or `hs` on `PATH`, Node.js >= 20)
- Optional: `snacks.nvim` / `telescope.nvim` / `fzf-lua`, `which-key.nvim` v3, `lualine.nvim`
- Optional on Android Termux: `termux-api` (`pkg install termux-api`) + Termux:API Android app for `termux-open-url`

---

## Installation (LazyVim / `lazy.nvim`)

### Option A: Automated Android Termux Setup

Run the bundled Termux installer script from the repository root:

```bash
bash scripts/termux-install.sh --write-lazyvim
```

### Option B: Manual LazyVim Plugin File (`~/.config/nvim/lua/plugins/hyperskill.lua`)

Install directly from GitHub (`Chouwzi/hyperskill-anywhere`) or point `dir` at a local clone (`~/hyperskill-anywhere/packages/nvim`):

```lua
return {
  {
    "Chouwzi/hyperskill-anywhere",
    -- Or for a local checkout: dir = vim.fn.expand("~/hyperskill-anywhere/packages/nvim"),
    name = "hyperskill.nvim",
    cmd = { "Hyperskill" },
    init = function(plugin)
      if plugin and plugin.dir then
        local subdir = plugin.dir .. "/packages/nvim"
        if vim.fn.isdirectory(subdir) == 1 then
          vim.opt.rtp:append(subdir)
        end
      end
    end,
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
    opts = {
      cli = "hyperskill",
      ui = {
        border = "rounded",
        desc_layout = "vsplit", -- "vsplit" | "float"
        width = 0.85,
        height = 0.85,
      },
      keymaps = true,
      termux = {
        auto_detect = true,
        open_cmd = "termux-open-url",
      },
      auto_reload_buffers = true,
    },
  },
  {
    "folke/which-key.nvim",
    optional = true,
    opts = {
      spec = {
        { "<leader>h", group = "hyperskill" },
      },
    },
  },
  {
    "nvim-lualine/lualine.nvim",
    optional = true,
    opts = function(_, opts)
      opts.sections = opts.sections or {}
      opts.sections.lualine_x = opts.sections.lualine_x or {}
      table.insert(opts.sections.lualine_x, 1, require("hyperskill.ui").lualine())
    end,
  },
}
```

> A LazyVim plugin spec is included at `packages/nvim/lazy.lua`.

---

## Keymaps & Commands

| Keymap | Command | Action |
|---|---|---|
| `<leader>hd` | `:Hyperskill desc` | Open Markdown stage description (`gx` opens topic links, `]s`/`[s` switches stage) |
| `<leader>hc` | `:Hyperskill check` | Run local tests, show output panel & populate quickfix on compile errors (pass `--submit` to submit) |
| `<leader>hs` | `:Hyperskill submit` | Submit solution directly to Hyperskill |
| `<leader>hn` | `:Hyperskill next` | Switch to next stage (preserves learner files + `:checktime`) |
| `<leader>hp` | `:Hyperskill prev` | Switch to previous stage (preserves learner files + `:checktime`) |
| `<leader>hL` | `:Hyperskill latest` / `:Hyperskill switch latest` | Jump directly to the latest active stage (reloads buffers & description) |
| `<leader>hg` | `:Hyperskill stages` | Interactive stages picker (`[✓]` / `[✗]` / `[ ]`) |
| `<leader>hh` | `:Hyperskill history` | Paginated `storage_v3` history -> Union Diff -> side-by-side `vimdiff` & restore |
| `<leader>hS` | `:Hyperskill submissions` | Browse & inspect past Hyperskill submissions (press `p` in viewer to pull/apply) |
| `<leader>hP` | `:Hyperskill pull-submission` / `:Hyperskill pull` | Pull latest (or specific) remote submission to workspace with `storage_v3` backup |
| `<leader>ho` | `:Hyperskill open` | Open/scaffold a project on its latest active stage & load server submissions (`--no-submissions` to skip) |
| `<leader>hl` | `:Hyperskill login` | Authenticate (auto-offers Termux-safe 2-step manual browser OAuth on Android) |
| `<leader>hi` | `:Hyperskill status` | Show current project, stage, latest active stage, tracked files & storage HEAD |
| — | `:Hyperskill sync [--pull-submissions] [--latest]` | Sync project metadata/stages, optionally jumping to latest stage and pulling remote submission |
| — | `:Hyperskill doctor` / `:checkhealth hyperskill` | Verify Neovim, CLI, Node.js, Termux tools, toolchains & auth |

### History Union Diff & Restore Controls (`<leader>hh`)

1. Pick any commit from the paginated history browser (select `Load more commits...` to page further back).
2. The **Snapshot Union Diff** panel shows every file across disk and snapshot (`[DELETED]`, `[ADDED]`, `[MODIFIED]`, `[UNCHANGED]`).
3. Inside the diff panel:
   - `<CR>` or `d` — Open a side-by-side `vimdiff` tab (including deleted files)
   - `u` — View unified diff inline
   - `r` — Restore the file under cursor (creates an undoable restore commit + reloads buffers)
   - `R` — Restore the **entire snapshot** (with confirmation + reloads buffers)
   - `p` — Open file picker over commit entries
   - `q` — Close panel

---

## Android Termux Tips

1. **Reliable Login**: When running inside Termux, `:Hyperskill login` defaults to recommending **Manual Browser OAuth**. It opens the Hyperskill authorize URL with `termux-open-url`; after approving in Chrome, copy the `http://127.0.0.1:63342/api/hyperskill/oauth?code=...` address bar URL and paste it into Neovim's prompt. Even if Android suspends Termux while Chrome is open, your PKCE verifier is preserved on disk.
2. **Java / Gradle on Termux**: Install `pkg install openjdk-21`. Standard Gradle Foojay toolchains try to download Linux glibc JVMs that cannot execute under Android's Bionic libc — the CLI and `scripts/termux-install.sh` automatically configure Gradle to use Termux's native `openjdk-21` instead.
3. **Tablet Ergonomics**: When `vim.o.columns < 75` (portrait phone or split-screen tablet), vertical splits automatically switch to centered floating windows.

---

## Running the Headless Test Suite

```bash
nvim --headless -u NONE -l packages/nvim/tests/run_tests.lua
```
