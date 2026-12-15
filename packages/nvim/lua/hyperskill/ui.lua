local cli = require("hyperskill.cli")
local config = require("hyperskill.config")

local M = {}

local NS = vim.api.nvim_create_namespace("hyperskill_ui")

---Optional mockable URL opener for headless unit tests.
---@type nil|fun(url: string): boolean
M._url_opener = nil

---Async-cached project status for lualine.
M._state = {
  in_project = false,
  project_dir = nil,
  project_title = nil,
  lesson_title = nil,
  stage_index = nil,
  stage_total = nil,
  stage_title = nil,
  latest_active_stage = nil,
  status = nil,
  completed = false,
  last_refresh_ms = 0,
  refreshing = false,
}

M._buffers = {
  desc = nil,
  check = nil,
  diff = nil,
  status = nil,
  submission = nil,
}

---@param fn nil|fun(url: string): boolean
function M.set_url_opener(fn)
  M._url_opener = fn
end

function M.reset_url_opener()
  M._url_opener = nil
end

function M.setup_highlights()
  local links = {
    HyperskillPass = { default = true, link = "DiagnosticOk" },
    HyperskillFail = { default = true, link = "DiagnosticError" },
    HyperskillWarn = { default = true, link = "DiagnosticWarn" },
    HyperskillInfo = { default = true, link = "DiagnosticInfo" },
    HyperskillMuted = { default = true, link = "Comment" },
    HyperskillHeader = { default = true, link = "Title" },
    HyperskillAdded = { default = true, link = "DiffAdd" },
    HyperskillDeleted = { default = true, link = "DiffDelete" },
    HyperskillModified = { default = true, link = "DiffChange" },
    HyperskillUnchanged = { default = true, link = "Comment" },
  }
  for name, spec in pairs(links) do
    vim.api.nvim_set_hl(0, name, spec)
  end
end

-- ============================================================================
-- URL Opening (Desktop + Android Termux)
-- ============================================================================

---Open a URL using Termux's `termux-open-url` when in Termux, or `vim.ui.open` elsewhere.
---@param url string
---@return boolean opened
function M.open_url(url)
  if not url or url == "" then
    return false
  end
  if M._url_opener then
    return M._url_opener(url) ~= false
  end

  -- Best-effort copy URL to system clipboard register if available.
  pcall(vim.fn.setreg, "+", url)

  if config.is_termux() then
    local open_cmd = (config.get().termux or {}).open_cmd or "termux-open-url"
    if vim.fn.executable(open_cmd) == 1 then
      local ok = pcall(vim.system, { open_cmd, url }, { detach = true })
      if ok then
        return true
      end
    end
    cli.notify("Open in browser: " .. url, vim.log.levels.INFO)
    return false
  end

  if type(vim.ui.open) == "function" then
    local ok = pcall(vim.ui.open, url)
    if ok then
      return true
    end
  end

  cli.notify("Open in browser: " .. url, vim.log.levels.INFO)
  return false
end

---Extract a URL from a Markdown or plain-text line around the cursor.
---@param line string
---@param col? integer 1-based column
---@return string|nil
function M.extract_url_from_line(line, col)
  if not line or line == "" then
    return nil
  end
  col = col or 1

  -- Prefer Markdown links `[label](https://...)` overlapping cursor.
  local pos = 1
  local first_url = nil
  while true do
    local s, e, url = line:find("%[[^%]]*%]%((https?://[^%s%)]+)%)", pos)
    if not s then
      break
    end
    if not first_url then
      first_url = url
    end
    if col >= s and col <= e then
      return url
    end
    pos = e + 1
  end

  -- Check bare URLs overlapping cursor.
  pos = 1
  while true do
    local s, e, url = line:find("(https?://[^%s%)%>\"'`]+)", pos)
    if not s then
      break
    end
    url = url:gsub("[.,;:]+$", "")
    if not first_url then
      first_url = url
    end
    if col >= s and col <= e then
      return url
    end
    pos = e + 1
  end

  return first_url
end

-- ============================================================================
-- Buffer & Responsive Window Helpers
-- ============================================================================

local function clamp(val, lo, hi)
  if hi < lo then
    return lo
  end
  return math.max(lo, math.min(hi, val))
end

---Create or reuse a named scratch buffer.
---@param key string
---@param buf_name string
---@param filetype string
---@return integer bufnr
local function get_or_create_scratch(key, buf_name, filetype)
  local existing = M._buffers[key]
  if existing and vim.api.nvim_buf_is_valid(existing) then
    vim.bo[existing].modifiable = true
    return existing
  end

  local bufnr = vim.api.nvim_create_buf(false, true)
  vim.bo[bufnr].buftype = "nofile"
  vim.bo[bufnr].bufhidden = "hide"
  vim.bo[bufnr].swapfile = false
  vim.bo[bufnr].filetype = filetype
  pcall(vim.api.nvim_buf_set_name, bufnr, buf_name)
  M._buffers[key] = bufnr
  return bufnr
end

local function set_scratch_lines(bufnr, lines, highlights)
  vim.bo[bufnr].modifiable = true
  vim.api.nvim_buf_set_lines(bufnr, 0, -1, false, lines)
  vim.api.nvim_buf_clear_namespace(bufnr, NS, 0, -1)
  if highlights then
    for _, hl in ipairs(highlights) do
      pcall(vim.api.nvim_buf_add_highlight, bufnr, NS, hl.group, hl.line, hl.col_start or 0, hl.col_end or -1)
    end
  end
  vim.bo[bufnr].modifiable = false
  vim.bo[bufnr].modified = false
end

local function find_win_for_buf(bufnr)
  for _, win in ipairs(vim.api.nvim_list_wins()) do
    if vim.api.nvim_win_is_valid(win) and vim.api.nvim_win_get_buf(win) == bufnr then
      return win
    end
  end
  return nil
end

