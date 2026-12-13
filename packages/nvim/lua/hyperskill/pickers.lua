local config = require("hyperskill.config")

local M = {}

local LOAD_MORE_SENTINEL = "__HYPERSKILL_LOAD_MORE__"
local RESTORE_ALL_SENTINEL = "__HYPERSKILL_RESTORE_ALL__"

M.LOAD_MORE_SENTINEL = LOAD_MORE_SENTINEL
M.RESTORE_ALL_SENTINEL = RESTORE_ALL_SENTINEL

---Detect the active picker backend based on config and installed plugins.
---@return "snacks"|"telescope"|"fzf-lua"|"select"
function M.detect_backend()
  local pref = (config.get().picker or "auto"):lower()
  if pref == "select" then
    return "select"
  end

  local function has_snacks()
    local ok, snacks = pcall(require, "snacks")
    return ok and type(snacks) == "table" and type(snacks.picker) == "table"
      and (type(snacks.picker.pick) == "function" or getmetatable(snacks.picker) ~= nil)
  end

  local function has_telescope()
    local ok = pcall(require, "telescope.pickers")
    return ok
  end

  local function has_fzf()
    local ok = pcall(require, "fzf-lua")
    return ok
  end

  if pref == "snacks" then
    return has_snacks() and "snacks" or "select"
  elseif pref == "telescope" then
    return has_telescope() and "telescope" or "select"
  elseif pref == "fzf-lua" or pref == "fzf" then
    return has_fzf() and "fzf-lua" or "select"
  end

  if has_snacks() then
    return "snacks"
  end
  if has_telescope() then
    return "telescope"
  end
  if has_fzf() then
    return "fzf-lua"
  end
  return "select"
end

---@class HyperskillPickSpec
---@field title string
---@field items table[]
---@field format_item fun(item: any): string
---@field on_select fun(item: any)
---@field preview_fn? fun(item: any): string|string[]|nil

local function pick_with_select(spec)
  vim.ui.select(spec.items, {
    prompt = spec.title,
    format_item = spec.format_item,
  }, function(choice)
    if choice ~= nil then
      spec.on_select(choice)
    end
  end)
end

local function pick_with_snacks(spec)
  local ok, snacks = pcall(require, "snacks")
  if not ok or not snacks or not snacks.picker then
    pick_with_select(spec)
    return
  end

  local picker_items = {}
  for idx, item in ipairs(spec.items) do
    local text = spec.format_item(item)
    local preview_text = nil
    if spec.preview_fn then
      local raw = spec.preview_fn(item)
      if type(raw) == "table" then
        preview_text = table.concat(raw, "\n")
      elseif type(raw) == "string" then
        preview_text = raw
      end
    end
    table.insert(picker_items, {
      idx = idx,
      text = text,
      value = item,
      preview = preview_text and { text = preview_text } or nil,
    })
  end

  local pick_opts = {
    title = spec.title,
    items = picker_items,
    format = function(entry)
      return { { entry.text } }
    end,
    preview = spec.preview_fn and "preview" or "none",
    confirm = function(picker, entry)
      picker:close()
      if entry and entry.value ~= nil then
        vim.schedule(function()
          spec.on_select(entry.value)
        end)
      end
    end,
  }

  local ran = pcall(function()
    if type(snacks.picker.pick) == "function" then
      snacks.picker.pick(pick_opts)
    else
      snacks.picker(pick_opts)
    end
  end)

  if not ran then
    pick_with_select(spec)
  end
end

