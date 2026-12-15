local cli = require("hyperskill.cli")
local config = require("hyperskill.config")
local pickers = require("hyperskill.pickers")
local ui = require("hyperskill.ui")

local M = {}

local function notify_err(prefix, err)
  local msg = err and err.message or "Unknown error"
  if err and err.code then
    cli.notify(string.format("%s [%s]: %s", prefix, err.code, msg), vim.log.levels.ERROR)
  else
    cli.notify(string.format("%s: %s", prefix, msg), vim.log.levels.ERROR)
  end
end

---Reload any modified-on-disk buffers cleanly after stage switch, restore, or sync.
function M.reload_buffers()
  if config.get().auto_reload_buffers == false then
    return
  end
  vim.schedule(function()
    pcall(vim.cmd, "silent! checktime")
  end)
end

---Save modified normal file buffers before running checks (mirrors IntelliJ CheckAction).
local function save_buffers_if_enabled()
  if config.get().save_before_check == false then
    return
  end
  for _, bufnr in ipairs(vim.api.nvim_list_bufs()) do
    if
      vim.api.nvim_buf_is_loaded(bufnr)
      and vim.bo[bufnr].buftype == ""
      and vim.bo[bufnr].modified
      and vim.api.nvim_buf_get_name(bufnr) ~= ""
    then
      pcall(vim.api.nvim_buf_call, bufnr, function()
        vim.cmd("silent! write")
      end)
    end
  end
end

-- ============================================================================
-- Auth Workflows (Desktop + Android Termux 2-Step OAuth Resilience)
-- ============================================================================

local function handle_login_authenticated(data, on_done)
  local user = (data and data.user) or {}
  local name = user.fullname or user.username or tostring(user.id or "User")
  local track = user.trackTitle and (" (" .. user.trackTitle .. ")") or ""
  cli.notify("Authenticated as " .. name .. track, vim.log.levels.INFO)
  if on_done then
    on_done(nil, data)
  end
end

local function run_manual_step2(pending_data, on_done)
  local auth_url = pending_data and pending_data.authUrl
  if auth_url and auth_url ~= "" then
    local opened = ui.open_url(auth_url)
    if opened then
      cli.notify(
        "Opened Hyperskill OAuth URL in browser. After authorizing, copy the 127.0.0.1 redirect URL (or code) and paste it below.",
        vim.log.levels.INFO
      )
    else
      cli.notify("Authorize in browser: " .. auth_url, vim.log.levels.INFO)
    end
  end

  vim.ui.input({
    prompt = "Paste redirect URL (http://127.0.0.1:.../oauth?code=...) or auth code: ",
  }, function(input)
    if not input or vim.trim(input) == "" then
      cli.notify("Hyperskill login cancelled.", vim.log.levels.WARN)
      if on_done then
        on_done({ code = "CANCELLED", message = "Login cancelled by user" }, nil)
      end
      return
    end
    cli.login({ code = vim.trim(input) }, function(err2, data2)
      if err2 then
        notify_err("Hyperskill login failed", err2)
        if on_done then
          on_done(err2, nil)
        end
        return
      end
      handle_login_authenticated(data2, on_done)
    end)
  end)
end

local function start_manual_login(on_done)
  cli.login({ manual = true }, function(err, data)
    if err then
      notify_err("Hyperskill manual login failed", err)
      if on_done then
        on_done(err, nil)
      end
      return
    end
    if data and data.status == "authenticated" then
      handle_login_authenticated(data, on_done)
      return
    end
    run_manual_step2(data, on_done)
  end)
end