---Open a scratch buffer in a responsive float window (tablet/Termux safe).
---@param bufnr integer
---@param title string
---@param opts? { width?: number, height?: number }
---@return integer win
local function open_float(bufnr, title, opts)
  opts = opts or {}
  local existing_win = find_win_for_buf(bufnr)
  if existing_win then
    vim.api.nvim_set_current_win(existing_win)
    return existing_win
  end

  local ui_cfg = config.get().ui or {}
  local cols = vim.o.columns
  local lines = vim.o.lines - vim.o.cmdheight - 1

  local width_ratio = opts.width or ui_cfg.width or 0.85
  local height_ratio = opts.height or ui_cfg.height or 0.85

  local width = clamp(math.floor(cols * width_ratio), math.min(24, cols - 2), math.max(24, cols - 4))
  local height = clamp(math.floor(lines * height_ratio), math.min(8, lines - 2), math.max(8, lines - 4))
  local row = math.max(0, math.floor((lines - height) / 2))
  local col = math.max(0, math.floor((cols - width) / 2))

  local win = vim.api.nvim_open_win(bufnr, true, {
    relative = "editor",
    width = width,
    height = height,
    row = row,
    col = col,
    style = "minimal",
    border = ui_cfg.border or "rounded",
    title = " " .. title .. " ",
    title_pos = "center",
  })

  vim.wo[win].wrap = true
  vim.wo[win].linebreak = true
  vim.wo[win].cursorline = true
  return win
end

---Open a scratch buffer in a responsive vertical split (auto-degrades to float on narrow Termux screens).
---@param bufnr integer
---@param title string
---@param layout? "vsplit"|"float"|"split"
---@return integer win
local function open_panel(bufnr, title, layout)
  local ui_cfg = config.get().ui or {}
  local effective_layout = layout or ui_cfg.desc_layout or "vsplit"

  local existing_win = find_win_for_buf(bufnr)
  if existing_win then
    vim.api.nvim_set_current_win(existing_win)
    return existing_win
  end

  -- Auto-switch to float on narrow/portrait tablet or Termux screens.
  if effective_layout == "vsplit" and vim.o.columns < 75 then
    return open_float(bufnr, title)
  end

  if effective_layout == "float" then
    return open_float(bufnr, title)
  end

  if effective_layout == "split" then
    local height = clamp(math.floor(vim.o.lines * 0.35), 8, 22)
    vim.cmd("botright " .. tostring(height) .. "split")
    local win = vim.api.nvim_get_current_win()
    vim.api.nvim_win_set_buf(win, bufnr)
    vim.wo[win].wrap = true
    vim.wo[win].linebreak = true
    vim.wo[win].number = false
    vim.wo[win].relativenumber = false
    return win
  end

  local target_width = clamp(
    math.floor(vim.o.columns * (ui_cfg.split_width or 0.42)),
    ui_cfg.min_split_cols or 42,
    ui_cfg.max_split_cols or 92
  )
  vim.cmd("botright vertical " .. tostring(target_width) .. "split")
  local win = vim.api.nvim_get_current_win()
  vim.api.nvim_win_set_buf(win, bufnr)
  vim.wo[win].wrap = true
  vim.wo[win].linebreak = true
  vim.wo[win].number = false
  vim.wo[win].relativenumber = false
  vim.wo[win].signcolumn = "no"
  return win
end

local function bind_close_key(bufnr)
  vim.keymap.set("n", "q", function()
    local win = find_win_for_buf(bufnr)
    if win and vim.api.nvim_win_is_valid(win) then
      pcall(vim.api.nvim_win_close, win, true)
    end
  end, { buffer = bufnr, silent = true, nowait = true, desc = "Close Hyperskill panel" })
end

-- ============================================================================
-- 1. Task Description Viewer
-- ============================================================================

local function strip_html_fallback(html)
  if not html or html == "" then
    return ""
  end
  local text = html
  text = text:gsub("<br%s*/?>", "\n")
  text = text:gsub("</p>", "\n\n")
  text = text:gsub("</div>", "\n")
  text = text:gsub("</li>", "\n")
  text = text:gsub("<li[^>]*>", "- ")
  text = text:gsub("<[^>]+>", "")
  text = text:gsub("&lt;", "<"):gsub("&gt;", ">"):gsub("&amp;", "&"):gsub("&quot;", '"'):gsub("&#39;", "'")
  return vim.trim(text)
end

local function stage_status_badge(status, completed)
  local st = tostring(status or ""):lower()
  if completed or st == "solved" or st == "correct" then
    return "✓ Solved", "HyperskillPass"
  elseif st == "failed" or st == "wrong" then
    return "✗ Failed", "HyperskillFail"
  end
  return "○ Unchecked", "HyperskillMuted"
end