local function pick_with_telescope(spec)
  local ok_pickers, pickers = pcall(require, "telescope.pickers")
  local ok_finders, finders = pcall(require, "telescope.finders")
  local ok_conf, conf_mod = pcall(require, "telescope.config")
  local ok_actions, t_actions = pcall(require, "telescope.actions")
  local ok_state, action_state = pcall(require, "telescope.actions.state")
  if not (ok_pickers and ok_finders and ok_conf and ok_actions and ok_state) then
    pick_with_select(spec)
    return
  end

  local previewer = nil
  if spec.preview_fn then
    local ok_prev, previewers = pcall(require, "telescope.previewers")
    if ok_prev then
      previewer = previewers.new_buffer_previewer({
        title = "Preview",
        define_preview = function(self, entry)
          local content = spec.preview_fn(entry.value)
          local lines
          if type(content) == "table" then
            lines = content
          elseif type(content) == "string" then
            lines = vim.split(content, "\n", { plain = true })
          else
            lines = { "(no preview)" }
          end
          vim.api.nvim_buf_set_lines(self.state.bufnr, 0, -1, false, lines)
        end,
      })
    end
  end

  pickers
    .new({}, {
      prompt_title = spec.title,
      finder = finders.new_table({
        results = spec.items,
        entry_maker = function(item)
          local display = spec.format_item(item)
          return {
            value = item,
            display = display,
            ordinal = display,
          }
        end,
      }),
      sorter = conf_mod.values.generic_sorter({}),
      previewer = previewer,
      attach_mappings = function(prompt_bufnr)
        t_actions.select_default:replace(function()
          t_actions.close(prompt_bufnr)
          local selection = action_state.get_selected_entry()
          if selection and selection.value ~= nil then
            spec.on_select(selection.value)
          end
        end)
        return true
      end,
    })
    :find()
end

local function pick_with_fzf(spec)
  local ok, fzf = pcall(require, "fzf-lua")
  if not ok or type(fzf.fzf_exec) ~= "function" then
    pick_with_select(spec)
    return
  end

  local labels = {}
  local index_map = {}
  for idx, item in ipairs(spec.items) do
    local label = string.format("%d\t%s", idx, spec.format_item(item))
    table.insert(labels, label)
    index_map[idx] = item
  end

  fzf.fzf_exec(labels, {
    prompt = spec.title .. "> ",
    fzf_opts = {
      ["--delimiter"] = "\t",
      ["--with-nth"] = "2..",
    },
    actions = {
      ["default"] = function(selected)
        if not selected or #selected == 0 then
          return
        end
        local idx_str = selected[1]:match("^(%d+)\t")
        local idx = tonumber(idx_str)
        if idx and index_map[idx] ~= nil then
          spec.on_select(index_map[idx])
        end
      end,
    },
  })
end

---Open a picker using the best available backend (Snacks -> Telescope -> fzf-lua -> vim.ui.select).
---@param spec HyperskillPickSpec
function M.pick(spec)
  if not spec.items or #spec.items == 0 then
    vim.notify("No items to display for " .. (spec.title or "picker"), vim.log.levels.INFO, {
      title = config.get().notify_title or "Hyperskill",
    })
    return
  end

  local backend = M.detect_backend()
  if backend == "snacks" then
    pick_with_snacks(spec)
  elseif backend == "telescope" then
    pick_with_telescope(spec)
  elseif backend == "fzf-lua" then
    pick_with_fzf(spec)
  else
    pick_with_select(spec)
  end
end

-- ============================================================================
-- Specialized Hyperskill Pickers
-- ============================================================================

---Format a stage row for display in pickers.
---@param stage table
---@param current_idx? integer
---@param total? integer
---@return string
function M.format_stage(stage, current_idx, total)
  local icon = "[ ]"
  local st = tostring(stage.status or ""):lower()
  if stage.completed or st == "solved" or st == "correct" then
    icon = "[✓]"
  elseif st == "failed" or st == "wrong" then
    icon = "[✗]"
  end
  local active = (current_idx and stage.index == current_idx) and "*" or " "
  local progress = total and string.format("%d/%d", stage.index or 0, total) or tostring(stage.index or 0)
  return string.format("%s %s Stage %s: %s", active, icon, progress, stage.title or stage.dirName or "Untitled")
end