---Login workflow with Android Termux support.
---On Termux, offers 2-step manual OAuth (via `termux-open-url` + `vim.ui.input`) so
---background suspension does not abort login, plus loopback OAuth & token import.
---@param opts? { manual?: boolean, code?: string, token?: string, on_done?: fun(err, data) }
function M.login(opts)
  opts = opts or {}
  local on_done = opts.on_done

  -- Direct non-interactive forms (`--code`, `--token`)
  if (opts.code and opts.code ~= "") or (opts.token and opts.token ~= "") then
    cli.login({ code = opts.code, token = opts.token }, function(err, data)
      if err then
        notify_err("Hyperskill login failed", err)
        if on_done then
          on_done(err, nil)
        end
        return
      end
      handle_login_authenticated(data, on_done)
    end)
    return
  end

  if opts.manual == true then
    start_manual_login(on_done)
    return
  end

  -- Termux-aware choice when running inside Android Termux (unless manual=false explicitly set).
  if config.is_termux() and opts.manual == nil then
    local choices = {
      {
        id = "manual",
        label = "Manual Browser OAuth (Recommended on Termux — survives Android background kill)",
      },
      {
        id = "loopback",
        label = "Automatic Loopback OAuth (Local 127.0.0.1 callback server)",
      },
      {
        id = "token",
        label = "Paste Access Token",
      },
    }
    vim.ui.select(choices, {
      prompt = "Hyperskill Login (Android Termux):",
      format_item = function(item)
        return item.label
      end,
    }, function(choice)
      if not choice then
        return
      end
      if choice.id == "manual" then
        start_manual_login(on_done)
      elseif choice.id == "token" then
        vim.ui.input({ prompt = "Paste Hyperskill access token: " }, function(tok)
          if tok and vim.trim(tok) ~= "" then
            M.login({ token = vim.trim(tok), on_done = on_done })
          end
        end)
      else
        M.login({ manual = false, on_done = on_done })
      end
    end)
    return
  end

  -- Default loopback OAuth (also smoothly falls back to Step 2 if CLI returns status="pending").
  cli.login({}, function(err, data)
    if err then
      notify_err("Hyperskill login failed", err)
      if on_done then
        on_done(err, nil)
      end
      return
    end
    if data and data.status == "pending" then
      run_manual_step2(data, on_done)
      return
    end
    handle_login_authenticated(data, on_done)
  end)
end

---@param on_done? fun(err, data)
function M.logout(on_done)
  cli.logout(function(err, data)
    if err then
      notify_err("Logout failed", err)
      if on_done then
        on_done(err, nil)
      end
      return
    end
    cli.notify("Logged out of Hyperskill.", vim.log.levels.INFO)
    if on_done then
      on_done(nil, data)
    end
  end)
end

---@param on_done? fun(err, data)
function M.whoami(on_done)
  cli.whoami(function(err, data)
    if err then
      notify_err("Whoami failed", err)
      if on_done then
        on_done(err, nil)
      end
      return
    end
    if data and data.authenticated and data.user then
      local u = data.user
      local info = string.format(
        "Signed in as %s%s%s",
        u.fullname or u.username or tostring(u.id),
        u.trackTitle and (" — " .. u.trackTitle) or "",
        u.projectId and (" (Project #" .. tostring(u.projectId) .. ")") or ""
      )
      cli.notify(info, vim.log.levels.INFO)
    else
      cli.notify("Not signed in to Hyperskill. Run :Hyperskill login", vim.log.levels.WARN)
    end
    if on_done then
      on_done(nil, data)
    end
  end)
end

-- ============================================================================
-- Project Open Wizard, Status, Description, Stages, Switching
-- ============================================================================

