#!/usr/bin/env bash
# ==============================================================================
# Hyperskill Anywhere — Android Termux Installer (Neovim / LazyVim + CLI)
# ==============================================================================
# Installs Node.js LTS, Git, @hyperskill-anywhere/cli, optional language
# toolchains (OpenJDK 21, Python, Go, Rust), and optionally generates a
# LazyVim plugin spec at ~/.config/nvim/lua/plugins/hyperskill.lua without
# blindly overwriting existing user configuration.
# ==============================================================================

set -euo pipefail

# Defaults
INSTALL_MODE="npm" # "npm" or "source"
SOURCE_LOCATION=""
CLONE_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/hyperskill-anywhere"
WRITE_LAZYVIM=0
FORCE_LAZYVIM=0
INSTALL_TERMUX_API=0
WITH_JAVA=0
WITH_PYTHON=0
WITH_GO=0
WITH_RUST=0
DRY_RUN=0
ALLOW_NON_TERMUX=0

# Colors (disabled if stdout is not a tty)
if [ -t 1 ]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_GREEN=$'\033[0;32m'
  C_YELLOW=$'\033[0;33m'
  C_RED=$'\033[0;31m'
  C_CYAN=$'\033[0;36m'
else
  C_RESET=""
  C_BOLD=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
  C_CYAN=""
fi

log_info() { printf "%s[INFO]%s %s\n" "$C_CYAN" "$C_RESET" "$*"; }
log_ok()   { printf "%s[OK]%s   %s\n" "$C_GREEN" "$C_RESET" "$*"; }
log_warn() { printf "%s[WARN]%s %s\n" "$C_YELLOW" "$C_RESET" "$*"; }
log_err()  { printf "%s[ERR]%s  %s\n" "$C_RED" "$C_RESET" "$*" >&2; }

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf "%s[DRY-RUN]%s %s\n" "$C_YELLOW" "$C_RESET" "$*"
    return 0
  fi
  "$@"
}

usage() {
  cat <<'EOF'
Hyperskill Anywhere — Android Termux Installer

Usage:
  bash termux-install.sh [OPTIONS]

Options:
  --from-source <path_or_git_url>
      Install @hyperskill-anywhere/cli from a local git checkout or git repo URL
      instead of npm (useful before npm publish or for custom forks).
  --clone-dir <dir>
      Directory to clone into when --from-source is a git URL.
      Default: ~/.local/share/hyperskill-anywhere
  --write-lazyvim
      Write a LazyVim plugin spec to ~/.config/nvim/lua/plugins/hyperskill.lua.
      Refuses to overwrite an existing file unless --force is also passed.
  --force
      When combined with --write-lazyvim, backs up any existing hyperskill.lua
      to a timestamped .bak file before writing the new spec.
  --with-termux-api
      Also install `termux-api` via pkg (still requires the Termux:API Android
      companion app from F-Droid for `termux-open-url` and `termux-wake-lock`).
  --with-java
      Install `openjdk-21` and configure ~/.gradle/gradle.properties for
      Termux Bionic libc (disables Foojay glibc JVM auto-downloads).
  --with-python
      Install `python` via pkg (and print `hs-test-python` setup hint).
  --with-go
      Install `golang` via pkg.
  --with-rust
      Install `rust` via pkg.
  --all-langs
      Enable --with-java, --with-python, --with-go, and --with-rust.
  --dry-run
      Print commands without modifying packages or files.
  --allow-non-termux
      Skip the Termux environment check (for testing/CI).
  -h, --help
      Show this help message and exit.

Examples:
  # Standard install from npm + LazyVim plugin config:
  bash termux-install.sh --write-lazyvim --with-java

  # Install directly from a local checkout on Termux:
  bash scripts/termux-install.sh --from-source . --write-lazyvim --with-java
EOF
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --from-source)
        if [ "$#" -lt 2 ]; then
          log_err "--from-source requires a local path or git URL"
          exit 1
        fi
        INSTALL_MODE="source"
        SOURCE_LOCATION="$2"
        shift 2
        ;;
      --clone-dir)
        if [ "$#" -lt 2 ]; then
          log_err "--clone-dir requires a directory path"
          exit 1
        fi
        CLONE_DIR="$2"
        shift 2
        ;;
      --write-lazyvim)
        WRITE_LAZYVIM=1
        shift
        ;;
      --force)
        FORCE_LAZYVIM=1
        shift
        ;;
      --with-termux-api)
        INSTALL_TERMUX_API=1
        shift
        ;;
      --with-java)
        WITH_JAVA=1
        shift
        ;;
      --with-python)
        WITH_PYTHON=1
        shift
        ;;
      --with-go)
        WITH_GO=1
        shift
        ;;
      --with-rust)
        WITH_RUST=1
        shift
        ;;
      --all-langs)
        WITH_JAVA=1
        WITH_PYTHON=1
        WITH_GO=1
        WITH_RUST=1
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      --allow-non-termux)
        ALLOW_NON_TERMUX=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        log_err "Unknown option: $1"
        usage >&2
        exit 1
        ;;
    esac
  done
}