---Stage switcher picker (`stages` CLI payload).
---@param stages_data table
---@param on_select fun(stage: table)
function M.stages(stages_data, on_select)
  local list = (stages_data and stages_data.stages) or {}
  local current_idx = stages_data and stages_data.currentStageIndex or nil
  local total = #list

  M.pick({
    title = "Hyperskill Stages",
    items = list,
    format_item = function(stage)
      return M.format_stage(stage, current_idx, total)
    end,
    on_select = on_select,
  })
end

---Format a single history commit item (or the Load More pagination sentinel).
---@param item table
---@return string
function M.format_history_item(item)
  if item._kind == LOAD_MORE_SENTINEL then
    return string.format("── Load more commits... (currently loaded: %d) ──", item.total_loaded or 0)
  end
  local short = item.shortHash or (item.hash and item.hash:sub(1, 7)) or "???????"
  local time_str = item.isoTime or ""
  if time_str == "" and type(item.timestamp) == "number" then
    local ts_sec = item.timestamp > 1e12 and math.floor(item.timestamp / 1000) or item.timestamp
    time_str = os.date("%Y-%m-%d %H:%M", ts_sec)
  else
    time_str = time_str:gsub("T", " "):sub(1, 16)
  end
  local merge_tag = item.isMerge and " [MERGE]" or ""
  local files_tag = item.fileCount and string.format(" (%df)", item.fileCount) or ""
  local msg = item.message and item.message ~= "" and item.message or "(no commit message)"
  return string.format("%s  %s%s%s  %s", short, time_str, merge_tag, files_tag, msg)
end

---Paginated History browser supporting unbounded DAG loading via `nextCursor`.
---@param history_state { ref?: string, commits: table[], nextCursor?: string, totalLoaded?: integer }
---@param opts { on_select_commit: fun(commit: table), on_load_more?: fun(cursor: string) }
function M.history(history_state, opts)
  local commits = (history_state and history_state.commits) or {}
  local items = {}
  for _, c in ipairs(commits) do
    table.insert(items, c)
  end

  local next_cursor = history_state and history_state.nextCursor
  if next_cursor and next_cursor ~= "" and opts.on_load_more then
    table.insert(items, {
      _kind = LOAD_MORE_SENTINEL,
      cursor = next_cursor,
      total_loaded = history_state.totalLoaded or #commits,
    })
  end

  local ref_label = (history_state and history_state.ref) and (" [" .. history_state.ref .. "]") or ""
  M.pick({
    title = "Hyperskill History" .. ref_label,
    items = items,
    format_item = M.format_history_item,
    preview_fn = function(item)
      if item._kind == LOAD_MORE_SENTINEL then
        return "Select to fetch the next page of commits from storage_v3 using cursor: " .. tostring(item.cursor)
      end
      local lines = {
        "Commit:  " .. tostring(item.hash or item.shortHash or ""),
        "Time:    " .. tostring(item.isoTime or item.timestamp or ""),
        "Files:   " .. tostring(item.fileCount or "?"),
        "Merge:   " .. tostring(item.isMerge == true),
      }
      if type(item.parents) == "table" and #item.parents > 0 then
        table.insert(lines, "Parents: " .. table.concat(item.parents, ", "))
      end
      table.insert(lines, "")
      table.insert(lines, tostring(item.message or "(no message)"))
      return lines
    end,
    on_select = function(item)
      if item._kind == LOAD_MORE_SENTINEL then
        if opts.on_load_more then
          opts.on_load_more(item.cursor)
        end
        return
      end
      if opts.on_select_commit then
        opts.on_select_commit(item)
      end
    end,
  })
end

---Format a file entry from `diff` union output.
---@param file table
---@return string
function M.format_diff_file(file)
  if file._kind == RESTORE_ALL_SENTINEL then
    return "[RESTORE ALL] Restore entire snapshot (" .. tostring(file.count or 0) .. " files)"
  end
  local status = tostring(file.status or "UNCHANGED"):upper()
  local badge = string.format("[%-9s]", status)
  return badge .. " " .. tostring(file.path or "")
end

