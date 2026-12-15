local config = require("hyperskill.config")

local M = {}

---@class HyperskillCliError
---@field code string
---@field message string
---@field exit_code? integer
---@field stderr? string
---@field raw? string

---@class HyperskillRunOpts
---@field cwd? string
---@field require_project? boolean
---@field timeout_ms? integer
---@field progress_msg? string
---@field silent? boolean

---Optional mockable runner hook for headless unit tests.
---Signature: runner(cmd_list, sys_opts, on_exit) -> handle?
---@type nil|fun(cmd: string[], opts: table, on_exit: fun(obj: table)): table?
M._runner = nil

---Optional mockable notifier hook for unit tests.
---@type nil|fun(msg: string, level: integer, opts?: table)
M._notifier = nil

local SPINNER_FRAMES = { "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏" }

---@param fn nil|fun(cmd: string[], opts: table, on_exit: fun(obj: table)): table?
function M.set_runner(fn)
  M._runner = fn
end

function M.reset_runner()
  M._runner = nil
end

---@param fn nil|fun(msg: string, level: integer, opts?: table)
function M.set_notifier(fn)
  M._notifier = fn
end

function M.reset_notifier()
  M._notifier = nil
end

---Recursively convert vim.NIL userdata values from vim.json.decode into Lua nil.
---@param value any
---@return any
function M.clean_nil(value)
  if value == vim.NIL then
    return nil
  end
  if type(value) ~= "table" then
    return value
  end
  local cleaned = {}
  for k, v in pairs(value) do
    local ck = k == vim.NIL and nil or k
    local cv = M.clean_nil(v)
    if ck ~= nil and cv ~= nil then
      cleaned[ck] = cv
    end
  end
  return cleaned
end

---Emit a notification with plugin title.
---@param msg string
---@param level? integer
---@param opts? table
function M.notify(msg, level, opts)
  local cfg = config.get()
  local notify_opts = vim.tbl_extend("force", { title = cfg.notify_title or "Hyperskill" }, opts or {})
  if M._notifier then
    M._notifier(msg, level or vim.log.levels.INFO, notify_opts)
    return
  end
  vim.schedule(function()
    vim.notify(msg, level or vim.log.levels.INFO, notify_opts)
  end)
end

---Walk upward from `start_path` (or active buffer / cwd) looking for `course-info.yaml`.
---@param start_path? string
---@return string|nil
function M.find_project_root(start_path)
  local origin = start_path
  if not origin or origin == "" then
    local buf_name = vim.api.nvim_buf_get_name(0)
    if buf_name and buf_name ~= "" and not buf_name:match("^[%w+.-]+://") then
      origin = vim.fs.dirname(buf_name)
    end
  end
  if not origin or origin == "" then
    origin = (vim.uv or vim.loop).cwd() or vim.fn.getcwd()
  end

  local found = vim.fs.find("course-info.yaml", {
    path = origin,
    upward = true,
    type = "file",
  })
  if found and #found > 0 then
    return vim.fs.dirname(found[1])
  end
  return nil
end

---Resolve the CLI executable command vector.
---@return string[]|nil cmd_prefix
---@return string|nil err_msg
function M.resolve_cli()
  local cfg = config.get()
  local base = {}
  if type(cfg.cli) == "table" then
    for _, part in ipairs(cfg.cli) do
      table.insert(base, tostring(part))
    end
  elseif type(cfg.cli) == "string" and cfg.cli ~= "" then
    table.insert(base, cfg.cli)
  else
    table.insert(base, "hyperskill")
  end

  if not M._runner then
    local exe = base[1]
    if vim.fn.executable(exe) ~= 1 then
      if exe == "hyperskill" and vim.fn.executable("hs") == 1 then
        base[1] = "hs"
      else
        return nil,
          string.format(
            "Hyperskill CLI '%s' not found on PATH. Install @hyperskill-anywhere/cli or configure `cli`.",
            exe
          )
      end
    end
  end

  for _, arg in ipairs(cfg.cli_args or {}) do
    table.insert(base, tostring(arg))
  end

  return base, nil
end

