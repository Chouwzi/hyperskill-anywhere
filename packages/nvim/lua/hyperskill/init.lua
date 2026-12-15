local actions = require("hyperskill.actions")
local cli = require("hyperskill.cli")
local config = require("hyperskill.config")
local pickers = require("hyperskill.pickers")
local ui = require("hyperskill.ui")

local M = {
  config = config,
  cli = cli,
  ui = ui,
  pickers = pickers,
  actions = actions,
}

M._did_setup = false

M.SUBCOMMANDS = {
  "login",
  "logout",
  "whoami",
  "open",
  "status",
  "desc",
  "stages",
  "switch",
  "next",
  "prev",
  "latest",
  "check",
  "submit",
  "submissions",
  "pull-submission",
  "pull",
  "history",
  "diff",
  "restore",
  "sync",
  "doctor",
}

M.SUBCOMMAND_FLAGS = {
  login = { "--manual", "--code", "--token" },
  open = { "--dir", "--stage", "--no-submissions" },
  desc = { "--stage", "--raw-html", "--float", "--vsplit" },
  switch = { "--strategy" },
  next = { "--strategy" },
  prev = { "--strategy" },
  latest = { "--strategy" },
  check = { "--submit", "--no-submit" },
  submissions = { "--limit" },
  ["pull-submission"] = { "--stage", "--solved-only" },
  pull = { "--stage", "--solved-only" },
  history = { "--limit", "--cursor", "--stage", "--search" },
  diff = { "--file" },
  restore = { "--file", "--all", "--force" },
  sync = { "--pull-submissions", "--latest" },
}

local DEFAULT_KEYMAPS = {
  { key = "d", action = "desc", desc = "Hyperskill: Task description" },
  { key = "c", action = "check", desc = "Hyperskill: Check stage" },
  { key = "s", action = "submit", desc = "Hyperskill: Submit solution" },
  { key = "n", action = "next", desc = "Hyperskill: Next stage" },
  { key = "p", action = "prev", desc = "Hyperskill: Previous stage" },
  { key = "L", action = "latest", desc = "Hyperskill: Jump to latest active stage" },
  { key = "g", action = "stages", desc = "Hyperskill: Stages picker" },
  { key = "h", action = "history", desc = "Hyperskill: History / Diff / Restore" },
  { key = "S", action = "submissions", desc = "Hyperskill: Past submissions" },
  { key = "P", action = "pull_submission", desc = "Hyperskill: Pull latest submission" },
  { key = "o", action = "open", desc = "Hyperskill: Open project" },
  { key = "l", action = "login", desc = "Hyperskill: Login" },
  { key = "i", action = "status", desc = "Hyperskill: Project status" },
}

---Register default `<leader>h*` keymaps and optional `which-key` v3 group.
function M.setup_keymaps()
  local cfg = config.get()
  if cfg.keymaps == false then
    return
  end

  local prefix = cfg.keymap_prefix or "<leader>h"
  local overrides = type(cfg.keymaps) == "table" and cfg.keymaps or {}

  for _, item in ipairs(DEFAULT_KEYMAPS) do
    local override = overrides[item.action]
    if override ~= false then
      local lhs = type(override) == "string" and override or (prefix .. item.key)
      vim.keymap.set("n", lhs, function()
        actions[item.action]()
      end, { silent = true, desc = item.desc })
    end
  end

  -- Register which-key v3 group cleanly if which-key is already available.
  local ok_wk, wk = pcall(require, "which-key")
  if ok_wk and type(wk.add) == "function" then
    pcall(wk.add, {
      { prefix, group = "hyperskill" },
    })
  end
end

---Set up autocmds to refresh the lualine cache when inside a Hyperskill project.
local function setup_autocmds()
  local group = vim.api.nvim_create_augroup("HyperskillAnywhere", { clear = true })
  vim.api.nvim_create_autocmd({ "BufEnter", "DirChanged" }, {
    group = group,
    callback = function(ev)
      -- Never clobber cached project status when entering floating/scratch/picker panels.
      if ev.event == "BufEnter" and vim.bo[ev.buf].buftype ~= "" then
        return
      end
      if cli.find_project_root() then
        ui.refresh_status_cache()
      else
        ui.clear_status_cache()
      end
    end,
  })
end

---Configure `hyperskill.nvim`.
---@param opts? table
---@return table
function M.setup(opts)
  local cfg = config.setup(opts)
  ui.setup_highlights()
  M.setup_keymaps()
  setup_autocmds()
  M._did_setup = true

  -- Prime lualine cache asynchronously if already inside a project.
  vim.schedule(function()
    if cli.find_project_root() then
      ui.refresh_status_cache()
    end
  end)

  return cfg
end

-- ============================================================================
-- Command Parser & Dispatcher for `:Hyperskill <subcommand> [args...]`
-- ============================================================================

local VALUE_FLAGS = {
  ["--code"] = "code",
  ["--token"] = "token",
  ["--dir"] = "dir",
  ["--stage"] = "stage",
  ["--strategy"] = "strategy",
  ["--limit"] = "limit",
  ["--cursor"] = "cursor",
  ["--search"] = "search",
  ["--cwd"] = "cwd",
}

local BOOL_FLAGS = {
  ["--manual"] = "manual",
  ["--raw-html"] = "raw_html",
  ["--submit"] = "submit",
  ["--no-submit"] = "no_submit",
  ["--no-submissions"] = "no_submissions",
  ["--solved-only"] = "solved_only",
  ["--pull-submissions"] = "pull_submissions",
  ["--latest"] = "latest",
  ["--all"] = "all",
  ["--force"] = "force",
}

