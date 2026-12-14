local cli = require("hyperskill.cli")
local config = require("hyperskill.config")
local pickers = require("hyperskill.pickers")

local M = {}

local function format_tool_status(name, entry)
  if type(entry) == "table" then
    local available = entry.available
    if available == nil then
      available = entry.installed or entry.found or (entry.version ~= nil and entry.version ~= "")
    end
    local version = entry.version or entry.path or ""
    return available == true, version ~= "" and (name .. " (" .. tostring(version) .. ")") or name
  elseif type(entry) == "string" then
    return entry ~= "", name .. " (" .. entry .. ")"
  elseif type(entry) == "boolean" then
    return entry, name
  end
  return false, name
end

function M.check()
  local health = vim.health
  health.start("hyperskill.nvim")

  -- 1. Neovim version check
  if vim.fn.has("nvim-0.10") == 1 then
    local v = vim.version()
    health.ok(string.format("Neovim %d.%d.%d (>= 0.10 required)", v.major, v.minor, v.patch))
  else
    health.error("Neovim >= 0.10 is required for vim.system and vim.ui.open")
  end

  -- 2. Picker backend detection
  local backend = pickers.detect_backend()
  health.info("Picker backend: " .. backend)

  -- 3. Termux environment check
  local is_termux = config.is_termux()
  if is_termux then
    local open_cmd = (config.get().termux or {}).open_cmd or "termux-open-url"
    if vim.fn.executable(open_cmd) == 1 then
      health.ok("Android Termux detected; browser opener `" .. open_cmd .. "` is available")
    else
      health.warn(
        "Android Termux detected, but `" .. open_cmd .. "` is not on PATH",
        {
          "Install termux-api (`pkg install termux-api`) and the Termux:API Android companion app to open browser OAuth links directly.",
          "Manual URL copy/paste login (`:Hyperskill login --manual`) still works without termux-api.",
        }
      )
    end
  else
    health.info("Environment: Desktop / Standard POSIX or Windows (Termux not detected)")
  end

  -- 4. CLI availability
  local cmd_prefix, resolve_err = cli.resolve_cli()
  if not cmd_prefix then
    health.error(resolve_err or "Hyperskill CLI not found", {
      "Install globally: `npm install -g @hyperskill-anywhere/cli`",
      "Or configure `require('hyperskill').setup({ cli = '/path/to/hyperskill' })`",
    })
    return
  end
  health.ok("Hyperskill CLI found: " .. table.concat(cmd_prefix, " "))

  -- 5. Run `hyperskill doctor --json`
  local err, data = cli.run_sync({ "doctor" }, { timeout_ms = 15000 })
  if err then
    health.error("`hyperskill doctor --json` failed: " .. (err.message or err.code or "unknown error"))
    return
  end

  data = data or {}

  -- Node.js version
  if data.node then
    local node_str = type(data.node) == "table" and (data.node.version or vim.inspect(data.node)) or tostring(data.node)
    local major = tonumber(node_str:match("v?(%d+)"))
    if major and major >= 20 then
      health.ok("Node.js: " .. node_str)
    elseif major then
      health.warn("Node.js " .. node_str .. " detected (Node >= 20 is recommended)")
    else
      health.info("Node.js: " .. node_str)
    end
  end

  if data.platform then
    health.info("Platform: " .. tostring(data.platform) .. (data.isTermux and " (Termux)" or ""))
  end

  -- Auth status (supports flat `{ authenticated, userId, fullname }` from CLI doctor AND nested `auth.user`)
  if type(data.auth) == "table" then
    if data.auth.authenticated then
      local user = type(data.auth.user) == "table" and data.auth.user or {}
      local label = data.auth.fullname
        or data.auth.username
        or user.fullname
        or user.username
        or (data.auth.userId ~= nil and ("user #" .. tostring(data.auth.userId)))
        or (user.id ~= nil and ("user #" .. tostring(user.id)))
        or "authenticated"
      health.ok("Hyperskill auth: signed in as " .. tostring(label))
    else
      health.warn("Hyperskill auth: not signed in", { "Run `:Hyperskill login` to authenticate." })
    end
  elseif data.auth == true then
    health.ok("Hyperskill auth: authenticated")
  elseif data.auth == false then
    health.warn("Hyperskill auth: not signed in", { "Run `:Hyperskill login` to authenticate." })
  end

  -- Project status
  local project_root = cli.find_project_root()
  if type(data.project) == "table" and (data.project.found or data.project.projectDir or data.project.title) then
    local title = data.project.title or data.project.projectTitle or project_root or "detected"
    health.ok("Current Hyperskill project: " .. tostring(title))
  elseif project_root then
    health.ok("Current Hyperskill project root: " .. project_root)
  else
    health.info("Not currently inside a Hyperskill project directory (run `:Hyperskill open <id>` to start one)")
  end

  -- Language toolchains
  if type(data.tools) == "table" then
    local names = vim.tbl_keys(data.tools)
    table.sort(names)
    for _, name in ipairs(names) do
      local available, label = format_tool_status(name, data.tools[name])
      if available then
        health.ok("Toolchain: " .. label)
      else
        health.info("Toolchain not installed: " .. label)
      end
    end
  end
end

return M