is_termux_env() {
  if [ -n "${TERMUX_VERSION:-}" ]; then
    return 0
  fi
  if [ -n "${PREFIX:-}" ] && [[ "${PREFIX}" == *"/com.termux/"* ]]; then
    return 0
  fi
  if [ -d "/data/data/com.termux/files/usr" ] && command -v pkg >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

check_environment() {
  log_info "Checking Termux environment..."
  if is_termux_env; then
    log_ok "Android Termux detected (TERMUX_VERSION=${TERMUX_VERSION:-unknown}, PREFIX=${PREFIX:-unknown})"
  elif [ "$ALLOW_NON_TERMUX" -eq 1 ] || [ "$DRY_RUN" -eq 1 ]; then
    log_warn "Not running inside Android Termux (continuing due to --dry-run / --allow-non-termux)"
  else
    log_err "This installer is designed for Android Termux (pkg / /data/data/com.termux not detected)."
    log_err "On Linux/macOS/Windows, install Node.js >= 20 and run: npm install -g @hyperskill-anywhere/cli"
    exit 1
  fi

  if [ "$DRY_RUN" -eq 0 ] && [ "$ALLOW_NON_TERMUX" -eq 0 ] && ! command -v pkg >/dev/null 2>&1; then
    log_err "Termux 'pkg' command not found on PATH."
    exit 1
  fi
}

install_base_packages() {
  log_info "Updating Termux package metadata and installing base packages (nodejs-lts, git)..."
  local pkgs=(nodejs-lts git)

  if [ "$INSTALL_TERMUX_API" -eq 1 ]; then
    pkgs+=(termux-api)
  fi
  if [ "$WITH_JAVA" -eq 1 ]; then
    pkgs+=(openjdk-21)
  fi
  if [ "$WITH_PYTHON" -eq 1 ]; then
    pkgs+=(python)
  fi
  if [ "$WITH_GO" -eq 1 ]; then
    pkgs+=(golang)
  fi
  if [ "$WITH_RUST" -eq 1 ]; then
    pkgs+=(rust)
  fi

  if command -v pkg >/dev/null 2>&1 || [ "$DRY_RUN" -eq 1 ]; then
    run_cmd pkg update -y
    run_cmd pkg install -y "${pkgs[@]}"
    log_ok "Installed Termux packages: ${pkgs[*]}"
  else
    log_warn "Skipping 'pkg install' (pkg unavailable outside Termux)"
  fi

  # Optional Neovim check
  if ! command -v nvim >/dev/null 2>&1; then
    log_warn "Neovim ('nvim') is not installed yet. Install with: pkg install neovim"
  else
    log_ok "Neovim found: $(nvim --version | head -n 1)"
  fi

  # Check termux-open-url / termux-api availability
  if command -v termux-open-url >/dev/null 2>&1; then
    log_ok "termux-open-url is available (one-tap OAuth & topic links enabled)"
  else
    log_warn "termux-open-url not found."
    log_info "For one-tap browser OAuth & topic links inside Neovim:"
    log_info "  1. Install the Termux:API Android app (from F-Droid, matching your Termux build)."
    log_info "  2. Run: pkg install termux-api"
    log_info "  (Note: 'hyperskill login --manual' still works cleanly even without termux-api.)"
  fi
}

configure_termux_gradle_java() {
  if [ "$WITH_JAVA" -ne 1 ]; then
    return 0
  fi

  log_info "Configuring Gradle for Termux OpenJDK 21 (disabling Foojay glibc JVM auto-download)..."
  local gradle_dir="$HOME/.gradle"
  local gradle_props="$gradle_dir/gradle.properties"

  if [ "$DRY_RUN" -eq 1 ]; then
    printf "%s[DRY-RUN]%s Ensure %s sets org.gradle.java.installations.auto-download=false and org.gradle.daemon=false\n" \
      "$C_YELLOW" "$C_RESET" "$gradle_props"
    return 0
  fi

  mkdir -p "$gradle_dir"
  touch "$gradle_props"

  if ! grep -q '^org\.gradle\.java\.installations\.auto-download=' "$gradle_props" 2>/dev/null; then
    {
      echo ""
      echo "# Added by hyperskill-anywhere Termux installer:"
      echo "# Foojay downloads Linux glibc JVMs that cannot execute on Android Bionic libc."
      echo "org.gradle.java.installations.auto-download=false"
    } >> "$gradle_props"
  fi

  if ! grep -q '^org\.gradle\.daemon=' "$gradle_props" 2>/dev/null; then
    echo "org.gradle.daemon=false" >> "$gradle_props"
  fi

  log_ok "Updated $gradle_props for Termux Bionic libc compatibility."
}

RESOLVED_NVIM_PLUGIN_DIR=""

install_cli() {
  if [ "$INSTALL_MODE" = "source" ]; then
    local repo_dir=""
    if [ -d "$SOURCE_LOCATION" ]; then
      repo_dir="$(cd "$SOURCE_LOCATION" && pwd)"
      log_info "Installing @hyperskill-anywhere/cli from local checkout: $repo_dir"
    else
      repo_dir="$CLONE_DIR"
      if [ -d "$repo_dir/.git" ]; then
        log_info "Updating existing checkout at $repo_dir..."
        run_cmd git -C "$repo_dir" pull --ff-only
      else
        log_info "Cloning $SOURCE_LOCATION into $repo_dir..."
        run_cmd mkdir -p "$(dirname "$repo_dir")"
        run_cmd git clone "$SOURCE_LOCATION" "$repo_dir"
      fi
    fi

    RESOLVED_NVIM_PLUGIN_DIR="$repo_dir/packages/nvim"

    log_info "Installing workspace dependencies and building @hyperskill-anywhere/core & cli..."
    run_cmd npm --prefix "$repo_dir" install -w @hyperskill-anywhere/core -w @hyperskill-anywhere/cli
    run_cmd npm --prefix "$repo_dir" run build -w @hyperskill-anywhere/core
    run_cmd npm --prefix "$repo_dir" run build -w @hyperskill-anywhere/cli
    log_info "Linking 'hyperskill' / 'hs' CLI globally..."
    run_cmd npm --prefix "$repo_dir" link -w @hyperskill-anywhere/cli
    log_ok "Installed @hyperskill-anywhere/cli from source."
  else
    log_info "Installing @hyperskill-anywhere/cli globally from npm..."
    if ! run_cmd npm install -g @hyperskill-anywhere/cli; then
      log_err "npm install -g @hyperskill-anywhere/cli failed."
      log_info "If installing from a git checkout or unreleased branch, re-run with:"
      log_info "  bash termux-install.sh --from-source <local_path_or_git_url>"
      exit 1
    fi
    log_ok "Installed @hyperskill-anywhere/cli from npm."

    # Check if we are running from inside a local hyperskill-anywhere repo checkout
    local script_dir
    script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [ -f "$script_dir/../packages/nvim/lua/hyperskill/init.lua" ]; then
      RESOLVED_NVIM_PLUGIN_DIR="$(cd "$script_dir/../packages/nvim" && pwd)"
    fi
  fi
}

write_lazyvim_config() {
  if [ "$WRITE_LAZYVIM" -ne 1 ]; then
    return 0
  fi

  local nvim_plugins_dir="${XDG_CONFIG_HOME:-$HOME/.config}/nvim/lua/plugins"
  local target_file="$nvim_plugins_dir/hyperskill.lua"

  if [ -e "$target_file" ] && [ "$FORCE_LAZYVIM" -ne 1 ]; then
    log_warn "LazyVim plugin config already exists at: $target_file"
    log_warn "Refusing to overwrite your existing Neovim config!"
    log_info "Review the file manually, or re-run with --write-lazyvim --force (creates a .bak backup)."
    return 0
  fi

  if [ -e "$target_file" ] && [ "$FORCE_LAZYVIM" -eq 1 ]; then
    local backup_file="${target_file}.bak.$(date +%Y%m%d_%H%M%S)"
    log_info "Backing up existing config to $backup_file"
    run_cmd cp "$target_file" "$backup_file"
  fi

  local plugin_source_line
  local plugin_init_block=""
  if [ -n "$RESOLVED_NVIM_PLUGIN_DIR" ]; then
    plugin_source_line="    dir = \"${RESOLVED_NVIM_PLUGIN_DIR}\","
  else
    plugin_source_line="    \"Chouwzi/hyperskill-anywhere\","
    plugin_init_block=$(cat <<'INITEOF'
    init = function(plugin)
      if plugin and plugin.dir then
        local subdir = plugin.dir .. "/packages/nvim"
        if vim.fn.isdirectory(subdir) == 1 then
          vim.opt.rtp:append(subdir)
        end
      end
    end,
INITEOF
)
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    printf "%s[DRY-RUN]%s Would write LazyVim plugin spec to %s\n" "$C_YELLOW" "$C_RESET" "$target_file"
    return 0
  fi

  mkdir -p "$nvim_plugins_dir"
  cat > "$target_file" <<EOF
-- Generated by hyperskill-anywhere Termux installer.
-- LazyVim plugin spec for hyperskill.nvim (Snacks.picker, which-key v3, lualine).
return {
  {
${plugin_source_line}
    name = "hyperskill.nvim",
    cmd = { "Hyperskill" },
${plugin_init_block}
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
        desc_layout = "vsplit",
        width = 0.85,
        height = 0.85,
      },
      keymaps = true,
      termux = {
        auto_detect = true,
        open_cmd = "termux-open-url",
        prefer_manual_login = true,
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
      table.insert(opts.sections.lualine_x, 1, {
        function()
          local ok, ui = pcall(require, "hyperskill.ui")
          return ok and ui.format_lualine(ui._state) or ""
        end,
        cond = function()
          local ui = package.loaded["hyperskill.ui"]
          return ui ~= nil and ui._state ~= nil and ui._state.in_project == true
        end,
      })
    end,
  },
}
EOF

  log_ok "Wrote LazyVim plugin spec to: $target_file"
}

verify_installation() {
  log_info "Verifying installation with 'hyperskill doctor'..."
  if [ "$DRY_RUN" -eq 1 ]; then
    printf "%s[DRY-RUN]%s hyperskill doctor\n" "$C_YELLOW" "$C_RESET"
    return 0
  fi

  if command -v hyperskill >/dev/null 2>&1; then
    hyperskill doctor || log_warn "'hyperskill doctor' reported warnings (see output above)."
  elif command -v hs >/dev/null 2>&1; then
    hs doctor || log_warn "'hs doctor' reported warnings (see output above)."
  else
    log_warn "Neither 'hyperskill' nor 'hs' was found on PATH."
    log_info "Check npm's global bin directory with: npm prefix -g"
  fi
}

print_language_and_next_steps() {
  cat <<'EOF'

================================================================================
 Language Toolchain Notes for Android Termux
================================================================================

1. Java / Kotlin (Gradle projects):
   - Install Termux's native JDK:
       pkg install openjdk-21
   - WHY Foojay Gradle toolchain auto-download is disabled on Termux:
     Hyperskill's standard settings.gradle injects the Foojay toolchain plugin,
     which downloads standard Linux glibc JVMs. Android Termux uses Bionic libc,
     so glibc JVM binaries cannot execute under Termux. Hyperskill Anywhere
     automatically passes `-Porg.gradle.java.installations.auto-download=false`
     and `--no-daemon --console=plain` on Termux so Gradle uses your native
     Termux `openjdk-21` ($JAVA_HOME) reliably without OOM daemon kills.

2. Python:
   - Install Python:
       pkg install python
   - For Hyperskill Python projects using hs-test-python:
       pip install https://github.com/hyperskill/hs-test-python/archive/release.tar.gz

3. Go:
   - Install Go:
       pkg install golang

4. Rust:
   - Install Rust & Cargo:
       pkg install rust

================================================================================
 Next Steps
================================================================================

1. Authenticate (manual flow survives Android suspending Termux in background):
     hyperskill login --manual
   (Or inside Neovim: press <leader>hl or run :Hyperskill login)

2. Open a Hyperskill project:
     hyperskill open <project-id>
   (Or inside Neovim: press <leader>ho or run :Hyperskill open)

3. In Neovim / LazyVim:
     :checkhealth hyperskill
     <leader>hd  Task description     <leader>hc  Check & test stage
     <leader>hn  Next stage           <leader>hp  Previous stage
     <leader>hh  Paginated History, Union Diff & Restore

EOF
}

main() {
  parse_args "$@"
  check_environment
  install_base_packages
  configure_termux_gradle_java
  install_cli
  write_lazyvim_config
  verify_installation
  print_language_and_next_steps
}

main "$@"