---Decode CLI `--json` stdout envelope into `(err, data)`.
---@param stdout string
---@param stderr string
---@param exit_code integer
---@return HyperskillCliError|nil
---@return table|nil
function M.decode_response(stdout, stderr, exit_code)
  local trimmed = vim.trim(stdout or "")
  if trimmed == "" then
    return {
      code = "EMPTY_RESPONSE",
      message = vim.trim(stderr or "") ~= "" and vim.trim(stderr)
        or string.format("CLI exited with code %d and produced no output", exit_code or -1),
      exit_code = exit_code,
      stderr = stderr,
    }, nil
  end

  local ok, decoded = pcall(vim.json.decode, trimmed)
  if not ok or type(decoded) ~= "table" then
    -- Fallback: try parsing the last non-empty JSON line in case of stray stdout noise.
    local lines = vim.split(trimmed, "\n", { plain = true, trimempty = true })
    for i = #lines, 1, -1 do
      local line = vim.trim(lines[i])
      if line:sub(1, 1) == "{" then
        local ok2, decoded2 = pcall(vim.json.decode, line)
        if ok2 and type(decoded2) == "table" then
          ok, decoded = true, decoded2
          break
        end
      end
    end
  end

  if not ok or type(decoded) ~= "table" then
    return {
      code = "INVALID_JSON",
      message = string.format(
        "Failed to parse JSON from Hyperskill CLI (exit %d): %s",
        exit_code or -1,
        trimmed:sub(1, 200)
      ),
      exit_code = exit_code,
      stderr = stderr,
      raw = trimmed,
    }, nil
  end

  decoded = M.clean_nil(decoded)

  if decoded.ok == true then
    return nil, decoded.data or {}
  end

  local err_obj = type(decoded.error) == "table" and decoded.error or {}
  return {
    code = err_obj.code or "CLI_ERROR",
    message = err_obj.message or vim.trim(stderr or "") or "Hyperskill CLI returned an error",
    exit_code = exit_code,
    stderr = stderr,
    raw = trimmed,
  }, nil
end