---Union Diff files picker (`DELETED`, `ADDED`, `MODIFIED`, `UNCHANGED`).
---@param diff_data table
---@param on_select fun(file: table)
---@param opts? { include_restore_all?: boolean }
function M.diff_files(diff_data, on_select, opts)
  opts = opts or {}
  local files = (diff_data and diff_data.files) or {}
  local items = {}

  if opts.include_restore_all and #files > 0 then
    table.insert(items, {
      _kind = RESTORE_ALL_SENTINEL,
      count = #files,
    })
  end

  for _, f in ipairs(files) do
    table.insert(items, f)
  end

  local short = (diff_data and (diff_data.shortHash or (diff_data.commitHash and diff_data.commitHash:sub(1, 7)))) or ""
  local summary = (diff_data and diff_data.summary) or {}
  local title = string.format(
    "Diff %s (+%d ~%d -%d =%d)",
    short,
    summary.added or 0,
    summary.modified or 0,
    summary.deleted or 0,
    summary.unchanged or 0
  )

  M.pick({
    title = title,
    items = items,
    format_item = M.format_diff_file,
    preview_fn = function(entry)
      if entry._kind == RESTORE_ALL_SENTINEL then
        return "Restore all files from commit " .. short .. " to disk (creates a safe non-destructive restore commit)."
      end
      if entry.unifiedDiff and entry.unifiedDiff ~= "" then
        return entry.unifiedDiff
      end
      local st = tostring(entry.status or ""):upper()
      if st == "DELETED" then
        return "--- Snapshot content (currently DELETED on disk) ---\n\n" .. tostring(entry.snapshotContent or "")
      elseif st == "ADDED" then
        return "+++ Workspace content (ADDED after this commit) +++\n\n" .. tostring(entry.diskContent or "")
      end
      return tostring(entry.snapshotContent or entry.diskContent or "(empty file)")
    end,
    on_select = on_select,
  })
end

---Format a past submission entry.
---@param sub table
---@return string
function M.format_submission(sub)
  local st = tostring(sub.status or "unknown"):lower()
  local icon = "[…]"
  if st == "correct" or st == "solved" then
    icon = "[✓]"
  elseif st == "wrong" or st == "failed" or st == "rejected" then
    icon = "[✗]"
  end
  local time_str = tostring(sub.time or ""):gsub("T", " "):sub(1, 16)
  local score_str = sub.score ~= nil and (" score=" .. tostring(sub.score)) or ""
  local fcount = type(sub.files) == "table" and string.format(" (%df)", #sub.files) or ""
  return string.format("%s #%s  %s%s%s", icon, tostring(sub.id or "?"), time_str, score_str, fcount)
end

---Submissions browser picker.
---@param submissions_data table
---@param on_select fun(submission: table)
function M.submissions(submissions_data, on_select)
  local list = (submissions_data and submissions_data.submissions) or {}
  local step_label = (submissions_data and submissions_data.stepId)
      and (" (step " .. tostring(submissions_data.stepId) .. ")")
    or ""

  M.pick({
    title = "Hyperskill Submissions" .. step_label,
    items = list,
    format_item = M.format_submission,
    preview_fn = function(sub)
      local lines = {
        "Submission #" .. tostring(sub.id or "?"),
        "Status:   " .. tostring(sub.status or "unknown"),
        "Time:     " .. tostring(sub.time or ""),
        "Score:    " .. tostring(sub.score or ""),
        "",
      }
      local fb = type(sub.feedback) == "table" and sub.feedback.message or sub.feedback
      if fb and tostring(fb) ~= "" then
        table.insert(lines, "Feedback: " .. tostring(fb))
        table.insert(lines, "")
      end
      if type(sub.files) == "table" then
        for _, f in ipairs(sub.files) do
          table.insert(lines, "--- " .. tostring(f.name or f.path or "file") .. " ---")
          local text = tostring(f.text or f.content or "")
          for _, l in ipairs(vim.split(text, "\n", { plain = true })) do
            table.insert(lines, l)
          end
        end
      end
      return lines
    end,
    on_select = on_select,
  })
end

return M