---Open / scaffold a Hyperskill project (interactive wizard if ID/URL is omitted).
---@param project_id_or_url? string
---@param opts? { dir?: string, stage?: integer|string, no_submissions?: boolean, cd?: boolean, on_done?: fun(err, data) }
function M.open(project_id_or_url, opts)
  opts = opts or {}

  local function execute_open(target_id, target_dir)
    cli.open(target_id, {
      dir = target_dir,
      stage = opts.stage,
      no_submissions = opts.no_submissions,
    }, function(err, data)
      if err then
        notify_err("Failed to open Hyperskill project", err)
        if opts.on_done then
          opts.on_done(err, nil)
        end
        return
      end
      ui.update_status_cache(data)

      local restored_count = type(data.restoredFiles) == "table" and #data.restoredFiles
        or (tonumber(data.restoredFiles) or 0)
      local sub_note = ""
      if data.loadedSubmissionId ~= nil then
        local file_label = restored_count == 1 and "1 file" or string.format("%d files", restored_count)
        sub_note = string.format(" (loaded submission #%s, %s restored)", tostring(data.loadedSubmissionId), file_label)
      elseif restored_count > 0 then
        local file_label = restored_count == 1 and "1 file" or string.format("%d files", restored_count)
        sub_note = string.format(" (%s restored from server submission)", file_label)
      end

      cli.notify(
        string.format(
          "Opened '%s' (%s) at Stage %s/%s%s in %s",
          tostring(data.title or target_id),
          tostring(data.language or ""),
          tostring(data.currentStage or 1),
          tostring(data.totalStages or "?"),
          sub_note,
          tostring(data.projectDir or "")
        ),
        vim.log.levels.INFO
      )

      if data.projectDir and data.projectDir ~= "" and opts.cd ~= false then
        pcall(vim.cmd.cd, data.projectDir)
        ui.refresh_status_cache({ force = true, cwd = data.projectDir })
      end

      if opts.on_done then
        opts.on_done(nil, data)
      end
    end)
  end

  if project_id_or_url and vim.trim(tostring(project_id_or_url)) ~= "" then
    execute_open(vim.trim(tostring(project_id_or_url)), opts.dir)
    return
  end

  vim.ui.input({ prompt = "Hyperskill Project ID or URL (e.g. 125): " }, function(id_input)
    if not id_input or vim.trim(id_input) == "" then
      return
    end
    local default_dir = opts.dir or ((vim.uv or vim.loop).cwd() or vim.fn.getcwd())
    vim.ui.input({ prompt = "Target parent directory: ", default = default_dir, completion = "dir" }, function(dir_input)
      if dir_input == nil then
        return
      end
      local chosen_dir = vim.trim(dir_input)
      execute_open(vim.trim(id_input), chosen_dir ~= "" and chosen_dir or nil)
    end)
  end)
end