---Start an unobtrusive progress spinner while a CLI command runs.
---@param message? string
---@return fun(done_msg?: string, level?: integer) stop_fn
local function start_progress(message)
  if not message or message == "" then
    return function() end
  end

  local cfg = config.get()
  local title = cfg.notify_title or "Hyperskill"
  local notify_id = "hyperskill_progress_" .. tostring(math.random(100000, 999999))
  local has_rich_notifier = package.loaded["snacks"] ~= nil or package.loaded["notify"] ~= nil

  if M._notifier then
    M._notifier(message, vim.log.levels.INFO, { title = title, id = notify_id })
    return function() end
  end

  if not has_rich_notifier then
    vim.schedule(function()
      vim.notify(message, vim.log.levels.INFO, { title = title })
    end)
    return function() end
  end

  local uv = vim.uv or vim.loop
  local timer = uv and uv.new_timer() or nil
  local idx = 1
  local stopped = false

  local function emit_frame()
    if stopped then
      return
    end
    local frame = SPINNER_FRAMES[idx]
    idx = (idx % #SPINNER_FRAMES) + 1
    vim.notify(frame .. " " .. message, vim.log.levels.INFO, {
      title = title,
      id = notify_id,
      timeout = false,
    })
  end

  vim.schedule(emit_frame)
  if timer then
    timer:start(120, 120, vim.schedule_wrap(emit_frame))
  end

  return function(done_msg, level)
    if stopped then
      return
    end
    stopped = true
    if timer then
      pcall(function()
        timer:stop()
        timer:close()
      end)
    end
    if done_msg and done_msg ~= "" then
      vim.schedule(function()
        vim.notify(done_msg, level or vim.log.levels.INFO, {
          title = title,
          id = notify_id,
          timeout = 2500,
        })
      end)
    end
  end
end

---Build full command argv for a Hyperskill CLI invocation.
---@param subcmd_args string[]
---@param opts? HyperskillRunOpts
---@return string[]|nil cmd
---@return HyperskillCliError|nil err
function M.build_command(subcmd_args, opts)
  opts = opts or {}
  local prefix, resolve_err = M.resolve_cli()
  if not prefix then
    return nil, { code = "CLI_NOT_FOUND", message = resolve_err }
  end

  local cwd = opts.cwd
  if not cwd then
    cwd = M.find_project_root()
  end
  if opts.require_project and not cwd then
    return nil,
      {
        code = "NO_PROJECT",
        message = "No Hyperskill project found (missing course-info.yaml in current or parent directories).",
      }
  end

  local cmd = vim.deepcopy(prefix)
  for _, arg in ipairs(subcmd_args or {}) do
    table.insert(cmd, tostring(arg))
  end
  table.insert(cmd, "--json")
  if cwd and cwd ~= "" then
    table.insert(cmd, "--cwd")
    table.insert(cmd, cwd)
  end

  return cmd, nil
end

---Run a Hyperskill CLI subcommand asynchronously via `vim.system` (or mock runner).
---@param subcmd_args string[]
---@param opts? HyperskillRunOpts
---@param callback fun(err: HyperskillCliError|nil, data: table|nil)
---@return table|nil handle
function M.run(subcmd_args, opts, callback)
  opts = opts or {}
  local cmd, build_err = M.build_command(subcmd_args, opts)
  if not cmd then
    vim.schedule(function()
      callback(build_err, nil)
    end)
    return nil
  end

  local cfg = config.get()
  local timeout = opts.timeout_ms or cfg.timeout_ms or 120000
  local stop_progress = opts.silent and function() end or start_progress(opts.progress_msg)

  local finished = false
  local function handle_exit(obj)
    if finished then
      return
    end
    finished = true
    stop_progress()
    local err, data = M.decode_response(obj and obj.stdout or "", obj and obj.stderr or "", obj and obj.code or -1)
    vim.schedule(function()
      callback(err, data)
    end)
  end

  local sys_opts = {
    text = true,
    timeout = timeout,
  }

  if M._runner then
    return M._runner(cmd, sys_opts, handle_exit)
  end

  if type(vim.system) ~= "function" then
    stop_progress()
    vim.schedule(function()
      callback({
        code = "UNSUPPORTED_NVIM",
        message = "hyperskill.nvim requires Neovim >= 0.10 (vim.system is unavailable).",
      }, nil)
    end)
    return nil
  end

  local ok, proc = pcall(vim.system, cmd, sys_opts, handle_exit)
  if not ok then
    stop_progress()
    vim.schedule(function()
      callback({
        code = "SPAWN_FAILED",
        message = "Failed to launch Hyperskill CLI: " .. tostring(proc),
      }, nil)
    end)
    return nil
  end

  return proc
end

---Run a Hyperskill CLI subcommand synchronously (primarily for `:checkhealth`).
---@param subcmd_args string[]
---@param opts? HyperskillRunOpts
---@return HyperskillCliError|nil
---@return table|nil
function M.run_sync(subcmd_args, opts)
  opts = opts or {}
  local cmd, build_err = M.build_command(subcmd_args, opts)
  if not cmd then
    return build_err, nil
  end

  local cfg = config.get()
  local timeout = opts.timeout_ms or 15000

  if M._runner then
    local result_obj = nil
    M._runner(cmd, { text = true, timeout = timeout }, function(obj)
      result_obj = obj
    end)
    if not result_obj then
      return { code = "SYNC_TIMEOUT", message = "Mock runner did not return synchronously" }, nil
    end
    return M.decode_response(result_obj.stdout or "", result_obj.stderr or "", result_obj.code or -1)
  end

  if type(vim.system) ~= "function" then
    return {
      code = "UNSUPPORTED_NVIM",
      message = "hyperskill.nvim requires Neovim >= 0.10 (vim.system is unavailable).",
    }, nil
  end

  local ok, proc = pcall(vim.system, cmd, { text = true, timeout = timeout })
  if not ok then
    return { code = "SPAWN_FAILED", message = tostring(proc) }, nil
  end
  local obj = proc:wait(timeout)
  return M.decode_response(obj.stdout or "", obj.stderr or "", obj.code or -1)
end

-- ============================================================================
-- Typed Subcommand Wrappers (matching CLI JSON Contract)
-- ============================================================================

---@param opts? { manual?: boolean, code?: string, token?: string, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.login(opts, cb)
  opts = opts or {}
  local args = { "login" }
  if opts.manual then
    table.insert(args, "--manual")
  end
  if opts.code and opts.code ~= "" then
    table.insert(args, "--code")
    table.insert(args, opts.code)
  end
  if opts.token and opts.token ~= "" then
    table.insert(args, "--token")
    table.insert(args, opts.token)
  end
  return M.run(args, {
    cwd = opts.cwd,
    silent = opts.silent,
    timeout_ms = 300000,
    progress_msg = opts.manual and "Starting manual OAuth login..."
      or (opts.code and "Completing Hyperskill login..." or "Waiting for Hyperskill OAuth login..."),
  }, cb)
end

---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.logout(cb)
  return M.run({ "logout" }, { progress_msg = "Logging out..." }, cb)
end

---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.whoami(cb)
  return M.run({ "whoami" }, { progress_msg = "Checking Hyperskill session..." }, cb)
end

---@param project_id_or_url string
---@param opts? { dir?: string, stage?: integer|string, no_submissions?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.open(project_id_or_url, opts, cb)
  opts = opts or {}
  local args = { "open", tostring(project_id_or_url) }
  if opts.dir and opts.dir ~= "" then
    table.insert(args, "--dir")
    table.insert(args, opts.dir)
  end
  if opts.stage then
    table.insert(args, "--stage")
    table.insert(args, tostring(opts.stage))
  end
  if opts.no_submissions then
    table.insert(args, "--no-submissions")
  end
  return M.run(args, {
    timeout_ms = 300000,
    progress_msg = "Opening Hyperskill project " .. tostring(project_id_or_url) .. "...",
  }, cb)
end

---@param opts? { cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.status(opts, cb)
  opts = opts or {}
  return M.run({ "status" }, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = opts.silent and nil or "Loading project status...",
  }, cb)
end

---@param opts? { stage?: integer|string, raw_html?: boolean, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.desc(opts, cb)
  opts = opts or {}
  local args = { "desc" }
  if opts.stage then
    table.insert(args, "--stage")
    table.insert(args, tostring(opts.stage))
  end
  if opts.raw_html then
    table.insert(args, "--raw-html")
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = opts.silent and nil or "Loading stage description...",
  }, cb)
end

---@param opts? { cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.stages(opts, cb)
  opts = opts or {}
  return M.run({ "stages" }, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = opts.silent and nil or "Loading project stages...",
  }, cb)
end

---@param target integer|string Stage number, "next", "prev", or "latest"
---@param opts? { strategy?: "keep"|"replace"|"merge", cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.switch(target, opts, cb)
  opts = opts or {}
  local norm = type(target) == "string" and target:lower() or target
  local args
  if norm == "next" or norm == "prev" then
    args = { norm }
  elseif norm == "latest" then
    args = { "switch", "latest" }
  else
    args = { "switch", tostring(target) }
  end
  if opts.strategy and opts.strategy ~= "" then
    table.insert(args, "--strategy")
    table.insert(args, opts.strategy)
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = norm == "latest" and "Switching to latest active stage..."
      or ("Switching stage (" .. tostring(target) .. ")..."),
  }, cb)
end

---@param opts? { strategy?: "keep"|"replace"|"merge", cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.latest(opts, cb)
  if type(opts) == "function" then
    cb = opts
    opts = {}
  end
  return M.switch("latest", opts, cb)
end

---@param opts? { submit?: boolean, no_submit?: boolean, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.check(opts, cb)
  opts = opts or {}
  local args = { "check" }
  local want_submit = opts.submit == true and not opts.no_submit
  if want_submit then
    table.insert(args, "--submit")
  elseif opts.no_submit then
    table.insert(args, "--no-submit")
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    timeout_ms = config.get().check_timeout_ms or 300000,
    progress_msg = want_submit and "Checking & submitting stage..." or "Running local tests...",
  }, cb)
end

---@param opts? { cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.submit(opts, cb)
  opts = opts or {}
  return M.run({ "submit" }, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    timeout_ms = config.get().check_timeout_ms or 300000,
    progress_msg = "Submitting solution to Hyperskill...",
  }, cb)
end

---@param opts? { limit?: integer, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.submissions(opts, cb)
  opts = opts or {}
  local args = { "submissions" }
  if opts.limit then
    table.insert(args, "--limit")
    table.insert(args, tostring(opts.limit))
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = "Fetching Hyperskill submissions...",
  }, cb)
