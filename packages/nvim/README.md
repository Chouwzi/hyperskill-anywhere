# `hyperskill.nvim`

First-class **Neovim / LazyVim / Android Termux** client for **Hyperskill Anywhere**.

Solve JetBrains Academy (Hyperskill) projects straight from Neovim with zero IntelliJ IDEA overhead while keeping 100% bidirectional on-disk compatibility (`course-info.yaml`, YAML v5, and `.idea/frameworkLessonHistory/storage_v3`).

## Why `hyperskill.nvim`?

- **Non-blocking async architecture**: Powered by Neovim 0.10+ `vim.system` calling the `@hyperskill-anywhere/cli` (`hyperskill --json`) engine.
- **LazyVim v14+ native**: Auto-detects **Snacks.picker**, **Telescope**, **fzf-lua**, or native `vim.ui.select`; registers `which-key` v3 `{ "<leader>h", group = "hyperskill" }` and a cached zero-blocking `lualine.nvim` component.
- **Fixes 3 IntelliJ Hyperskill plugin bugs**:
  1. **Lossless Stage Switching**: Never silently wipes learner-created files.
  2. **Full Multi-File Union History Diff & Restore**: Displays every `[DELETED]`, `[ADDED]`, `[MODIFIED]`, and `[UNCHANGED]` file, opens side-by-side `vimdiff` even for deleted files, and restores a single file (`r`) or full snapshot (`R`) with automatic `:checktime` buffer reloading.
  3. **Unbounded Paginated History**: Browse hundreds of `storage_v3` commits using `"Load more commits..."` (`nextCursor`) with no 20-commit cap.
- **Compilation Error Quickfix Integration**: Failed checks parse Java, Kotlin, Rust, Go, Python, JS/TS, and C/C++ compiler diagnostics directly into Neovim's quickfix list.
- **Android Termux First-Class**: Auto-detects Termux, provides resilient 2-step `--manual` browser OAuth (`termux-open-url` + `vim.ui.input` so Android killing background processes never breaks login), and auto-adapts split widths to floats on narrow tablet screens.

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
      { "<leader>hg", "<cmd>Hyperskill stages<cr>", desc = "Hyperskill: Stages picker" },
      { "<leader>hh", "<cmd>Hyperskill history<cr>", desc = "Hyperskill: History / Diff / Restore" },
      { "<leader>hS", "<cmd>Hyperskill submissions<cr>", desc = "Hyperskill: Past submissions" },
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

> A full ready-to-import LazyVim spec is also bundled directly at `packages/nvim/lazy.lua`.

---

## Keymaps & Commands

| Keymap | Command | Action |
|---|---|---|
| `<leader>hd` | `:Hyperskill desc` | Open Markdown stage description (`gx` opens topic links, `]s`/`[s` switches stage) |
| `<leader>hc` | `:Hyperskill check` | Run local tests, submit result, show output panel & populate quickfix on compile errors |
| `<leader>hs` | `:Hyperskill submit` | Submit solution directly to Hyperskill |
| `<leader>hn` | `:Hyperskill next` | Switch to next stage (lossless propagation + `:checktime`) |
| `<leader>hp` | `:Hyperskill prev` | Switch to previous stage (lossless restore + `:checktime`) |
| `<leader>hg` | `:Hyperskill stages` | Interactive stages picker (`[✓]` / `[✗]` / `[ ]`) |
| `<leader>hh` | `:Hyperskill history` | Paginated `storage_v3` history -> Union Diff -> side-by-side `vimdiff` & restore |
| `<leader>hS` | `:Hyperskill submissions` | Browse & inspect past Hyperskill submissions |
| `<leader>ho` | `:Hyperskill open` | Open/scaffold a Hyperskill project (interactive wizard or `:Hyperskill open 125`) |
| `<leader>hl` | `:Hyperskill login` | Authenticate (auto-offers Termux-safe 2-step manual browser OAuth on Android) |
| `<leader>hi` | `:Hyperskill status` | Show current project, stage, tracked files & storage HEAD |
| — | `:Hyperskill sync` | Sync project metadata/stages from Hyperskill |
| — | `:Hyperskill doctor` / `:checkhealth hyperskill` | Verify Neovim, CLI, Node.js, Termux tools, toolchains & auth |

### History Union Diff & Restore Controls (`<leader>hh`)

1. Pick any commit from the paginated history browser (select `Load more commits...` to page further back).
2. The **Snapshot Union Diff** panel shows every file across disk and snapshot (`[DELETED]`, `[ADDED]`, `[MODIFIED]`, `[UNCHANGED]`).
3. Inside the diff panel:
   - `<CR>` or `d` — Open a side-by-side `vimdiff` tab (even for deleted files!)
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