---@param opts? { cwd?: string, on_done?: fun(err, data) }
function M.status(opts)
  opts = opts or {}
  cli.status({ cwd = opts.cwd }, function(err, data)
    if err then
      notify_err("Failed to load status", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end
    ui.update_status_cache(data)
    ui.show_status(data)
    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

---@param opts? { stage?: integer|string, raw_html?: boolean, layout?: "vsplit"|"float", cwd?: string, on_done?: fun(err, data) }
function M.desc(opts)
  opts = opts or {}
  cli.desc({ stage = opts.stage, raw_html = opts.raw_html, cwd = opts.cwd }, function(err, data)
    if err then
      notify_err("Failed to load task description", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    local status_hint = nil
    if ui._state.in_project and ui._state.stage_total then
      status_hint = {
        currentStage = {
          index = data.stageIndex or ui._state.stage_index,
          total = ui._state.stage_total,
          status = data.status or ui._state.status,
        },
      }
    else
      ui.refresh_status_cache({ cwd = opts.cwd })
    end

    ui.show_description(data, status_hint, {
      layout = opts.layout,
      on_next = function()
        M.next({ cwd = opts.cwd })
      end,
      on_prev = function()
        M.prev({ cwd = opts.cwd })
      end,
      on_check = function()
        M.check({ cwd = opts.cwd })
      end,
    })

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

---@param opts? { cwd?: string, on_done?: fun(err, data) }
function M.stages(opts)
  opts = opts or {}
  cli.stages({ cwd = opts.cwd }, function(err, data)
    if err then
      notify_err("Failed to load stages", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end
    if data and type(data.stages) == "table" then
      ui._state.in_project = true
      ui._state.stage_total = #data.stages
      ui._state.stage_index = data.currentStageIndex
    end

    pickers.stages(data, function(stage)
      if stage and stage.index then
        M.switch(stage.index, { cwd = opts.cwd })
      end
    end)

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

local function refresh_desc_if_open(cwd)
  local desc_buf = ui._buffers.desc
  if desc_buf and vim.api.nvim_buf_is_valid(desc_buf) then
    for _, win in ipairs(vim.api.nvim_list_wins()) do
      if vim.api.nvim_win_get_buf(win) == desc_buf then
        M.desc({ cwd = cwd })
        return
      end
    end
  end
end

---@param target integer|string Stage number, "next", "prev", or "latest"
---@param opts? { strategy?: "keep"|"replace"|"merge", cwd?: string, on_done?: fun(err, data) }
function M.switch(target, opts)
  opts = opts or {}
  local norm_target = type(target) == "string" and target:lower() or target
  cli.switch(norm_target, { strategy = opts.strategy, cwd = opts.cwd }, function(err, data)
    if err then
      notify_err("Stage switch failed", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    M.reload_buffers()
    ui.update_status_cache(data)
    ui.refresh_status_cache({ force = true, cwd = opts.cwd })

    local updated = type(data.filesUpdated) == "table" and #data.filesUpdated or (tonumber(data.filesUpdated) or 0)
    local preserved = type(data.filesPreserved) == "table" and #data.filesPreserved or (tonumber(data.filesPreserved) or 0)
    local conflicts = type(data.conflicts) == "table" and data.conflicts or {}

    if #conflicts > 0 then
      local resolved_strategy = opts.strategy or "keep"
      cli.notify(
        string.format(
          "Switched Stage %s -> Stage %s: %s (%d updated, %d preserved; %d conflict(s) resolved with '%s' — use :Hyperskill history to diff/restore or --strategy replace|merge)",
          tostring(data.fromStage or "?"),
          tostring(data.toStage or target),
          tostring(data.title or ""),
          updated,
          preserved,
          #conflicts,
          resolved_strategy
        ),
        vim.log.levels.WARN
      )
    elseif norm_target == "latest" and data.fromStage ~= nil and data.fromStage == data.toStage then
      cli.notify(
        string.format(
          "Already on latest active Stage %s: %s",
          tostring(data.toStage),
          tostring(data.title or "")
        ),
        vim.log.levels.INFO
      )
    else
      cli.notify(
        string.format(
          "Switched Stage %s -> Stage %s: %s (%d updated, %d preserved)",
          tostring(data.fromStage or "?"),
          tostring(data.toStage or target),
          tostring(data.title or ""),
          updated,
          preserved
        ),
        vim.log.levels.INFO
      )
    end

    refresh_desc_if_open(opts.cwd)

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

---@param opts? { strategy?: "keep"|"replace"|"merge", cwd?: string, on_done?: fun(err, data) }
function M.next(opts)
  return M.switch("next", opts)
end

---@param opts? { strategy?: "keep"|"replace"|"merge", cwd?: string, on_done?: fun(err, data) }
function M.prev(opts)
  return M.switch("prev", opts)
end

---Jump directly to the latest active stage (`switch latest`).
---@param opts? { strategy?: "keep"|"replace"|"merge", cwd?: string, on_done?: fun(err, data) }
function M.latest(opts)
  return M.switch("latest", opts)
end

-- ============================================================================
-- Check, Submit, Submissions
-- ============================================================================

---@param opts? { submit?: boolean, no_submit?: boolean, cwd?: string, open_qf?: boolean, on_done?: fun(err, data) }
function M.check(opts)
  opts = opts or {}
  save_buffers_if_enabled()

  local project_root = opts.cwd or cli.find_project_root()
  cli.check({ submit = opts.submit, no_submit = opts.no_submit, cwd = project_root }, function(err, data)
    if err then
      notify_err("Check failed", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    ui.update_status_cache(data)
    ui.show_check_result(data, project_root, { open_qf = opts.open_qf })
    ui.refresh_status_cache({ force = true, cwd = project_root })

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

---@param opts? { cwd?: string, on_done?: fun(err, data) }
function M.submit(opts)
  opts = opts or {}
  save_buffers_if_enabled()

  cli.submit({ cwd = opts.cwd }, function(err, data)
    if err then
      notify_err("Submission failed", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    local st = tostring(data.status or "submitted")
    local fb = type(data.feedback) == "table" and data.feedback.message or data.feedback
    if data.submissionRejected then
      local reason = data.submissionRejectionReason or fb or "Submission rejected by Hyperskill"
      cli.notify(
        string.format(
          "Hyperskill rejected submission #%s: %s",
          tostring(data.submissionId or "?"),
          tostring(reason)
        ),
        vim.log.levels.WARN
      )
    elseif st:lower() == "error" then
      cli.notify(
        string.format("Local check error (not submitted): %s", tostring(fb or "Runner error")),
        vim.log.levels.ERROR
      )
    else
      local level = (st:lower() == "correct" or st:lower() == "solved") and vim.log.levels.INFO or vim.log.levels.WARN
      cli.notify(
        string.format(
          "Submission #%s: %s%s%s",
          tostring(data.submissionId or "?"),
          st,
          data.score ~= nil and (" (score: " .. tostring(data.score) .. ")") or "",
          fb and fb ~= "" and (" — " .. tostring(fb)) or ""
        ),
        level
      )
    end
    ui.refresh_status_cache({ force = true, cwd = opts.cwd })

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

---@param opts? { limit?: integer, cwd?: string, on_done?: fun(err, data), on_pull_done?: fun(err, data) }
function M.submissions(opts)
  opts = opts or {}
  cli.submissions({ limit = opts.limit, cwd = opts.cwd }, function(err, data)
    if err then
      notify_err("Failed to fetch submissions", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    pickers.submissions(data, function(sub)
      ui.show_submission(sub, {
        on_pull = function(selected_sub)
          local sub_id = selected_sub and selected_sub.id
          if sub_id == nil then
            cli.notify("Submission ID is missing; cannot pull submission.", vim.log.levels.WARN)
            return
          end
          M.pull_submission({
            submission_id = sub_id,
            cwd = opts.cwd,
            on_done = opts.on_pull_done,
          })
        end,
      })
    end)

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

---Pull a remote submission from Hyperskill and apply its visible source files to the workspace.
---@param opts? integer|string|{ submission_id?: integer|string, submissionId?: integer|string, stage?: integer|string, solved_only?: boolean, cwd?: string, on_done?: fun(err, data) }
---@param extra_opts? { stage?: integer|string, solved_only?: boolean, cwd?: string, on_done?: fun(err, data) }
function M.pull_submission(opts, extra_opts)
  if type(opts) == "number" or type(opts) == "string" then
    local sub_id = opts
    opts = vim.tbl_extend("force", {}, extra_opts or {}, { submission_id = sub_id })
  else
    opts = opts or {}
  end

  local req_sub_id = opts.submission_id or opts.submissionId
  cli.pull_submission({
    submission_id = req_sub_id,
    stage = opts.stage,
    solved_only = opts.solved_only,
    cwd = opts.cwd,
  }, function(err, data)
    if err then
      notify_err("Pull submission failed", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    M.reload_buffers()
    ui.update_status_cache(data)
    ui.refresh_status_cache({ force = true, cwd = opts.cwd })
    refresh_desc_if_open(opts.cwd)

    local sub_id = data.submissionId or req_sub_id or "?"
    local files_count = type(data.filesWritten) == "table" and #data.filesWritten
      or (tonumber(data.filesWritten) or 0)
    local file_label = files_count == 1 and "1 file" or string.format("%d files", files_count)
    local backup_short = data.backupCommitHash
        and tostring(data.backupCommitHash) ~= ""
        and tostring(data.backupCommitHash):sub(1, 7)
      or nil

    local msg = string.format("Pulled submission #%s (%s)", tostring(sub_id), file_label)
    if backup_short then
      msg = msg .. "; backup saved as " .. backup_short
    end
    if data.fromStageIndex and data.stageIndex and data.fromStageIndex ~= data.stageIndex then
      msg = msg .. string.format(" [Stage %s -> Stage %s]", tostring(data.fromStageIndex), tostring(data.stageIndex))
    end
    cli.notify(msg, vim.log.levels.INFO)

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

-- ============================================================================
-- Paginated History, Multi-File Union Diff & Snapshot Restore (Fixes Bugs B & C)
-- ============================================================================

---Browse unbounded paginated `storage_v3` commit history.
---@param opts? { limit?: integer, cursor?: string, stage?: integer|string, search?: string, cwd?: string, on_done?: fun(err, state) }
function M.history(opts)
  opts = opts or {}
  local page_size = opts.limit or config.get().history_page_size or 50

  local state = {
    ref = nil,
    commits = {},
    nextCursor = opts.cursor,
    totalLoaded = 0,
  }

  local function fetch_page(cursor)
    cli.history({
      limit = page_size,
      cursor = cursor,
      stage = opts.stage,
      search = opts.search,
      cwd = opts.cwd,
    }, function(err, data)
      if err then
        notify_err("Failed to load history", err)
        if opts.on_done then
          opts.on_done(err, nil)
        end
        return
      end

      state.ref = data.ref or state.ref
      for _, c in ipairs(data.commits or {}) do
        table.insert(state.commits, c)
      end
      state.nextCursor = data.nextCursor
      state.totalLoaded = data.totalLoaded or #state.commits

      pickers.history(state, {
        on_select_commit = function(commit)
          M.diff(commit.hash, { cwd = opts.cwd })
        end,
        on_load_more = function(next_cursor)
          fetch_page(next_cursor)
        end,
      })

      if opts.on_done then
        opts.on_done(nil, state)
      end
    end)
  end

  fetch_page(opts.cursor)
end

---Open the Multi-File Union Diff & Restore viewer for a commit (or pick one via history).
---@param commit_hash? string
---@param opts? { file?: string, cwd?: string, on_done?: fun(err, data) }
function M.diff(commit_hash, opts)
  opts = opts or {}
  if not commit_hash or vim.trim(tostring(commit_hash)) == "" then
    M.history(opts)
    return
  end

  local project_root = opts.cwd or cli.find_project_root()
  cli.diff(commit_hash, { file = opts.file, cwd = project_root }, function(err, data)
    if err then
      notify_err("Failed to compute diff", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    local diff_ui_opts = {
      project_root = project_root,
      lesson_title = ui._state.lesson_title,
      on_restore_file = function(rel_path)
        M.restore(data.commitHash or commit_hash, {
          files = { rel_path },
          cwd = project_root,
          on_done = function(r_err)
            if not r_err then
              -- Refresh diff view after restoring file.
              M.diff(data.commitHash or commit_hash, { cwd = project_root })
            end
          end,
        })
      end,
      on_restore_all = function()
        M.restore(data.commitHash or commit_hash, {
          all = true,
          cwd = project_root,
          on_done = function(r_err)
            if not r_err then
              M.diff(data.commitHash or commit_hash, { cwd = project_root })
            end
          end,
        })
      end,
      on_pick_files = function()
        pickers.diff_files(data, function(entry)
          if entry._kind == pickers.RESTORE_ALL_SENTINEL then
            M.restore(data.commitHash or commit_hash, { all = true, cwd = project_root })
          else
            ui.open_file_vimdiff(data, entry, {
              project_root = project_root,
              lesson_title = ui._state.lesson_title,
              on_restore_file = function(rel_path)
                M.restore(data.commitHash or commit_hash, { files = { rel_path }, cwd = project_root })
              end,
              on_restore_all = function()
                M.restore(data.commitHash or commit_hash, { all = true, cwd = project_root })
              end,
            })
          end
        end, { include_restore_all = true })
      end,
    }

    ui.show_diff_summary(data, diff_ui_opts)

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

---Restore one or more files (or full snapshot) from a historical commit.
---Always prompts for confirmation unless `opts.force == true`, and reloads buffers automatically.
---@param commit_hash string
---@param opts? { files?: string[], all?: boolean, force?: boolean, cwd?: string, on_done?: fun(err, data) }
function M.restore(commit_hash, opts)
  opts = opts or {}
  if not commit_hash or vim.trim(tostring(commit_hash)) == "" then
    cli.notify("Commit hash is required for restore (try :Hyperskill history)", vim.log.levels.WARN)
    return
  end

  local short = tostring(commit_hash):sub(1, 7)
  local scope_label
  if opts.all then
    scope_label = "ALL files from commit " .. short
  elseif opts.files and #opts.files > 0 then
    scope_label = table.concat(opts.files, ", ") .. " from commit " .. short
  else
    scope_label = "snapshot from commit " .. short
  end

  local function execute_restore()
    cli.restore(commit_hash, {
      files = opts.files,
      all = opts.all,
      cwd = opts.cwd,
    }, function(err, data)
      if err then
        notify_err("Restore failed", err)
        if opts.on_done then
          opts.on_done(err, nil)
        end
        return
      end

      M.reload_buffers()
      ui.refresh_status_cache({ force = true, cwd = opts.cwd })

      local restored = type(data.restoredFiles) == "table" and #data.restoredFiles or 0
      local new_hash = data.newCommitHash and (" (saved commit " .. tostring(data.newCommitHash):sub(1, 7) .. ")") or ""
      cli.notify(
        string.format("Restored %d file(s) from %s%s", restored, short, new_hash),
        vim.log.levels.INFO
      )

      if opts.on_done then
        opts.on_done(nil, data)
      end
    end)
  end

  if opts.force then
    execute_restore()
    return
  end

  vim.ui.select({ "Yes — Restore " .. scope_label, "No — Cancel" }, {
    prompt = "Confirm Hyperskill restore (creates a safe undoable restore commit):",
  }, function(choice)
    if choice and choice:sub(1, 3) == "Yes" then
      execute_restore()
    end
  end)
end

-- ============================================================================
-- Sync & Doctor
-- ============================================================================

---@param opts? { pull_submissions?: boolean, latest?: boolean, cwd?: string, on_done?: fun(err, data) }
function M.sync(opts)
  opts = opts or {}
  cli.sync({
    pull_submissions = opts.pull_submissions,
    latest = opts.latest,
    cwd = opts.cwd,
  }, function(err, data)
    if err then
      notify_err("Sync failed", err)
      if opts.on_done then
        opts.on_done(err, nil)
      end
      return
    end

    local files_written = type(data.filesWritten) == "table" and #data.filesWritten
      or (tonumber(data.filesWritten) or 0)
    local stage_changed = data.switchedToStage ~= nil
    local pulled = data.pulledSubmissionId ~= nil
    local count = type(data.updatedStages) == "table" and #data.updatedStages
      or (tonumber(data.updatedStages) or 0)

    local prev_stage = ui._state.stage_index
    M.reload_buffers()
    ui.update_status_cache(data)
    ui.refresh_status_cache({ force = true, cwd = opts.cwd })

    if stage_changed or pulled then
      refresh_desc_if_open(opts.cwd)
    end

    local details = {}
    if stage_changed then
      table.insert(details, "switched to Stage " .. tostring(data.switchedToStage))
    elseif
      data.latestActiveStage ~= nil
      and prev_stage ~= nil
      and tonumber(data.latestActiveStage) ~= tonumber(prev_stage)
    then
      table.insert(
        details,
        string.format("Stage %s is active on server (run :Hyperskill latest)", tostring(data.latestActiveStage))
      )
    end

    if pulled then
      local file_label = files_written == 1 and "1 file" or string.format("%d files", files_written)
      table.insert(
        details,
        string.format("pulled submission #%s (%s)", tostring(data.pulledSubmissionId), file_label)
      )
    end

    local base_msg = (data.message and data.message ~= "") and data.message
      or string.format("Synced project (%d stage(s) updated)", count)

    local extra = {}
    for _, d in ipairs(details) do
      if base_msg:lower():find(d:lower(), 1, true) == nil then
        table.insert(extra, d)
      end
    end

    local msg = #extra > 0 and (base_msg .. " — " .. table.concat(extra, "; ")) or base_msg
    cli.notify(msg, vim.log.levels.INFO)

    if opts.on_done then
      opts.on_done(nil, data)
    end
  end)
end

function M.doctor()
  vim.cmd("checkhealth hyperskill")
end

return M