end

---@param opts? { submission_id?: integer|string, submissionId?: integer|string, stage?: integer|string, solved_only?: boolean, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.pull_submission(opts, cb)
  if type(opts) == "function" then
    cb = opts
    opts = {}
  end
  opts = opts or {}
  local args = { "pull-submission" }
  local sub_id = opts.submission_id or opts.submissionId
  if sub_id ~= nil and tostring(sub_id) ~= "" then
    table.insert(args, tostring(sub_id))
  end
  if opts.stage ~= nil and tostring(opts.stage) ~= "" then
    table.insert(args, "--stage")
    table.insert(args, tostring(opts.stage))
  end
  if opts.solved_only then
    table.insert(args, "--solved-only")
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = sub_id and ("Pulling Hyperskill submission #" .. tostring(sub_id) .. "...")
      or "Pulling latest Hyperskill submission...",
  }, cb)
end

---@param opts? { limit?: integer, cursor?: string, stage?: integer|string, search?: string, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.history(opts, cb)
  opts = opts or {}
  local args = { "history" }
  if opts.limit then
    table.insert(args, "--limit")
    table.insert(args, tostring(opts.limit))
  end
  if opts.cursor and opts.cursor ~= "" then
    table.insert(args, "--cursor")
    table.insert(args, opts.cursor)
  end
  if opts.stage then
    table.insert(args, "--stage")
    table.insert(args, tostring(opts.stage))
  end
  if opts.search and opts.search ~= "" then
    table.insert(args, "--search")
    table.insert(args, opts.search)
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = opts.cursor and "Loading more history commits..." or "Loading stage history...",
  }, cb)