---Render the Task Description viewer (Markdown split or float, responsive on tablets).
---@param desc_data table
---@param status_data? table
---@param opts? { layout?: "vsplit"|"float", on_next?: function, on_prev?: function, on_check?: function }
---@return integer bufnr, integer win
function M.show_description(desc_data, status_data, opts)
  opts = opts or {}
  M.setup_highlights()

  local bufnr = get_or_create_scratch("desc", "hyperskill://description", "markdown")
  local stage_idx = desc_data.stageIndex or (status_data and status_data.currentStage and status_data.currentStage.index) or M._state.stage_index or 1
  local stage_total = (status_data and status_data.currentStage and status_data.currentStage.total) or M._state.stage_total
  local progress = stage_total and string.format("[%d/%d]", stage_idx, stage_total) or string.format("[%d]", stage_idx)
  local title = desc_data.title or "Task Description"
  local badge, badge_hl = stage_status_badge(desc_data.status, desc_data.status == "Solved")

  local lines = {}
  local highlights = {}

  table.insert(lines, string.format("# Stage %s: %s", progress, title))
  table.insert(highlights, { line = 0, group = "HyperskillHeader" })

  local meta_parts = { "Status: " .. badge }
  if desc_data.stepId then
    table.insert(meta_parts, "Step #" .. tostring(desc_data.stepId))
  end
  if desc_data.stageId then
    table.insert(meta_parts, "Stage ID " .. tostring(desc_data.stageId))
  end
  table.insert(lines, table.concat(meta_parts, "  |  "))
  table.insert(highlights, { line = #lines - 1, group = badge_hl })

  if desc_data.feedbackLink and desc_data.feedbackLink ~= "" then
    table.insert(lines, string.format("Web: [Open on Hyperskill](%s)", desc_data.feedbackLink))
  end

  table.insert(lines, "")
  table.insert(lines, "---")
  table.insert(lines, "")

  local body = desc_data.markdown
  if not body or vim.trim(body) == "" then
    body = strip_html_fallback(desc_data.html or "")
  end
  if body == "" then
    body = "_No description available for this stage._"
  end

  for _, l in ipairs(vim.split(body, "\n", { plain = true })) do
    table.insert(lines, l)
  end

  if type(desc_data.topics) == "table" and #desc_data.topics > 0 then
    table.insert(lines, "")
    table.insert(lines, "---")
    table.insert(lines, "")
    table.insert(lines, "## Related Topics (`gx` to open)")
    table.insert(highlights, { line = #lines - 1, group = "HyperskillHeader" })
    table.insert(lines, "")
    for _, topic in ipairs(desc_data.topics) do
      local t_title = topic.title or ("Topic #" .. tostring(topic.id or "?"))
      if topic.url and topic.url ~= "" then
        table.insert(lines, string.format("- [%s](%s)", t_title, topic.url))
      else
        table.insert(lines, "- " .. t_title)
      end
    end
  end

  table.insert(lines, "")
  table.insert(lines, "---")
  table.insert(lines, "`q` close  •  `gx` open link  •  `]s`/`[s` next/prev stage  •  `c` check")
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  set_scratch_lines(bufnr, lines, highlights)

  local win = open_panel(bufnr, string.format("Hyperskill %s %s", progress, title), opts.layout)

  bind_close_key(bufnr)
  vim.keymap.set("n", "gx", function()
    local row, col = unpack(vim.api.nvim_win_get_cursor(0))
    local line = vim.api.nvim_buf_get_lines(bufnr, row - 1, row, false)[1] or ""
    local url = M.extract_url_from_line(line, col + 1)
    if url then
      M.open_url(url)
    else
      cli.notify("No URL found on current line", vim.log.levels.WARN)
    end
  end, { buffer = bufnr, silent = true, desc = "Open Hyperskill URL under cursor" })

  vim.keymap.set("n", "]s", function()
    if opts.on_next then
      opts.on_next()
    else
      require("hyperskill.actions").next()
    end
  end, { buffer = bufnr, silent = true, desc = "Next Hyperskill stage" })

  vim.keymap.set("n", "[s", function()
    if opts.on_prev then
      opts.on_prev()
    else
      require("hyperskill.actions").prev()
    end
  end, { buffer = bufnr, silent = true, desc = "Previous Hyperskill stage" })

  vim.keymap.set("n", "c", function()
    if opts.on_check then
      opts.on_check()
    else
      require("hyperskill.actions").check()
    end
  end, { buffer = bufnr, silent = true, desc = "Check current Hyperskill stage" })

  return bufnr, win
end

-- ============================================================================
-- 2. Check / Test Results Panel & Compilation Quickfix Parser
-- ============================================================================

local function resolve_error_path(raw_path, project_root)
  if not raw_path or raw_path == "" then
    return nil
  end
  local cleaned = raw_path:gsub("^file:///", ""):gsub("^file://", "")
  cleaned = vim.trim(cleaned)
  -- Already absolute (POSIX `/...` or Windows `C:\...` / `C:/...`).
  if cleaned:sub(1, 1) == "/" or cleaned:match("^%a:[/\\]") then
    return cleaned
  end
  if project_root and project_root ~= "" then
    local joined = project_root .. "/" .. cleaned
    if vim.fn.filereadable(joined) == 1 then
      return joined
    end
    -- Try inside `<lesson>/task/<path>` if `lesson_title` is cached.
    if M._state.lesson_title then
      local task_joined = project_root .. "/" .. M._state.lesson_title .. "/task/" .. cleaned
      if vim.fn.filereadable(task_joined) == 1 then
        return task_joined
      end
    end
    return joined
  end
  return cleaned
end

---Parse multi-language compilation/runtime error locations into Neovim quickfix items.
---@param result table
---@param project_root? string
---@return table[] qf_items
function M.parse_quickfix_items(result, project_root)
  local chunks = {}
  if type(result.message) == "string" then
    table.insert(chunks, result.message)
  end
  if type(result.details) == "string" then
    table.insert(chunks, result.details)
  elseif type(result.details) == "table" then
    for _, v in ipairs(result.details) do
      table.insert(chunks, tostring(v))
    end
  end
  if type(result.testResults) == "table" then
    for _, tr in ipairs(result.testResults) do
      if type(tr) == "table" then
        if tr.message then
          table.insert(chunks, tostring(tr.message))
        end
        if tr.details then
          table.insert(chunks, tostring(tr.details))
        end
        if tr.stacktrace then
          table.insert(chunks, tostring(tr.stacktrace))
        end
      end
    end
  end

  local combined = table.concat(chunks, "\n")
  local items = {}
  local seen = {}

  local function add_item(file, lnum, col, text, err_type)
    local line_num = tonumber(lnum)
    if not file or not line_num or line_num < 1 then
      return
    end
    -- Ignore URLs like https://...
    if file:match("^https?://") then
      return
    end
    local resolved = resolve_error_path(file, project_root)
    if not resolved then
      return
    end
    local col_num = tonumber(col) or 1
    local msg = vim.trim(text or "Compilation error")
    local key = string.format("%s:%d:%d:%s", resolved, line_num, col_num, msg)
    if seen[key] then
      return
    end
    seen[key] = true
    table.insert(items, {
      filename = resolved,
      lnum = line_num,
      col = col_num,
      text = msg,
      type = err_type or "E",
    })
  end

  local lines = vim.split(combined, "\n", { plain = true })
  for idx, line in ipairs(lines) do
    local matched = false

    -- 1. Rust: `--> src/main.rs:42:10`
    local rs_file, rs_line, rs_col = line:match("%-%->%s+([^:%s]+):(%d+):(%d+)")
    if rs_file then
      local prev = lines[idx - 1] or "Rust compiler error"
      add_item(rs_file, rs_line, rs_col, prev, "E")
      matched = true
    end

    -- 2. Python traceback: `File "/path/file.py", line 42`
    if not matched then
      local py_file, py_line = line:match('File "([^"]+)", line (%d+)')
      if py_file then
        local next_line = lines[idx + 2] or lines[idx + 1] or "Python error"
        add_item(py_file, py_line, 1, next_line, "E")
        matched = true
      end
    end

    -- 3. Kotlin: `e: file:///path/Main.kt:42:10 Message` or `e: /path/Main.kt: (42, 10): Message`
    if not matched then
      local kt_file, kt_line, kt_col, kt_msg = line:match("^%s*[ew]:%s*(.-):%s*%((%d+),%s*(%d+)%):?%s*(.*)$")
      if kt_file then
        add_item(kt_file, kt_line, kt_col, kt_msg, line:match("^%s*w:") and "W" or "E")
        matched = true
      end
    end

    -- 4. TypeScript / MSBuild: `src/app.ts(42,10): error TS1234: ...`
    if not matched then
      local ts_file, ts_line, ts_col, ts_msg = line:match("^%s*([^%(%s]+%.%w+)%((%d+),(%d+)%):%s*(.+)$")
      if ts_file then
        add_item(ts_file, ts_line, ts_col, ts_msg, "E")
        matched = true
      end
    end

    -- 5. Windows/POSIX `file:line:col: message` (javac, kotlinc, gcc, clang, go, eslint)
    if not matched then
      local f, l, c, msg = line:match("^%s*[ew]?:?%s*(%a:[^:]+%.%w+):(%d+):(%d+):?%s*(.+)$")
      if not f then
        f, l, c, msg = line:match("^%s*[ew]?:?%s*([^:%s]+%.%w+):(%d+):(%d+):?%s*(.+)$")
      end
      if f then
        local kind = msg:lower():find("warning", 1, true) and "W" or "E"
        add_item(f, l, c, msg, kind)
        matched = true
      end
    end

    -- 6. Windows/POSIX `file:line: message` (javac without column, go test)
    if not matched then
      local f, l, msg = line:match("^%s*(%a:[^:]+%.%w+):(%d+):%s*(.+)$")
      if not f then
        f, l, msg = line:match("^%s*([^:%s]+%.%w+):(%d+):%s*(.+)$")
      end
      if f then
        local kind = msg:lower():find("warning", 1, true) and "W" or "E"
        add_item(f, l, 1, msg, kind)
      end
    end
  end

  return items
end

---Render Check / Test Results panel and populate quickfix list on compilation errors.
---@param result table
---@param project_root? string
---@param opts? { open_qf?: boolean }
---@return integer bufnr, integer win, table[] qf_items
function M.show_check_result(result, project_root, opts)
  opts = opts or {}
  M.setup_highlights()

  local bufnr = get_or_create_scratch("check", "hyperskill://check-results", "hyperskill-check")
  local passed = result.passed == true or tostring(result.status or ""):lower() == "solved"

  local qf_items = {}
  if not passed then
    qf_items = M.parse_quickfix_items(result, project_root)
    if #qf_items > 0 then
      vim.fn.setqflist({}, " ", {
        title = "Hyperskill Check Errors",
        items = qf_items,
      })
    end
  end

  local lines = {}
  local highlights = {}

  local is_error = tostring(result.status or ""):lower() == "error"
  local is_rejected_pass = result.submissionRejected == true and result.localPassed == true
  local banner = passed and "✓ CHECK PASSED"
    or (is_rejected_pass and "⚠ LOCAL CHECK PASSED (SUBMISSION REJECTED)" or (is_error and "✗ CHECK ERROR" or "✗ CHECK FAILED"))
  local banner_hl = passed and "HyperskillPass" or (is_rejected_pass and "HyperskillWarn" or "HyperskillFail")
  table.insert(lines, banner .. "  (" .. tostring(result.status or (passed and "Solved" or "Failed")) .. ")")
  table.insert(highlights, { line = 0, group = banner_hl })

  local meta = {}
  if type(result.durationMs) == "number" then
    table.insert(meta, string.format("Duration: %.2fs", result.durationMs / 1000))
  end
  if result.submitted and not result.submissionRejected then
    table.insert(meta, "Submitted" .. (result.submissionId and (" (#" .. tostring(result.submissionId) .. ")") or ""))
  elseif result.submissionRejected then
    table.insert(
      meta,
      "Submission rejected" .. (result.submissionId and (" (#" .. tostring(result.submissionId) .. ")") or "")
    )
  else
    table.insert(meta, "Local check (not submitted)")
  end
  if #meta > 0 then
    table.insert(lines, table.concat(meta, "  •  "))
    table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })
  end

  if result.submissionRejected and result.submissionRejectionReason and tostring(result.submissionRejectionReason) ~= "" then
    table.insert(lines, "Rejection: " .. tostring(result.submissionRejectionReason))
    table.insert(highlights, { line = #lines - 1, group = "HyperskillWarn" })
  end

  if #qf_items > 0 then
    table.insert(
      lines,
      string.format("Quickfix populated with %d error location(s) — press `f` or `:copen` to jump", #qf_items)
    )
    table.insert(highlights, { line = #lines - 1, group = "HyperskillWarn" })
  end

  table.insert(lines, string.rep("─", 56))
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  if result.message and tostring(result.message) ~= "" then
    for _, l in ipairs(vim.split(tostring(result.message), "\n", { plain = true })) do
      table.insert(lines, l)
    end
  end

  if type(result.testResults) == "table" and #result.testResults > 0 then
    table.insert(lines, "")
    table.insert(lines, "Test Cases:")
    table.insert(highlights, { line = #lines - 1, group = "HyperskillHeader" })
    for _, tr in ipairs(result.testResults) do
      if type(tr) == "table" then
        local ok_case = tr.passed == true or tostring(tr.status or ""):lower() == "passed"
        local icon = ok_case and "  ✓ " or "  ✗ "
        table.insert(lines, icon .. tostring(tr.name or "test"))
        table.insert(highlights, { line = #lines - 1, group = ok_case and "HyperskillPass" or "HyperskillFail" })
        if not ok_case and tr.message and tr.message ~= "" then
          for _, ml in ipairs(vim.split(tostring(tr.message), "\n", { plain = true })) do
            table.insert(lines, "      " .. ml)
          end
        end
      else
        table.insert(lines, "  • " .. tostring(tr))
      end
    end
  end

  if result.details and tostring(result.details) ~= "" then
    table.insert(lines, "")
    table.insert(lines, "Details:")
    table.insert(highlights, { line = #lines - 1, group = "HyperskillHeader" })
    local det_str = type(result.details) == "table" and table.concat(result.details, "\n") or tostring(result.details)
    for _, l in ipairs(vim.split(det_str, "\n", { plain = true })) do
      table.insert(lines, l)
    end
  end

  table.insert(lines, "")
  table.insert(lines, "Keymaps: `q` close  •  `f` open quickfix list  •  `c` re-run check")
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  set_scratch_lines(bufnr, lines, highlights)

  local win = open_panel(bufnr, passed and "Hyperskill: Passed" or "Hyperskill: Failed", "split")
  bind_close_key(bufnr)

  vim.keymap.set("n", "f", function()
    vim.cmd("copen")
  end, { buffer = bufnr, silent = true, desc = "Open Quickfix list" })

  vim.keymap.set("n", "c", function()
    require("hyperskill.actions").check()
  end, { buffer = bufnr, silent = true, desc = "Re-run Hyperskill check" })

  if opts.open_qf and #qf_items > 0 then
    vim.cmd("copen")
  end

  return bufnr, win, qf_items
end

-- ============================================================================
-- 3. Multi-File Union History Diff & Restore Viewer (Fixes IntelliJ Bugs B & C)
-- ============================================================================

local STATUS_HL = {
  DELETED = "HyperskillDeleted",
  ADDED = "HyperskillAdded",
  MODIFIED = "HyperskillModified",
  UNCHANGED = "HyperskillUnchanged",
}

---Open a side-by-side `vimdiff` tabpage comparing a historical snapshot entry vs disk.
---Works even for `[DELETED]` files (snapshot on left, empty scratch on right) and `[ADDED]` files!
---@param diff_data table
---@param file_entry table
---@param opts? { project_root?: string, lesson_title?: string, on_restore_file?: fun(path: string), on_restore_all?: fun() }
---@return { tabpage: integer, left_buf: integer, right_buf: integer, left_win: integer, right_win: integer }
function M.open_file_vimdiff(diff_data, file_entry, opts)
  opts = opts or {}
  local short = diff_data.shortHash or (diff_data.commitHash and diff_data.commitHash:sub(1, 7)) or "snapshot"
  local rel_path = tostring(file_entry.path or "unknown")
  local status = tostring(file_entry.status or "UNCHANGED"):upper()
  local ft = vim.filetype.match({ filename = rel_path }) or ""

  vim.cmd("tabnew")
  local tabpage = vim.api.nvim_get_current_tabpage()
  local left_win = vim.api.nvim_get_current_win()

  -- Left pane: Historical snapshot content
  local left_buf = vim.api.nvim_create_buf(false, true)
  vim.bo[left_buf].buftype = "nofile"
  vim.bo[left_buf].bufhidden = "wipe"
  vim.bo[left_buf].swapfile = false
  if ft ~= "" then
    vim.bo[left_buf].filetype = ft
  end

  local snap_label = status == "ADDED"
      and string.format("hyperskill://snapshot/%s/%s [ABSENT IN COMMIT]", short, rel_path)
    or string.format("hyperskill://snapshot/%s/%s", short, rel_path)
  pcall(vim.api.nvim_buf_set_name, left_buf, snap_label)

  local snap_content = file_entry.snapshotContent
  local snap_lines = snap_content and vim.split(snap_content, "\n", { plain = true }) or {}
  vim.api.nvim_buf_set_lines(left_buf, 0, -1, false, snap_lines)
  vim.bo[left_buf].modifiable = false
  vim.api.nvim_win_set_buf(left_win, left_buf)

  -- Right pane: Current disk content (real file if present, or clear [DELETED ON DISK] scratch buffer)
  vim.cmd("rightbelow vsplit")
  local right_win = vim.api.nvim_get_current_win()
  local right_buf

  local disk_abs = nil
  if opts.project_root and opts.lesson_title then
    local candidate = opts.project_root .. "/" .. opts.lesson_title .. "/task/" .. rel_path
    if vim.fn.filereadable(candidate) == 1 then
      disk_abs = candidate
    end
  end

  if status ~= "DELETED" and disk_abs then
    right_buf = vim.fn.bufadd(disk_abs)
    vim.fn.bufload(right_buf)
    vim.api.nvim_win_set_buf(right_win, right_buf)
  else
    right_buf = vim.api.nvim_create_buf(false, true)
    vim.bo[right_buf].buftype = "nofile"
    vim.bo[right_buf].bufhidden = "wipe"
    vim.bo[right_buf].swapfile = false
    if ft ~= "" then
      vim.bo[right_buf].filetype = ft
    end
    local disk_label = status == "DELETED"
        and string.format("hyperskill://disk/%s [DELETED ON DISK - press r to restore]", rel_path)
      or string.format("hyperskill://disk/%s", rel_path)
    pcall(vim.api.nvim_buf_set_name, right_buf, disk_label)
    local disk_content = file_entry.diskContent
    local disk_lines = disk_content and vim.split(disk_content, "\n", { plain = true }) or {}
    vim.api.nvim_buf_set_lines(right_buf, 0, -1, false, disk_lines)
    vim.bo[right_buf].modifiable = false
    vim.api.nvim_win_set_buf(right_win, right_buf)
  end

  -- Activate diff mode on both panes
  vim.api.nvim_set_current_win(left_win)
  vim.cmd("diffthis")
  vim.api.nvim_set_current_win(right_win)
  vim.cmd("diffthis")

  local function bind_diff_keys(buf)
    vim.keymap.set("n", "q", function()
      pcall(vim.cmd, "tabclose")
    end, { buffer = buf, silent = true, nowait = true, desc = "Close Hyperskill diff tab" })

    vim.keymap.set("n", "r", function()
      if opts.on_restore_file then
        opts.on_restore_file(rel_path)
      end
    end, { buffer = buf, silent = true, desc = "Restore this file from snapshot" })

    vim.keymap.set("n", "R", function()
      if opts.on_restore_all then
        opts.on_restore_all()
      end
    end, { buffer = buf, silent = true, desc = "Restore entire snapshot" })
  end

  bind_diff_keys(left_buf)
  if right_buf ~= left_buf and vim.bo[right_buf].buftype == "nofile" then
    bind_diff_keys(right_buf)
  end

  return {
    tabpage = tabpage,
    left_buf = left_buf,
    right_buf = right_buf,
    left_win = left_win,
    right_win = right_win,
  }
end

---Show inline unified diff for a single file in a floating window.
---@param diff_data table
---@param file_entry table
---@return integer bufnr, integer win
function M.show_unified_diff(diff_data, file_entry)
  local short = diff_data.shortHash or (diff_data.commitHash and diff_data.commitHash:sub(1, 7)) or "snapshot"
  local rel_path = tostring(file_entry.path or "file")
  local bufnr = vim.api.nvim_create_buf(false, true)
  vim.bo[bufnr].buftype = "nofile"
  vim.bo[bufnr].bufhidden = "wipe"
  vim.bo[bufnr].swapfile = false
  vim.bo[bufnr].filetype = "diff"

  local text = file_entry.unifiedDiff
  if not text or text == "" then
    local st = tostring(file_entry.status or "UNCHANGED"):upper()
    if st == "DELETED" then
      local out = { "--- snapshot/" .. rel_path, "+++ /dev/null (DELETED on disk)" }
      for _, l in ipairs(vim.split(file_entry.snapshotContent or "", "\n", { plain = true })) do
        table.insert(out, "-" .. l)
      end
      text = table.concat(out, "\n")
    elseif st == "ADDED" then
      local out = { "--- /dev/null (absent in commit)", "+++ disk/" .. rel_path }
      for _, l in ipairs(vim.split(file_entry.diskContent or "", "\n", { plain = true })) do
        table.insert(out, "+" .. l)
      end
      text = table.concat(out, "\n")
    else
      text = "# No differences for " .. rel_path .. " (" .. st .. ")"
    end
  end

  set_scratch_lines(bufnr, vim.split(text, "\n", { plain = true }))
  local win = open_float(bufnr, string.format("Unified Diff %s — %s", short, rel_path))
  vim.keymap.set("n", "q", function()
    if vim.api.nvim_win_is_valid(win) then
      pcall(vim.api.nvim_win_close, win, true)
    end
  end, { buffer = bufnr, silent = true, nowait = true })
  return bufnr, win
end

---Render the interactive Multi-File Union History Diff & Restore viewer.
---@param diff_data table
---@param opts? { project_root?: string, lesson_title?: string, on_restore_file?: fun(path: string), on_restore_all?: fun(), on_pick_files?: fun() }
---@return integer bufnr, integer win, table<integer, table> line_map
function M.show_diff_summary(diff_data, opts)
  opts = opts or {}
  M.setup_highlights()

  local bufnr = get_or_create_scratch("diff", "hyperskill://history-diff", "hyperskill-diff")
  local short = diff_data.shortHash or (diff_data.commitHash and diff_data.commitHash:sub(1, 7)) or "???????"
  local summary = diff_data.summary or {}
  local files = diff_data.files or {}

  local lines = {}
  local highlights = {}
  local line_to_file = {}

  table.insert(lines, string.format("Snapshot Union Diff — Commit %s", short))
  table.insert(highlights, { line = 0, group = "HyperskillHeader" })

  if diff_data.message and diff_data.message ~= "" then
    table.insert(lines, "Message: " .. tostring(diff_data.message))
  end

  local added = summary.added or 0
  local modified = summary.modified or 0
  local deleted = summary.deleted or 0
  local unchanged = summary.unchanged or 0
  table.insert(
    lines,
    string.format("Summary: +%d added   ~%d modified   -%d deleted   =%d unchanged", added, modified, deleted, unchanged)
  )
  table.insert(highlights, {
    line = #lines - 1,
    group = deleted > 0 and "HyperskillDeleted" or (modified > 0 and "HyperskillModified" or "HyperskillPass"),
  })

  if added == 0 and modified == 0 and deleted == 0 then
    table.insert(lines, "Workspace matches this snapshot completely.")
    table.insert(highlights, { line = #lines - 1, group = "HyperskillPass" })
  end

  table.insert(lines, string.rep("─", 64))
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  for _, f in ipairs(files) do
    local st = tostring(f.status or "UNCHANGED"):upper()
    local badge = string.format("[%s]", st)
    local row_text = string.format("  %-11s  %s", badge, tostring(f.path or ""))
    table.insert(lines, row_text)
    local line_idx = #lines -- 1-based line number
    line_to_file[line_idx] = f
    table.insert(highlights, {
      line = line_idx - 1,
      col_start = 2,
      col_end = 2 + #badge,
      group = STATUS_HL[st] or "HyperskillInfo",
    })
  end

  table.insert(lines, "")
  table.insert(lines, string.rep("─", 64))
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })
  table.insert(lines, "Keys: <CR>/d vimdiff  •  u unified diff  •  r restore file  •  R restore ALL  •  p picker  •  q close")
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  set_scratch_lines(bufnr, lines, highlights)

  local win = open_float(bufnr, "Hyperskill Union Diff (" .. short .. ")")
  bind_close_key(bufnr)

  -- Position cursor on the first file row for immediate <CR> / r action.
  local first_file_line = nil
  for lnum, _ in pairs(line_to_file) do
    if not first_file_line or lnum < first_file_line then
      first_file_line = lnum
    end
  end
  if first_file_line then
    pcall(vim.api.nvim_win_set_cursor, win, { first_file_line, 2 })
  end

  local function current_file()
    local row = vim.api.nvim_win_get_cursor(0)[1]
    return line_to_file[row]
  end

  local function open_current_vimdiff()
    local entry = current_file()
    if not entry then
      cli.notify("Place cursor on a file line to open vimdiff", vim.log.levels.WARN)
      return
    end
    M.open_file_vimdiff(diff_data, entry, opts)
  end

  vim.keymap.set("n", "<CR>", open_current_vimdiff, { buffer = bufnr, silent = true, desc = "Open side-by-side vimdiff" })
  vim.keymap.set("n", "d", open_current_vimdiff, { buffer = bufnr, silent = true, desc = "Open side-by-side vimdiff" })

  vim.keymap.set("n", "u", function()
    local entry = current_file()
    if not entry then
      cli.notify("Place cursor on a file line to view unified diff", vim.log.levels.WARN)
      return
    end
    M.show_unified_diff(diff_data, entry)
  end, { buffer = bufnr, silent = true, desc = "Show unified diff for file" })

  vim.keymap.set("n", "r", function()
    local entry = current_file()
    if not entry then
      cli.notify("Place cursor on a file line to restore it", vim.log.levels.WARN)
      return
    end
    if opts.on_restore_file then
      opts.on_restore_file(entry.path)
    end
  end, { buffer = bufnr, silent = true, desc = "Restore file under cursor from commit" })

  vim.keymap.set("n", "R", function()
    if opts.on_restore_all then
      opts.on_restore_all()
    end
  end, { buffer = bufnr, silent = true, desc = "Restore entire snapshot from commit" })

  vim.keymap.set("n", "p", function()
    if opts.on_pick_files then
      opts.on_pick_files()
    end
  end, { buffer = bufnr, silent = true, desc = "Open diff files picker" })

  return bufnr, win, line_to_file
end

-- ============================================================================
-- 4. Submissions & Status Viewers
-- ============================================================================

local function guess_fence_lang(path)
  local ext = tostring(path or ""):match("%.([%w_]+)$")
  if not ext then
    return ""
  end
  local map = {
    java = "java",
    kt = "kotlin",
    kts = "kotlin",
    py = "python",
    js = "javascript",
    ts = "typescript",
    go = "go",
    rs = "rust",
    sh = "bash",
    cpp = "cpp",
    c = "c",
    cs = "csharp",
    php = "php",
    sql = "sql",
    html = "html",
    css = "css",
    yaml = "yaml",
    yml = "yaml",
    json = "json",
  }
  return map[ext:lower()] or ext:lower()
end

---Render a past Hyperskill submission with its code files.
---@param submission table
---@param opts? { on_pull?: fun(submission: table) }
---@return integer bufnr, integer win
function M.show_submission(submission, opts)
  opts = opts or {}
  M.setup_highlights()
  local bufnr = get_or_create_scratch("submission", "hyperskill://submission", "markdown")

  local lines = {
    string.format("# Submission #%s", tostring(submission.id or "?")),
    "",
    string.format("- **Status**: %s", tostring(submission.status or "unknown")),
    string.format("- **Time**: %s", tostring(submission.time or "")),
    string.format("- **Score**: %s", tostring(submission.score or "")),
  }
  local highlights = {
    { line = 0, group = "HyperskillHeader" },
  }

  local fb = type(submission.feedback) == "table" and submission.feedback.message or submission.feedback
  if fb and tostring(fb) ~= "" then
    table.insert(lines, string.format("- **Feedback**: %s", tostring(fb)))
  end

  table.insert(lines, "")
  table.insert(lines, "Keys: `p` pull / apply this submission to workspace  •  `q` close")
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  if type(submission.files) == "table" and #submission.files > 0 then
    table.insert(lines, "")
    table.insert(lines, "---")
    for _, f in ipairs(submission.files) do
      local fname = tostring(f.name or f.path or "file")
      table.insert(lines, "")
      table.insert(lines, "## `" .. fname .. "`")
      table.insert(lines, "")
      table.insert(lines, "```" .. guess_fence_lang(fname))
      for _, l in ipairs(vim.split(tostring(f.text or f.content or ""), "\n", { plain = true })) do
        table.insert(lines, l)
      end
      table.insert(lines, "```")
    end
  end

  table.insert(lines, "")
  table.insert(lines, "---")
  table.insert(lines, "`p` pull / apply to workspace (with backup)  •  `q` close")
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  set_scratch_lines(bufnr, lines, highlights)
  local win = open_float(bufnr, "Hyperskill Submission #" .. tostring(submission.id or "?"))
  bind_close_key(bufnr)

  vim.keymap.set("n", "p", function()
    if submission.id == nil then
      cli.notify("Submission ID is missing; cannot pull submission.", vim.log.levels.WARN)
      return
    end
    local fcount = type(submission.files) == "table" and #submission.files or 0
    local scope = fcount > 0
        and string.format("submission #%s (%d file(s))", tostring(submission.id), fcount)
      or string.format("submission #%s", tostring(submission.id))
    vim.ui.select({
      "Yes — Pull and apply " .. scope .. " to workspace",
      "No — Cancel",
    }, {
      prompt = "Confirm pull submission (saves a backup commit before updating files):",
    }, function(choice)
      if choice and choice:sub(1, 3) == "Yes" then
        if opts.on_pull then
          opts.on_pull(submission)
        else
          require("hyperskill.actions").pull_submission({ submission_id = submission.id })
        end
      end
    end)
  end, {
    buffer = bufnr,
    silent = true,
    nowait = true,
    desc = "Pull / apply this submission to workspace",
  })

  return bufnr, win
end

---Alias for the Submission Code Viewer.
M.open_submission_viewer = M.show_submission

---Render the current project status floating summary.
---@param status_data table
---@return integer bufnr, integer win
function M.show_status(status_data)
  M.setup_highlights()
  local bufnr = get_or_create_scratch("status", "hyperskill://status", "markdown")

  local st = status_data.currentStage or {}
  local badge, badge_hl = stage_status_badge(st.status, st.completed)

  local lines = {}
  local highlights = {}

  table.insert(lines, "# " .. tostring(status_data.projectTitle or "Hyperskill Project"))
  table.insert(highlights, { line = 0, group = "HyperskillHeader" })
  table.insert(lines, "")
  table.insert(lines, string.format("- **Project ID**: %s", tostring(status_data.projectId or "?")))
  table.insert(lines, string.format("- **Language**: %s", tostring(status_data.language or "unknown")))
  table.insert(lines, string.format("- **Directory**: `%s`", tostring(status_data.projectDir or "")))
  table.insert(
    lines,
    string.format(
      "- **Stage**: [%s/%s] %s (%s)",
      tostring(st.index or "?"),
      tostring(st.total or "?"),
      tostring(st.title or ""),
      badge
    )
  )
  table.insert(highlights, { line = #lines - 1, group = badge_hl })

  if status_data.latestActiveStage and tonumber(status_data.latestActiveStage) then
    local latest = tonumber(status_data.latestActiveStage)
    local curr = tonumber(st.index)
    if curr and latest ~= curr then
      table.insert(
        lines,
        string.format("- **Latest Active Stage**: Stage %d (run `:Hyperskill latest` to jump)", latest)
      )
      table.insert(highlights, { line = #lines - 1, group = "HyperskillInfo" })
    else
      table.insert(lines, string.format("- **Latest Active Stage**: Stage %d", latest))
    end
  end

  if status_data.storageCommit and status_data.storageCommit ~= "" then
    table.insert(lines, string.format("- **Storage HEAD**: `%s`", tostring(status_data.storageCommit):sub(1, 12)))
  end

  if type(status_data.files) == "table" and #status_data.files > 0 then
    table.insert(lines, "")
    table.insert(lines, "## Stage Files")
    table.insert(highlights, { line = #lines - 1, group = "HyperskillHeader" })
    table.insert(lines, "")
    for _, f in ipairs(status_data.files) do
      local flags = {}
      table.insert(flags, f.visible and "visible" or "hidden")
      if f.learnerCreated then
        table.insert(flags, "learner")
      end
      if f.exists == false then
        table.insert(flags, "MISSING")
      end
      local row = string.format("- `%s` (%s)", tostring(f.path or ""), table.concat(flags, ", "))
      table.insert(lines, row)
      if f.exists == false then
        table.insert(highlights, { line = #lines - 1, group = "HyperskillFail" })
      end
    end
  end

  table.insert(lines, "")
  table.insert(lines, "`q` close")
  table.insert(highlights, { line = #lines - 1, group = "HyperskillMuted" })

  set_scratch_lines(bufnr, lines, highlights)
  local win = open_float(bufnr, "Hyperskill Project Status")
  bind_close_key(bufnr)
  return bufnr, win
end

-- ============================================================================
-- 5. Lualine Component (Async-Cached Status)
-- ============================================================================

---Update internal cached status from a `status`, `switch`, `check`, or `open` response.
---@param payload table
function M.update_status_cache(payload)
  if type(payload) ~= "table" then
    return
  end
  M._state.in_project = true
  if payload.projectDir then
    M._state.project_dir = payload.projectDir
  end
  if payload.projectTitle then
    M._state.project_title = payload.projectTitle
  elseif payload.title and payload.toStage == nil then
    M._state.project_title = payload.title
  end
  if payload.lessonTitle then
    M._state.lesson_title = payload.lessonTitle
  end
  if type(payload.currentStage) == "table" then
    M._state.stage_index = payload.currentStage.index
    M._state.stage_total = payload.currentStage.total
    M._state.stage_title = payload.currentStage.title
    M._state.status = payload.currentStage.status
    M._state.completed = payload.currentStage.completed == true
      or tostring(payload.currentStage.status or ""):lower() == "solved"
  else
    if payload.toStage then
      M._state.stage_index = payload.toStage
      if payload.title then
        M._state.stage_title = payload.title
      end
    elseif payload.switchedToStage then
      M._state.stage_index = payload.switchedToStage
    elseif type(payload.currentStage) == "number" then
      M._state.stage_index = payload.currentStage
    end
    if payload.totalStages then
      M._state.stage_total = payload.totalStages
    end
    if payload.passed ~= nil then
      M._state.completed = payload.passed == true
      M._state.status = payload.status or (payload.passed and "Solved" or "Failed")
    end
  end
  if payload.latestActiveStage ~= nil then
    M._state.latest_active_stage = payload.latestActiveStage
  end
  M._state.last_refresh_ms = (vim.uv or vim.loop).now()
end

function M.clear_status_cache()
  M._state.in_project = false
  M._state.project_dir = nil
  M._state.project_title = nil
  M._state.lesson_title = nil
  M._state.stage_index = nil
  M._state.stage_total = nil
  M._state.stage_title = nil
  M._state.latest_active_stage = nil
  M._state.status = nil
  M._state.completed = false
end

---Refresh lualine cache asynchronously (throttled & non-blocking).
---@param opts? { force?: boolean, cwd?: string }
function M.refresh_status_cache(opts)
  opts = opts or {}
  local root = opts.cwd or cli.find_project_root()
  if not root then
    M.clear_status_cache()
    return
  end

  local now = (vim.uv or vim.loop).now()
  if not opts.force and M._state.refreshing then
    return
  end
  if not opts.force and M._state.project_dir == root and (now - M._state.last_refresh_ms) < 5000 then
    return
  end

  M._state.refreshing = true
  cli.status({ cwd = root, silent = true }, function(err, data)
    M._state.refreshing = false
    if not err and data then
      M.update_status_cache(data)
    end
  end)
end

---Pure formatting helper for lualine (easy to test headlessly).
---@param state table
---@param opts? { icon?: string, icons?: boolean, show_project?: boolean }
---@return string
function M.format_lualine(state, opts)
  opts = opts or {}
  if not state or not state.in_project then
    return ""
  end

  local use_icons = opts.icons ~= false
  local prefix = opts.icon or (use_icons and "󰑴" or "HS")

  local stage_part = ""
  if state.stage_index and state.stage_total then
    stage_part = string.format("Stage %d/%d", state.stage_index, state.stage_total)
  elseif state.stage_index then
    stage_part = string.format("Stage %d", state.stage_index)
  else
    stage_part = "Project"
  end

  local st = tostring(state.status or ""):lower()
  local status_icon
  if state.completed or st == "solved" or st == "correct" then
    status_icon = use_icons and "✓" or "[OK]"
  elseif st == "failed" or st == "wrong" then
    status_icon = use_icons and "✗" or "[FAIL]"
  else
    status_icon = use_icons and "○" or "[ ]"
  end

  if opts.show_project and state.project_title and state.project_title ~= "" then
    return string.format("%s %s %s %s", prefix, state.project_title, stage_part, status_icon)
  end
  return string.format("%s %s %s", prefix, stage_part, status_icon)
end

---Return a ready-to-use `lualine.nvim` component specification.
---@param opts? { icon?: string, icons?: boolean, show_project?: boolean }
---@return table
function M.lualine(opts)
  opts = opts or {}
  return {
    function()
      return M.format_lualine(M._state, opts)
    end,
    cond = function()
      return M._state.in_project == true
    end,
    color = function()
      local st = tostring(M._state.status or ""):lower()
      if M._state.completed or st == "solved" or st == "correct" then
        return "HyperskillPass"
      elseif st == "failed" or st == "wrong" then
        return "HyperskillFail"
      end
      return "HyperskillInfo"
    end,
  }
end

return M