---Parse subcommand CLI-style args into `{ positional, opts }`.
---@param args string[]
---@return { positional: string[], opts: table }
function M.parse_args(args)
  local positional = {}
  local opts = {}
  local i = 1
  while i <= #args do
    local tok = args[i]
    if tok == "--file" then
      local val = args[i + 1]
      if val then
        opts.file = val
        opts.files = opts.files or {}
        table.insert(opts.files, val)
        i = i + 2
      else
        i = i + 1
      end
    elseif tok == "--float" then
      opts.layout = "float"
      i = i + 1
    elseif tok == "--vsplit" then
      opts.layout = "vsplit"
      i = i + 1
    elseif VALUE_FLAGS[tok] then
      local key = VALUE_FLAGS[tok]
      local val = args[i + 1]
      if val then
        if key == "limit" or key == "stage" then
          opts[key] = tonumber(val) or val
        else
          opts[key] = val
        end
        i = i + 2
      else
        i = i + 1
      end
    elseif BOOL_FLAGS[tok] then
      opts[BOOL_FLAGS[tok]] = true
      i = i + 1
    else
      table.insert(positional, tok)
      i = i + 1
    end
  end
  return { positional = positional, opts = opts }
end

---Dispatch `:Hyperskill <subcommand> [args...]`.
---@param fargs string[]
function M.dispatch(fargs)
  if not M._did_setup then
    M.setup()
  end

  if not fargs or #fargs == 0 then
    actions.status()
    return
  end

  local sub = tostring(fargs[1]):lower()
  local rest = {}
  for idx = 2, #fargs do
    table.insert(rest, fargs[idx])
  end
  local parsed = M.parse_args(rest)
  local pos = parsed.positional
  local opts = parsed.opts

  if sub == "login" then
    actions.login(opts)
  elseif sub == "logout" then
    actions.logout()
  elseif sub == "whoami" then
    actions.whoami()
  elseif sub == "open" then
    actions.open(pos[1], opts)
  elseif sub == "status" then
    actions.status(opts)
  elseif sub == "desc" then
    actions.desc(opts)
  elseif sub == "stages" then
    actions.stages(opts)
  elseif sub == "switch" then
    if pos[1] then
      local raw = tostring(pos[1])
      local target = raw:lower() == "latest" and "latest" or (tonumber(raw) or raw)
      actions.switch(target, opts)
    else
      actions.stages(opts)
    end
  elseif sub == "next" then
    actions.next(opts)
  elseif sub == "prev" then
    actions.prev(opts)
  elseif sub == "latest" then
    actions.latest(opts)
  elseif sub == "check" then
    actions.check(opts)
  elseif sub == "submit" then
    actions.submit(opts)
  elseif sub == "submissions" then
    actions.submissions(opts)
  elseif sub == "pull-submission" or sub == "pull" then
    if pos[1] then
      opts.submission_id = tonumber(pos[1]) or pos[1]
    end
    actions.pull_submission(opts)
  elseif sub == "history" then
    actions.history(opts)
  elseif sub == "diff" then
    actions.diff(pos[1], opts)
  elseif sub == "restore" then
    actions.restore(pos[1], opts)
  elseif sub == "sync" then
    actions.sync(opts)
  elseif sub == "doctor" then
    actions.doctor()
  else
    cli.notify(
      "Unknown Hyperskill subcommand '" .. sub .. "'. Valid: " .. table.concat(M.SUBCOMMANDS, ", "),
      vim.log.levels.ERROR
    )
  end
end

---Tab-completion handler for `:Hyperskill`.
---@param arg_lead string
---@param cmd_line string
---@return string[]
function M.complete(arg_lead, cmd_line)
  local parts = vim.split(vim.trim(cmd_line), "%s+", { trimempty = true })
  local ends_with_space = cmd_line:sub(-1):match("%s") ~= nil

  -- Completing subcommand itself
  if (#parts == 1 and ends_with_space) or (#parts == 2 and not ends_with_space) then
    return vim.tbl_filter(function(sub)
      return vim.startswith(sub, arg_lead)
    end, M.SUBCOMMANDS)
  end

  local sub = parts[2] and parts[2]:lower() or ""
  local prev = ends_with_space and parts[#parts] or parts[#parts - 1]

  if prev == "--strategy" then
    return vim.tbl_filter(function(s)
      return vim.startswith(s, arg_lead)
    end, { "keep", "replace", "merge" })
  end

  local candidates = {}
  if sub == "switch" and ((#parts == 2 and ends_with_space) or (#parts == 3 and not ends_with_space)) then
    table.insert(candidates, "latest")
  end
  for _, flag in ipairs(M.SUBCOMMAND_FLAGS[sub] or {}) do
    table.insert(candidates, flag)
  end

  return vim.tbl_filter(function(c)
    return vim.startswith(c, arg_lead)
  end, candidates)
end

-- Public action convenience exports
M.login = actions.login
M.logout = actions.logout
M.whoami = actions.whoami
M.open = actions.open
M.status = actions.status
M.desc = actions.desc
M.stages = actions.stages
M.switch = actions.switch
M.next = actions.next
M.prev = actions.prev
M.latest = actions.latest
M.check = actions.check
M.submit = actions.submit
M.submissions = actions.submissions
M.pull_submission = actions.pull_submission
M.history = actions.history
M.diff = actions.diff
M.restore = actions.restore
M.sync = actions.sync
M.doctor = actions.doctor
M.lualine = ui.lualine

return M