end

---@param commit_hash string
---@param opts? { file?: string, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.diff(commit_hash, opts, cb)
  opts = opts or {}
  local args = { "diff", tostring(commit_hash) }
  if opts.file and opts.file ~= "" then
    table.insert(args, "--file")
    table.insert(args, opts.file)
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = "Computing union diff for " .. tostring(commit_hash):sub(1, 7) .. "...",
  }, cb)
end

---@param commit_hash string
---@param opts? { files?: string[], all?: boolean, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.restore(commit_hash, opts, cb)
  opts = opts or {}
  local args = { "restore", tostring(commit_hash) }
  if opts.all then
    table.insert(args, "--all")
  elseif opts.files and #opts.files > 0 then
    for _, f in ipairs(opts.files) do
      table.insert(args, "--file")
      table.insert(args, f)
    end
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = "Restoring snapshot " .. tostring(commit_hash):sub(1, 7) .. "...",
  }, cb)
end

---@param opts? { pull_submissions?: boolean, latest?: boolean, cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.sync(opts, cb)
  if type(opts) == "function" then
    cb = opts
    opts = {}
  end
  opts = opts or {}
  local args = { "sync" }
  if opts.pull_submissions then
    table.insert(args, "--pull-submissions")
  end
  if opts.latest then
    table.insert(args, "--latest")
  end
  local progress = "Syncing project with Hyperskill..."
  if opts.pull_submissions and opts.latest then
    progress = "Syncing project, jumping to latest stage, and pulling submission..."
  elseif opts.pull_submissions then
    progress = "Syncing project and pulling remote submission..."
  elseif opts.latest then
    progress = "Syncing project and jumping to latest active stage..."
  end
  return M.run(args, {
    cwd = opts.cwd,
    require_project = true,
    silent = opts.silent,
    progress_msg = progress,
  }, cb)
end

---@param opts? { cwd?: string, silent?: boolean }
---@param cb fun(err: HyperskillCliError|nil, data: table|nil)
function M.doctor(opts, cb)
  opts = opts or {}
  return M.run({ "doctor" }, {
    cwd = opts.cwd,
    silent = opts.silent,
    progress_msg = opts.silent and nil or "Running Hyperskill diagnostics...",
  }, cb)
end

return M
