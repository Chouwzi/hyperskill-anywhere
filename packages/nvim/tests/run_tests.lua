-- Headless Neovim test suite for hyperskill.nvim
-- Run with: nvim --headless -u NONE -l packages/nvim/tests/run_tests.lua

local script_path = debug.getinfo(1, "S").source:sub(2)
local tests_dir = vim.fs.dirname(script_path)
local plugin_root = vim.fs.dirname(tests_dir)
vim.opt.rtp:prepend(plugin_root)

local passed = 0
local failed = 0
local failures = {}

local function assert_true(cond, msg)
  if not cond then
    error(msg or "Assertion failed: expected truthy value", 2)
  end
end

local function assert_eq(actual, expected, msg)
  if actual ~= expected then
    error(
      string.format("%s\n  expected: %s\n  actual:   %s", msg or "Assertion failed", vim.inspect(expected), vim.inspect(actual)),
      2
    )
  end
end

local function assert_contains(haystack, needle, msg)
  local s = tostring(haystack or "")
  if s:find(needle, 1, true) == nil then
    error(
      string.format("%s\n  expected substring: %q\n  in: %s", msg or "Substring assertion failed", needle, s),
      2
    )
  end
end

local function wait_for(predicate, timeout_ms)
  local ok = vim.wait(timeout_ms or 2000, predicate, 10)
  assert_true(ok, "Timed out waiting for async callback")
end

local function flush_scheduled()
  local flushed = false
  vim.schedule(function()
    flushed = true
  end)
  wait_for(function() return flushed end)
end

local function test(name, fn)
  local ok, err = pcall(fn)
  if ok then
    passed = passed + 1
    io.write(string.format("  [PASS] %s\n", name))
  else
    failed = failed + 1
    table.insert(failures, { name = name, err = tostring(err) })
    io.write(string.format("  [FAIL] %s\n         %s\n", name, tostring(err)))
  end
end

---Helper: build a JSON CLI runner that records commands and returns canned responses.
local function make_mock_runner(handler)
  local calls = {}
  local runner = function(cmd, sys_opts, on_exit)
    table.insert(calls, { cmd = cmd, opts = sys_opts })
    local res = handler(cmd, #calls)
    local stdout
    if type(res) == "table" and res._raw_stdout ~= nil then
      stdout = res._raw_stdout
    else
      stdout = vim.json.encode(res)
    end
    on_exit({
      code = (type(res) == "table" and res._exit_code) or 0,
      stdout = stdout,
      stderr = (type(res) == "table" and res._stderr) or "",
    })
    return { kill = function() end }
  end
  return runner, calls
end

---Helper: find index of a value in an array.
local function has_arg(cmd, arg)
  for _, v in ipairs(cmd) do
    if v == arg then
      return true
    end
  end
  return false
end

---Helper: get flag value following `flag` in argv.
local function flag_val(cmd, flag)
  for i = 1, #cmd - 1 do
    if cmd[i] == flag then
      return cmd[i + 1]
    end
  end
  return nil
end

io.write("Running hyperskill.nvim headless test suite...\n")

-- ============================================================================
-- 1. Module Loading, Entrypoints & Command Completion
-- ============================================================================

local config, cli, pickers, ui, actions, health, hyperskill

test("all Lua modules load without syntax or runtime errors", function()
  config = require("hyperskill.config")
  cli = require("hyperskill.cli")
  pickers = require("hyperskill.pickers")
  ui = require("hyperskill.ui")
  actions = require("hyperskill.actions")
  health = require("hyperskill.health")
  hyperskill = require("hyperskill")

  assert_eq(type(config.setup), "function")
  assert_eq(type(cli.run), "function")
  assert_eq(type(pickers.pick), "function")
  assert_eq(type(ui.show_description), "function")
  assert_eq(type(actions.login), "function")
  assert_eq(type(health.check), "function")
  assert_eq(type(hyperskill.setup), "function")

  -- Source plugin/hyperskill.lua
  vim.cmd("source " .. vim.fn.fnameescape(plugin_root .. "/plugin/hyperskill.lua"))
  assert_eq(vim.fn.exists(":Hyperskill"), 2, ":Hyperskill command should be registered")

  -- Verify lazy.lua evaluates cleanly to a LazyVim spec list
  local spec = dofile(plugin_root .. "/lazy.lua")
  assert_eq(type(spec), "table")
  assert_eq(#spec, 3, "lazy.lua should export main, which-key, and lualine specs")
  assert_eq(spec[1][1], "Chouwzi/hyperskill-anywhere")
  assert_eq(spec[1].name, "hyperskill.nvim")
  assert_eq(type(spec[1].init), "function")
  assert_eq(spec[2][1], "folke/which-key.nvim")
  assert_eq(spec[2].optional, true)
  assert_eq(spec[3][1], "nvim-lualine/lualine.nvim")
  assert_eq(spec[3].optional, true)
end)

test("setup registers default <leader>h keymaps without collisions and command completion covers all 21 subcommands", function()
  hyperskill.setup({ picker = "select" })
  local all_subs = hyperskill.complete("", "Hyperskill ")
  assert_eq(#all_subs, 21, "Should complete all 21 subcommands")

  local expected_subs = {
    "login", "logout", "whoami", "open", "status", "desc", "stages",
    "switch", "next", "prev", "latest", "check", "submit", "submissions",
    "pull-submission", "pull", "history", "diff", "restore", "sync", "doctor",
  }
  for _, sub in ipairs(expected_subs) do
    assert_true(vim.tbl_contains(all_subs, sub), "Missing subcommand completion: " .. sub)
  end

  local strategies = hyperskill.complete("", "Hyperskill switch 3 --strategy ")
  assert_eq(#strategies, 3)
  assert_true(vim.tbl_contains(strategies, "keep"))
  assert_true(vim.tbl_contains(strategies, "replace"))
  assert_true(vim.tbl_contains(strategies, "merge"))

  -- New subcommand & flag completions
  local switch_first = hyperskill.complete("", "Hyperskill switch ")
  assert_true(vim.tbl_contains(switch_first, "latest"), "switch should complete 'latest'")
  assert_true(vim.tbl_contains(switch_first, "--strategy"), "switch should complete '--strategy'")
  local switch_lat = hyperskill.complete("lat", "Hyperskill switch lat")
  assert_eq(#switch_lat, 1)
  assert_eq(switch_lat[1], "latest")

  local latest_flags = hyperskill.complete("", "Hyperskill latest ")
  assert_true(vim.tbl_contains(latest_flags, "--strategy"), "latest should complete '--strategy'")
  local latest_strat = hyperskill.complete("", "Hyperskill latest --strategy ")
  assert_eq(#latest_strat, 3)

  local pull_sub_flags = hyperskill.complete("", "Hyperskill pull-submission ")
  assert_true(vim.tbl_contains(pull_sub_flags, "--stage"))
  assert_true(vim.tbl_contains(pull_sub_flags, "--solved-only"))

  local pull_alias_flags = hyperskill.complete("", "Hyperskill pull ")
  assert_true(vim.tbl_contains(pull_alias_flags, "--stage"))
  assert_true(vim.tbl_contains(pull_alias_flags, "--solved-only"))

  local sync_flags = hyperskill.complete("--", "Hyperskill sync --")
  assert_true(vim.tbl_contains(sync_flags, "--pull-submissions"))
  assert_true(vim.tbl_contains(sync_flags, "--latest"))

  local open_flags = hyperskill.complete("--", "Hyperskill open 125 --")
  assert_true(vim.tbl_contains(open_flags, "--no-submissions"))

  -- Verify keymaps exist and have no collisions across init.lua and lazy.lua
  local maps = vim.api.nvim_get_keymap("n")
  local found_desc = false
  local found_hist = false
  local found_latest = false
  local found_pull = false
  for _, m in ipairs(maps) do
    if m.desc == "Hyperskill: Task description" then
      found_desc = true
    elseif m.desc == "Hyperskill: History / Diff / Restore" then
      found_hist = true
    elseif m.desc == "Hyperskill: Jump to latest active stage" then
      found_latest = true
    elseif m.desc == "Hyperskill: Pull latest submission" then
      found_pull = true
    end
  end
  assert_true(found_desc, "Expected <leader>hd keymap")
  assert_true(found_hist, "Expected <leader>hh keymap")
  assert_true(found_latest, "Expected <leader>hL keymap")
  assert_true(found_pull, "Expected <leader>hP keymap")

  local lazy_spec = dofile(plugin_root .. "/lazy.lua")
  local seen_lazy_keys = {}
  for _, k in ipairs(lazy_spec[1].keys) do
    assert_true(not seen_lazy_keys[k[1]], "Duplicate keymap in lazy.lua: " .. tostring(k[1]))
    seen_lazy_keys[k[1]] = k[2]
  end
  assert_eq(seen_lazy_keys["<leader>hL"], "<cmd>Hyperskill latest<cr>")
  assert_eq(seen_lazy_keys["<leader>hP"], "<cmd>Hyperskill pull-submission<cr>")
end)

-- ============================================================================
-- 2. Project Root Detection & JSON Envelope Decoding
-- ============================================================================

local temp_root = vim.fn.tempname() .. "_hs_project"
vim.fn.mkdir(temp_root .. "/Battleship/task/src/battleship", "p")
vim.fn.writefile({ "type: hyperskill", "title: Battleship with Java" }, temp_root .. "/course-info.yaml")

test("find_project_root walks upward to course-info.yaml", function()
  local found = cli.find_project_root(temp_root .. "/Battleship/task/src/battleship")
  assert_eq(vim.fs.normalize(found), vim.fs.normalize(temp_root))

  local missing = cli.find_project_root(vim.fs.dirname(temp_root))
  -- Only assert if parent doesn't happen to contain course-info.yaml
  if missing then
    assert_true(vim.fs.normalize(missing) ~= vim.fs.normalize(temp_root))
  end
end)

test("decode_response sanitizes vim.NIL and handles error envelopes cleanly", function()
  local err, data = cli.decode_response('{"ok":true,"data":{"nextCursor":null,"items":[1,2]}}', "", 0)
  assert_eq(err, nil)
  assert_eq(data.nextCursor, nil, "JSON null must become Lua nil, not vim.NIL")
  assert_eq(#data.items, 2)

  local err2, data2 = cli.decode_response('{"ok":false,"error":{"code":"AUTH_REQUIRED","message":"Please login"}}', "", 1)
  assert_eq(data2, nil)
  assert_eq(err2.code, "AUTH_REQUIRED")
  assert_eq(err2.message, "Please login")

  local err3, data3 = cli.decode_response("not valid json", "boom", 1)
  assert_eq(data3, nil)
  assert_eq(err3.code, "INVALID_JSON")
end)

-- Shared notification capture for action tests
local notifications = {}
cli.set_notifier(function(msg, level)
  table.insert(notifications, { msg = msg, level = level })
end)

local function clear_notifications()
  notifications = {}
end

-- ============================================================================
-- 3. Mocked CLI Action Tests
-- ============================================================================

test("status action updates lualine cache and renders status panel", function()
  clear_notifications()
  local runner, calls = make_mock_runner(function()
    return {
      ok = true,
      data = {
        projectDir = temp_root,
        projectTitle = "Battleship with Java",
        projectId = 125,
        language = "Java",
        lessonTitle = "Battleship with Java",
        currentStage = {
          index = 6,
          total = 6,
          id = 668,
          stepId = 10597,
          title = "Add multiplayer option",
          status = "Solved",
          completed = true,
        },
        files = {
          { path = "src/battleship/Main.java", visible = true, learnerCreated = false, exists = true },
          { path = "src/battleship/Board.java", visible = true, learnerCreated = true, exists = true },
          { path = "test/Tests.java", visible = false, learnerCreated = false, exists = true },
        },
        storageCommit = "0b7759c8a22f1b381b1e7e3b8355115199b67d40",
      },
    }
  end)
  cli.set_runner(runner)

  local done = false
  actions.status({
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.projectId, 125)
      done = true
    end,
  })
  wait_for(function() return done end)

  assert_eq(#calls, 1)
  assert_true(has_arg(calls[1].cmd, "status"))
  assert_true(has_arg(calls[1].cmd, "--json"))
  assert_eq(flag_val(calls[1].cmd, "--cwd"), temp_root)

  assert_eq(ui._state.in_project, true)
  assert_eq(ui._state.stage_index, 6)
  assert_eq(ui._state.stage_total, 6)
  assert_eq(ui._state.completed, true)

  local buf = ui._buffers.status
  assert_true(buf and vim.api.nvim_buf_is_valid(buf))
  local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
  assert_contains(text, "Battleship with Java")
  assert_contains(text, "src/battleship/Board.java")
  assert_contains(text, "0b7759c8a22f")
end)

test("desc action renders Markdown stage header, topics, and extracts clickable URLs", function()
  local runner = make_mock_runner(function()
    return {
      ok = true,
      data = {
        stageIndex = 6,
        stageId = 668,
        stepId = 10597,
        title = "Add multiplayer option",
        status = "Solved",
        html = "<p>Build PvP</p>",
        markdown = "## Description\n\nAdd a second player board.\n",
        feedbackLink = "https://hyperskill.org/projects/125/stages/668/implement#comment",
        topics = {
          { id = 3511, title = "Multidimensional array", url = "https://hyperskill.org/learn/step/3511" },
        },
      },
    }
  end)
  cli.set_runner(runner)

  local done = false
  actions.desc({
    cwd = temp_root,
    layout = "float",
    on_done = function(err)
      assert_eq(err, nil)
      done = true
    end,
  })
  wait_for(function() return done end)

  local buf = ui._buffers.desc
  local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
  assert_contains(text, "# Stage [6/6]: Add multiplayer option")
  assert_contains(text, "Add a second player board.")
  assert_contains(text, "[Multidimensional array](https://hyperskill.org/learn/step/3511)")

  -- Verify URL extractor + opener
  local extracted = ui.extract_url_from_line("- [Multidimensional array](https://hyperskill.org/learn/step/3511)", 10)
  assert_eq(extracted, "https://hyperskill.org/learn/step/3511")

  local opened_urls = {}
  ui.set_url_opener(function(u)
    table.insert(opened_urls, u)
    return true
  end)
  assert_true(ui.open_url(extracted))
  assert_eq(opened_urls[1], "https://hyperskill.org/learn/step/3511")
  ui.reset_url_opener()
end)

test("stages picker and lossless switch preserve project_title and notify on resolved conflicts", function()
  clear_notifications()
  -- Seed cached project title to confirm switch payload never clobbers it with stage title
  ui.update_status_cache({
    projectDir = temp_root,
    projectTitle = "Battleship with Java",
    currentStage = { index = 6, total = 6, title = "Add multiplayer option", status = "Solved", completed = true },
  })

  local runner, calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "stages") then
      return {
        ok = true,
        data = {
          currentStageIndex = 6,
          stages = {
            { index = 1, id = 663, stepId = 10592, title = "Create the field", status = "Solved", completed = true, dirName = "Create the field" },
            { index = 5, id = 667, stepId = 10596, title = "Friend or foe", status = "Failed", completed = false, dirName = "Friend or foe" },
            { index = 6, id = 668, stepId = 10597, title = "Add multiplayer option", status = "Unchecked", completed = false, dirName = "Add multiplayer option" },
          },
        },
      }
    elseif has_arg(cmd, "switch") then
      return {
        ok = true,
        data = {
          fromStage = 6,
          toStage = 5,
          title = "Friend or foe",
          filesUpdated = { "test/Tests.java" },
          filesPreserved = { "src/battleship/Main.java", "src/battleship/Board.java" },
          conflicts = { "src/battleship/Main.java" },
        },
      }
    elseif has_arg(cmd, "status") then
      return {
        ok = true,
        data = {
          projectDir = temp_root,
          projectTitle = "Battleship with Java",
          currentStage = { index = 5, total = 6, title = "Friend or foe", status = "Failed", completed = false },
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner)

  -- Verify stage row formatting
  local row1 = pickers.format_stage({ index = 1, title = "Create the field", status = "Solved", completed = true }, 6, 6)
  assert_contains(row1, "[✓]")
  local row2 = pickers.format_stage({ index = 5, title = "Friend or foe", status = "Failed", completed = false }, 6, 6)
  assert_contains(row2, "[✗]")
  local row3 = pickers.format_stage({ index = 6, title = "Add multiplayer", status = "Unchecked", completed = false }, 6, 6)
  assert_contains(row3, "* [ ] Stage 6/6")

  -- Direct switch with resolved conflicts completes immediately, calls on_done, preserves project_title, and warns
  local direct_done = false
  actions.switch(5, {
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.toStage, 5)
      assert_eq(#data.conflicts, 1)
      direct_done = true
    end,
  })
  wait_for(function() return direct_done end)

  -- Verify project_title was NOT clobbered by stage title "Friend or foe"
  assert_eq(ui._state.project_title, "Battleship with Java")
  assert_eq(ui._state.stage_index, 5)
  assert_eq(ui._state.stage_title, "Friend or foe")

  -- Verify exactly 1 switch call (no redundant no-op retry) and clear conflict warning
  local switch_count = 0
  for _, c in ipairs(calls) do
    if has_arg(c.cmd, "switch") then
      switch_count = switch_count + 1
    end
  end
  assert_eq(switch_count, 1, "Should not issue a redundant no-op switch retry")

  local found_conflict_warn = false
  for _, n in ipairs(notifications) do
    if n.msg:find("Switched Stage 6 -> Stage 5", 1, true)
      and n.msg:find("1 conflict(s) resolved with 'keep'", 1, true)
      and n.msg:find(":Hyperskill history", 1, true)
    then
      found_conflict_warn = true
      assert_eq(n.level, vim.log.levels.WARN)
    end
  end
  assert_true(found_conflict_warn, "Expected WARN notification describing resolved conflicts and :Hyperskill history")

  -- Also verify stages picker dispatches switch cleanly
  local orig_select = vim.ui.select
  vim.ui.select = function(items, _, on_choice)
    on_choice(items[2]) -- stage 5
  end
  actions.stages({ cwd = temp_root })
  wait_for(function()
    local cnt = 0
    for _, c in ipairs(calls) do
      if has_arg(c.cmd, "switch") then
        cnt = cnt + 1
      end
    end
    return cnt >= 2
  end)
  vim.ui.select = orig_select
end)

test("check action handles passed runs and populates quickfix on multi-language compilation errors", function()
  -- Part A: Passing check
  local runner_pass = make_mock_runner(function(cmd)
    if has_arg(cmd, "check") then
      return {
        ok = true,
        data = {
          passed = true,
          status = "Solved",
          message = "Congratulations!",
          details = "",
          testResults = { { name = "BattleshipTest.start", passed = true } },
          durationMs = 1850,
          submitted = true,
          submissionId = 445566,
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner_pass)

  vim.fn.setqflist({}, "r")
  local done_pass = false
  actions.check({
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.passed, true)
      done_pass = true
    end,
  })
  wait_for(function() return done_pass end)

  local check_text = table.concat(vim.api.nvim_buf_get_lines(ui._buffers.check, 0, -1, false), "\n")
  assert_contains(check_text, "✓ CHECK PASSED")
  assert_contains(check_text, "Submitted (#445566)")
  assert_eq(#vim.fn.getqflist(), 0, "Passing check should not add quickfix errors")

  -- Part B: Failed check with compilation errors across Java, Kotlin, Rust, Python
  local compile_stderr = table.concat({
    "src/battleship/Main.java:14:22: error: ';' expected",
    "e: src/App.kt: (8, 5): Unresolved reference: foo",
    "error[E0425]: cannot find value `x` in this scope",
    " --> src/main.rs:21:9",
    '  File "task/main.py", line 33, in <module>',
    "    print(bad_var)",
    "NameError: name 'bad_var' is not defined",
  }, "\n")

  local runner_fail = make_mock_runner(function(cmd)
    if has_arg(cmd, "check") then
      return {
        ok = true,
        data = {
          passed = false,
          status = "Failed",
          message = "Compilation failed",
          details = compile_stderr,
          testResults = {},
          durationMs = 920,
          submitted = false,
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner_fail)

  local done_fail = false
  actions.check({
    cwd = temp_root,
    no_submit = true,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.passed, false)
      done_fail = true
    end,
  })
  wait_for(function() return done_fail end)

  local qf = vim.fn.getqflist()
  assert_eq(#qf, 4, "Should parse all 4 compiler error locations into quickfix list")
  assert_eq(qf[1].lnum, 14)
  assert_eq(qf[1].col, 22)
  assert_contains(qf[1].text, "';' expected")
  assert_eq(qf[2].lnum, 8)
  assert_eq(qf[2].col, 5)
  assert_eq(qf[3].lnum, 21)
  assert_eq(qf[3].col, 9)
  assert_eq(qf[4].lnum, 33)

  local fail_text = table.concat(vim.api.nvim_buf_get_lines(ui._buffers.check, 0, -1, false), "\n")
  assert_contains(fail_text, "✗ CHECK FAILED")
  assert_contains(fail_text, "Quickfix populated with 4 error location(s)")
end)

test("history action supports unbounded cursor pagination ('Load more commits...')", function()
  local runner, calls = make_mock_runner(function(cmd)
    local cursor = flag_val(cmd, "--cursor")
    if not cursor then
      return {
        ok = true,
        data = {
          ref = "stage_668",
          totalLoaded = 2,
          nextCursor = "cursor_page_2",
          commits = {
            { hash = "aaa11110000", shortHash = "aaa1111", timestamp = 1796717000000, isoTime = "2026-12-13T19:20:00Z", message = "Auto-save 2", isMerge = false, parents = { "bbb22220000" }, fileCount = 11 },
            { hash = "bbb22220000", shortHash = "bbb2222", timestamp = 1796716500000, isoTime = "2026-12-13T19:15:00Z", message = "Merge from stage 5", isMerge = true, parents = { "ccc33330000", "ddd44440000" }, fileCount = 11 },
          },
        },
      }
    end
    return {
      ok = true,
      data = {
        ref = "stage_668",
        totalLoaded = 4,
        nextCursor = vim.NIL,
        commits = {
          { hash = "ccc33330000", shortHash = "ccc3333", timestamp = 1796716000000, isoTime = "2026-12-13T19:09:00Z", message = "Pre-loss intact snapshot", isMerge = false, parents = { "ddd44440000" }, fileCount = 11 },
          { hash = "ddd44440000", shortHash = "ddd4444", timestamp = 1796715000000, isoTime = "2026-12-13T18:50:00Z", message = "Initial stage", isMerge = false, parents = {}, fileCount = 2 },
        },
      },
    }
  end)
  cli.set_runner(runner)

  local orig_select = vim.ui.select
  local pages_seen = {}
  vim.ui.select = function(items, opts, on_choice)
    table.insert(pages_seen, { count = #items, prompt = opts.prompt, last = items[#items] })
    if #pages_seen == 1 then
      -- Select the "Load more commits..." sentinel at the end!
      assert_eq(items[#items]._kind, pickers.LOAD_MORE_SENTINEL)
      assert_contains(opts.format_item(items[#items]), "Load more commits")
      on_choice(items[#items])
    else
      -- Page 2 should have all 4 commits and NO Load More item
      on_choice(nil)
    end
  end

  actions.history({ cwd = temp_root, limit = 2 })
  wait_for(function() return #pages_seen == 2 end)
  vim.ui.select = orig_select

  assert_eq(#calls, 2)
  assert_eq(flag_val(calls[2].cmd, "--cursor"), "cursor_page_2")
  assert_eq(pages_seen[1].count, 3, "Page 1: 2 commits + Load More item")
  assert_eq(pages_seen[2].count, 4, "Page 2: 4 accumulated commits, no Load More sentinel")
  assert_eq(pages_seen[2].last.shortHash, "ddd4444")
end)

test("union diff displays DELETED/ADDED/MODIFIED/UNCHANGED files and opens vimdiff for DELETED files", function()
  local diff_payload = {
    commitHash = "0b7759c8a22f1b381b1e7e3b8355115199b67d40",
    shortHash = "0b7759c",
    timestamp = 1796716169000,
    message = "Auto-save changes for 'Add multiplayer option'",
    summary = { added = 1, deleted = 2, modified = 1, unchanged = 1 },
    files = {
      { path = "src/battleship/Board.java", status = "DELETED", diskContent = vim.NIL, snapshotContent = "package battleship;\npublic class Board {}\n", unifiedDiff = "" },
      { path = "src/battleship/Ship.java", status = "DELETED", diskContent = vim.NIL, snapshotContent = "package battleship;\npublic class Ship {}\n", unifiedDiff = "" },
      { path = "src/battleship/Main.java", status = "MODIFIED", diskContent = "class Main { /* new */ }", snapshotContent = "class Main { /* old */ }", unifiedDiff = "@@ -1 +1 @@\n-class Main { /* old */ }\n+class Main { /* new */ }" },
      { path = "src/battleship/Scratch.java", status = "ADDED", diskContent = "class Scratch {}", snapshotContent = vim.NIL, unifiedDiff = "" },
      { path = "test/Tests.java", status = "UNCHANGED", diskContent = "class Tests {}", snapshotContent = "class Tests {}", unifiedDiff = "" },
    },
  }

  local runner = make_mock_runner(function()
    return { ok = true, data = diff_payload }
  end)
  cli.set_runner(runner)

  local done = false
  actions.diff("0b7759c8a22f1b381b1e7e3b8355115199b67d40", {
    cwd = temp_root,
    on_done = function(err)
      assert_eq(err, nil)
      done = true
    end,
  })
  wait_for(function() return done end)

  local diff_text = table.concat(vim.api.nvim_buf_get_lines(ui._buffers.diff, 0, -1, false), "\n")
  assert_contains(diff_text, "+1 added")
  assert_contains(diff_text, "~1 modified")
  assert_contains(diff_text, "-2 deleted")
  assert_contains(diff_text, "[DELETED]")
  assert_contains(diff_text, "src/battleship/Board.java")
  assert_contains(diff_text, "[ADDED]")
  assert_contains(diff_text, "[MODIFIED]")
  assert_contains(diff_text, "[UNCHANGED]")
  assert_true(diff_text:find("matches this snapshot completely", 1, true) == nil, "Must never falsely claim identical when files are deleted")

  -- Open side-by-side vimdiff directly on a DELETED file!
  local cleaned_diff = cli.clean_nil(diff_payload)
  local vdiff = ui.open_file_vimdiff(cleaned_diff, cleaned_diff.files[1], { project_root = temp_root })
  assert_true(vim.api.nvim_buf_is_valid(vdiff.left_buf))
  assert_true(vim.api.nvim_buf_is_valid(vdiff.right_buf))
  assert_eq(vim.wo[vdiff.left_win].diff, true, "Left snapshot pane should be in diff mode")
  assert_eq(vim.wo[vdiff.right_win].diff, true, "Right deleted-disk pane should be in diff mode")
  local left_text = table.concat(vim.api.nvim_buf_get_lines(vdiff.left_buf, 0, -1, false), "\n")
  assert_contains(left_text, "public class Board {}")
  assert_contains(vim.api.nvim_buf_get_name(vdiff.right_buf), "DELETED ON DISK")
  pcall(vim.cmd, "tabclose")
end)

test("restore action restores single file and full snapshot with confirmation", function()
  clear_notifications()
  local runner, calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "restore") then
      return {
        ok = true,
        data = {
          restoredFiles = has_arg(cmd, "--all")
              and { "src/battleship/Board.java", "src/battleship/Ship.java" }
            or { "src/battleship/Board.java" },
          newCommitHash = "fedcba9876543210",
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner)

  local orig_select = vim.ui.select
  vim.ui.select = function(items, _, on_choice)
    on_choice(items[1]) -- "Yes — Restore ..."
  end

  local done1 = false
  actions.restore("0b7759c8a22f", {
    cwd = temp_root,
    files = { "src/battleship/Board.java" },
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(#data.restoredFiles, 1)
      done1 = true
    end,
  })
  wait_for(function() return done1 end)
  vim.ui.select = orig_select

  assert_eq(flag_val(calls[1].cmd, "--file"), "src/battleship/Board.java")

  local done2 = false
  actions.restore("0b7759c8a22f", {
    cwd = temp_root,
    all = true,
    force = true,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(#data.restoredFiles, 2)
      done2 = true
    end,
  })
  wait_for(function() return done2 end)

  local found_all = false
  for _, c in ipairs(calls) do
    if has_arg(c.cmd, "restore") and has_arg(c.cmd, "--all") then
      found_all = true
    end
  end
  assert_true(found_all, "Expected --all restore invocation")
end)

test("login supports desktop loopback OAuth AND Android Termux 2-step manual flow", function()
  clear_notifications()
  -- 1. Desktop flow
  config.setup({ picker = "select", termux = { force = false } })
  local runner_desktop, desktop_calls = make_mock_runner(function()
    return {
      ok = true,
      data = {
        status = "authenticated",
        user = { id = 1001, fullname = "Ada Lovelace", username = "ada", trackTitle = "Java Developer" },
      },
    }
  end)
  cli.set_runner(runner_desktop)

  local done_desktop = false
  actions.login({
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.user.fullname, "Ada Lovelace")
      done_desktop = true
    end,
  })
  wait_for(function() return done_desktop end)
  assert_true(has_arg(desktop_calls[1].cmd, "login"))
  assert_true(not has_arg(desktop_calls[1].cmd, "--manual"))

  -- 2. Android Termux 2-step manual flow
  config.setup({ picker = "select", termux = { force = true, open_cmd = "termux-open-url" } })
  assert_eq(config.is_termux(), true)

  local auth_url = "https://hyperskill.org/oauth2/authorize/?client_id=test&state=xyz"
  local pasted_redirect = "http://127.0.0.1:63342/api/hyperskill/oauth?code=TERMUX_CODE_99&state=xyz"

  local runner_termux, termux_calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "--manual") then
      return {
        ok = true,
        data = {
          status = "pending",
          authUrl = auth_url,
          state = "xyz",
          redirectUri = "http://127.0.0.1:63342/api/hyperskill/oauth",
        },
      }
    elseif has_arg(cmd, "--code") then
      return {
        ok = true,
        data = {
          status = "authenticated",
          user = { id = 2002, fullname = "Termux Learner", username = "termux", trackTitle = "Kotlin Core" },
        },
      }
    end
    return { ok = false, error = { code = "UNEXPECTED", message = "Unexpected login call" } }
  end)
  cli.set_runner(runner_termux)

  local opened = {}
  ui.set_url_opener(function(u)
    table.insert(opened, u)
    return true
  end)

  local orig_select = vim.ui.select
  local orig_input = vim.ui.input
  local saw_termux_prompt = false
  vim.ui.select = function(items, opts, on_choice)
    saw_termux_prompt = opts.prompt:find("Termux", 1, true) ~= nil
    assert_eq(items[1].id, "manual", "Manual Browser OAuth should be first/recommended option on Termux")
    on_choice(items[1])
  end
  vim.ui.input = function(_, on_confirm)
    on_confirm(pasted_redirect)
  end

  local done_termux = false
  actions.login({
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.user.fullname, "Termux Learner")
      done_termux = true
    end,
  })
  wait_for(function() return done_termux end)

  vim.ui.select = orig_select
  vim.ui.input = orig_input
  ui.reset_url_opener()
  config.setup({ picker = "select", termux = { force = nil } })

  assert_true(saw_termux_prompt, "Expected Termux login selector prompt")
  assert_eq(#opened, 1)
  assert_eq(opened[1], auth_url, "Should open authUrl via browser opener")
  assert_eq(#termux_calls, 2)
  assert_true(has_arg(termux_calls[1].cmd, "--manual"))
  assert_eq(flag_val(termux_calls[2].cmd, "--code"), pasted_redirect)
end)

test("lualine formatting and component cond/color work cleanly without blocking", function()
  ui.clear_status_cache()
  local comp = ui.lualine()
  assert_eq(comp.cond(), false)
  assert_eq(comp[1](), "")

  ui.update_status_cache({
    projectDir = temp_root,
    projectTitle = "Battleship with Java",
    currentStage = { index = 6, total = 6, title = "Add multiplayer", status = "Solved", completed = true },
  })
  assert_eq(comp.cond(), true)
  assert_eq(comp[1](), "󰑴 Stage 6/6 ✓")
  assert_eq(comp.color(), "HyperskillPass")

  assert_eq(ui.format_lualine(ui._state, { icons = false }), "HS Stage 6/6 [OK]")
  assert_eq(ui.format_lualine(ui._state, { show_project = true }), "󰑴 Battleship with Java Stage 6/6 ✓")

  ui.update_status_cache({ passed = false, status = "Failed" })
  assert_eq(comp[1](), "󰑴 Stage 6/6 ✗")
  assert_eq(comp.color(), "HyperskillFail")
end)

test("submissions picker opens submission code viewer", function()
  local runner = make_mock_runner(function()
    return {
      ok = true,
      data = {
        stepId = 10597,
        submissions = {
          {
            id = 88001,
            time = "2026-12-13T19:00:00Z",
            status = "correct",
            score = "1",
            feedback = "Congratulations!",
            files = {
              { name = "src/battleship/Main.java", text = "public class Main {}" },
            },
          },
        },
      },
    }
  end)
  cli.set_runner(runner)

  local orig_select = vim.ui.select
  vim.ui.select = function(items, _, on_choice)
    on_choice(items[1])
  end

  local done = false
  actions.submissions({
    cwd = temp_root,
    on_done = function(err)
      assert_eq(err, nil)
      done = true
    end,
  })
  wait_for(function() return done end)
  vim.ui.select = orig_select

  local sub_text = table.concat(vim.api.nvim_buf_get_lines(ui._buffers.submission, 0, -1, false), "\n")
  assert_contains(sub_text, "# Submission #88001")
  assert_contains(sub_text, "```java")
  assert_contains(sub_text, "public class Main {}")
end)

test("health.check validates Neovim, CLI, doctor payload (flat & nested auth), and toolchains", function()
  local function run_health_with_auth(auth_obj)
    local runner = make_mock_runner(function()
      return {
        ok = true,
        data = {
          node = "v24.14.0",
          platform = "linux",
          isTermux = false,
          tools = {
            java = { available = true, version = "21.0.4" },
            python = { available = true, version = "3.14.0" },
            go = { available = false },
          },
          auth = auth_obj,
          project = { found = true, title = "Battleship with Java" },
        },
      }
    end)
    cli.set_runner(runner)

    local records = { ok = {}, warn = {}, error = {}, info = {}, start = {} }
    local orig_health = vim.health
    vim.health = {
      start = function(m) table.insert(records.start, m) end,
      ok = function(m) table.insert(records.ok, m) end,
      warn = function(m) table.insert(records.warn, m) end,
      error = function(m) table.insert(records.error, m) end,
      info = function(m) table.insert(records.info, m) end,
    }
    health.check()
    vim.health = orig_health
    return records
  end

  -- 1. Real CLI doctor flat auth shape: `{ authenticated, userId, fullname }`
  local rec_flat = run_health_with_auth({ authenticated = true, userId = 42, fullname = "Flat Auth Learner" })
  assert_eq(#rec_flat.error, 0, "health.check should produce zero errors for flat auth doctor payload")
  local ok_flat = table.concat(rec_flat.ok, "\n")
  assert_contains(ok_flat, "Node.js: v24.14.0")
  assert_contains(ok_flat, "signed in as Flat Auth Learner")
  assert_contains(ok_flat, "Toolchain: java (21.0.4)")

  -- 2. Flat auth with userId only (no fullname)
  local rec_id = run_health_with_auth({ authenticated = true, userId = 9001 })
  assert_contains(table.concat(rec_id.ok, "\n"), "signed in as user #9001")

  -- 3. Nested auth fallback shape: `{ authenticated, user = { id, fullname } }`
  local rec_nested = run_health_with_auth({ authenticated = true, user = { id = 1, fullname = "Nested Auth Learner" } })
  assert_contains(table.concat(rec_nested.ok, "\n"), "signed in as Nested Auth Learner")
end)

test("Hyperskill command dispatch parses flags and runs open wizard cleanly", function()
  local parsed = hyperskill.parse_args({
    "0b7759c", "--file", "src/A.java", "--file", "src/B.java", "--limit", "25", "--all", "--force", "--float",
  })
  assert_eq(parsed.positional[1], "0b7759c")
  assert_eq(#parsed.opts.files, 2)
  assert_eq(parsed.opts.limit, 25)
  assert_eq(parsed.opts.all, true)
  assert_eq(parsed.opts.force, true)
  assert_eq(parsed.opts.layout, "float")

  -- Test interactive `open` wizard
  local runner, calls = make_mock_runner(function()
    return {
      ok = true,
      data = {
        projectDir = temp_root,
        projectId = 125,
        title = "Battleship with Java",
        language = "Java",
        currentStage = 1,
        totalStages = 6,
      },
    }
  end)
  cli.set_runner(runner)

  local orig_input = vim.ui.input
  local prompts = 0
  vim.ui.input = function(_, on_confirm)
    prompts = prompts + 1
    if prompts == 1 then
      on_confirm("125")
    else
      on_confirm(vim.fs.dirname(temp_root))
    end
  end

  local done = false
  actions.open(nil, {
    cd = false,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.projectId, 125)
      done = true
    end,
  })
  wait_for(function() return done end)
  vim.ui.input = orig_input

  assert_eq(prompts, 2)
  assert_true(has_arg(calls[1].cmd, "open"))
  assert_true(has_arg(calls[1].cmd, "125"))
  assert_eq(flag_val(calls[1].cmd, "--dir"), vim.fs.dirname(temp_root))
end)

test("open reports opened stage, loadedSubmissionId, restoredFiles, and forwards --no-submissions", function()
  clear_notifications()
  local runner, calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "open") then
      return {
        ok = true,
        data = {
          projectDir = temp_root,
          projectId = 125,
          title = "Battleship with Java",
          language = "Java",
          currentStage = 6,
          totalStages = 6,
          loadedSubmissionId = 994422,
          restoredFiles = { "src/battleship/Main.java", "src/battleship/Board.java", "src/battleship/Ship.java" },
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner)

  local done1 = false
  actions.open("125", {
    dir = vim.fs.dirname(temp_root),
    cd = false,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.currentStage, 6)
      assert_eq(data.loadedSubmissionId, 994422)
      done1 = true
    end,
  })
  wait_for(function() return done1 end)

  local found_open_msg = false
  for _, n in ipairs(notifications) do
    if n.msg:find("Stage 6/6", 1, true)
      and n.msg:find("loaded submission #994422", 1, true)
      and n.msg:find("3 files restored", 1, true)
    then
      found_open_msg = true
    end
  end
  assert_true(found_open_msg, "Expected open notification with stage, loadedSubmissionId, and restored file count")
  assert_eq(ui._state.stage_index, 6)
  assert_eq(ui._state.stage_total, 6)

  -- Verify --no-submissions flag forwarding via options and :Hyperskill dispatch
  local done2 = false
  actions.open("125", {
    no_submissions = true,
    cd = false,
    on_done = function(err)
      assert_eq(err, nil)
      done2 = true
    end,
  })
  wait_for(function() return done2 end)
  assert_true(has_arg(calls[2].cmd, "--no-submissions"), "Expected --no-submissions flag in CLI argv")
end)

test("pull_submission invokes pull-submission CLI, reloads buffers, refreshes cache/desc, and notifies backup hash", function()
  clear_notifications()
  local desc_refreshes = 0
  local runner, calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "pull-submission") then
      return {
        ok = true,
        data = {
          submissionId = 776655,
          stageIndex = 6,
          fromStageIndex = 5,
          status = "correct",
          time = "2026-12-14T10:15:00Z",
          filesWritten = { "src/battleship/Main.java", "src/battleship/Board.java" },
          backupCommitHash = "abcdef1234567890",
          newCommitHash = "9876543210fedcba",
        },
      }
    elseif has_arg(cmd, "desc") then
      desc_refreshes = desc_refreshes + 1
      return {
        ok = true,
        data = {
          stageIndex = 6,
          stageId = 668,
          stepId = 10597,
          title = "Add multiplayer option",
          status = "Unchecked",
          markdown = "Updated description",
        },
      }
    elseif has_arg(cmd, "status") then
      return {
        ok = true,
        data = {
          projectDir = temp_root,
          projectTitle = "Battleship with Java",
          latestActiveStage = 6,
          currentStage = { index = 6, total = 6, title = "Add multiplayer option", status = "Unchecked", completed = false },
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner)

  -- Open description panel first so we can verify pull_submission refreshes it
  local desc_open_done = false
  actions.desc({
    cwd = temp_root,
    layout = "float",
    on_done = function() desc_open_done = true end,
  })
  wait_for(function() return desc_open_done end)
  local before_desc = desc_refreshes

  local done = false
  actions.pull_submission({
    submission_id = 776655,
    stage = 6,
    solved_only = true,
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.submissionId, 776655)
      done = true
    end,
  })
  wait_for(function() return done end)
  wait_for(function() return desc_refreshes > before_desc end)

  local pull_cmd = nil
  for _, c in ipairs(calls) do
    if has_arg(c.cmd, "pull-submission") then
      pull_cmd = c.cmd
      break
    end
  end
  assert_true(pull_cmd ~= nil, "Expected pull-submission CLI call")
  assert_true(has_arg(pull_cmd, "776655"), "Expected submissionId positional arg")
  assert_eq(flag_val(pull_cmd, "--stage"), "6")
  assert_true(has_arg(pull_cmd, "--solved-only"), "Expected --solved-only flag")

  local found_pull_msg = false
  for _, n in ipairs(notifications) do
    if n.msg:find("Pulled submission #776655 (2 files); backup saved as abcdef1", 1, true)
      and n.msg:find("[Stage 5 -> Stage 6]", 1, true)
    then
      found_pull_msg = true
    end
  end
  assert_true(found_pull_msg, "Expected clear pull notification with file count and short backup hash")

  -- Also verify `:Hyperskill pull` alias dispatch
  clear_notifications()
  hyperskill.dispatch({ "pull", "88123", "--stage", "4", "--solved-only", "--cwd", temp_root })
  wait_for(function()
    for _, n in ipairs(notifications) do
      if n.msg:find("Pulled submission #776655", 1, true) then
        return true
      end
    end
    return false
  end)
  flush_scheduled()
  local found_alias_pull = false
  for _, c in ipairs(calls) do
    if has_arg(c.cmd, "pull-submission") and has_arg(c.cmd, "88123") and flag_val(c.cmd, "--stage") == "4" then
      found_alias_pull = true
    end
  end
  assert_true(found_alias_pull, "Expected `:Hyperskill pull` alias to invoke pull-submission 88123 --stage 4")
end)

test("submission code viewer 'p' keymap prompts confirmation and pulls selected submission", function()
  clear_notifications()
  local runner, calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "submissions") then
      return {
        ok = true,
        data = {
          stepId = 10597,
          submissions = {
            {
              id = 99012,
              time = "2026-12-14T11:30:00Z",
              status = "rejected",
              score = "0",
              feedback = "Wrong answer in test #2",
              files = {
                { name = "src/battleship/Main.java", text = "public class Main { /* wip */ }" },
                { name = "src/battleship/Board.java", text = "public class Board {}" },
              },
            },
          },
        },
      }
    elseif has_arg(cmd, "pull-submission") then
      return {
        ok = true,
        data = {
          submissionId = 99012,
          stageIndex = 6,
          fromStageIndex = 6,
          status = "rejected",
          time = "2026-12-14T11:30:00Z",
          filesWritten = { "src/battleship/Main.java", "src/battleship/Board.java" },
          backupCommitHash = "1122334455667788",
          newCommitHash = "8877665544332211",
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner)

  local orig_select = vim.ui.select
  vim.ui.select = function(items, _, on_choice)
    on_choice(items[1]) -- Pick submission #99012
  end

  local pull_done = false
  local list_done = false
  actions.submissions({
    cwd = temp_root,
    on_done = function(err)
      assert_eq(err, nil)
      list_done = true
    end,
    on_pull_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.submissionId, 99012)
      pull_done = true
    end,
  })
  wait_for(function() return list_done end)

  local sub_buf = ui._buffers.submission
  assert_true(sub_buf and vim.api.nvim_buf_is_valid(sub_buf))
  local sub_text = table.concat(vim.api.nvim_buf_get_lines(sub_buf, 0, -1, false), "\n")
  assert_contains(sub_text, "`p` pull / apply")

  -- Find buffer-local `p` keymap in the Submission Code Viewer
  local p_map = nil
  for _, m in ipairs(vim.api.nvim_buf_get_keymap(sub_buf, "n")) do
    if m.lhs == "p" then
      p_map = m
      break
    end
  end
  assert_true(p_map ~= nil and type(p_map.callback) == "function", "Expected 'p' keymap in submission viewer")

  -- 1. Cancel confirmation should NOT invoke pull-submission
  vim.ui.select = function(items, _, on_choice)
    on_choice(items[2]) -- "No — Cancel"
  end
  p_map.callback()
  local pull_calls_after_cancel = 0
  for _, c in ipairs(calls) do
    if has_arg(c.cmd, "pull-submission") then
      pull_calls_after_cancel = pull_calls_after_cancel + 1
    end
  end
  assert_eq(pull_calls_after_cancel, 0, "Cancelling confirmation must not run pull-submission")

  -- 2. Confirming should invoke pull-submission 99012
  local saw_confirm_prompt = false
  vim.ui.select = function(items, opts, on_choice)
    saw_confirm_prompt = opts.prompt:find("Confirm pull submission", 1, true) ~= nil
    assert_contains(items[1], "#99012")
    on_choice(items[1]) -- "Yes — Pull and apply..."
  end
  p_map.callback()
  wait_for(function() return pull_done end)
  vim.ui.select = orig_select

  assert_true(saw_confirm_prompt, "Expected confirmation prompt when pressing 'p'")
  local found_pull = false
  for _, c in ipairs(calls) do
    if has_arg(c.cmd, "pull-submission") and has_arg(c.cmd, "99012") then
      found_pull = true
    end
  end
  assert_true(found_pull, "Expected pull-submission 99012 CLI invocation after confirmation")
  assert_eq(ui.open_submission_viewer, ui.show_submission, "open_submission_viewer alias should point to show_submission")
end)

test("switch('latest') and latest() jump directly to latest active stage and handle already-latest", function()
  clear_notifications()
  local stage_num = 1
  local runner, calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "switch") then
      assert_true(has_arg(cmd, "latest"), "switch should receive 'latest' target")
      local from = stage_num
      stage_num = 6
      return {
        ok = true,
        data = {
          fromStage = from,
          toStage = 6,
          title = "Add multiplayer option",
          filesUpdated = from == 6 and {} or { "test/Tests.java" },
          filesPreserved = { "src/battleship/Main.java" },
          conflicts = {},
        },
      }
    elseif has_arg(cmd, "status") then
      return {
        ok = true,
        data = {
          projectDir = temp_root,
          projectTitle = "Battleship with Java",
          latestActiveStage = 6,
          currentStage = { index = 6, total = 6, title = "Add multiplayer option", status = "Unchecked", completed = false },
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner)

  -- 1. Jump from Stage 1 -> Stage 6 via actions.latest()
  local done1 = false
  actions.latest({
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.fromStage, 1)
      assert_eq(data.toStage, 6)
      done1 = true
    end,
  })
  wait_for(function() return done1 end)
  assert_eq(ui._state.stage_index, 6)
  assert_true(has_arg(calls[1].cmd, "switch") and has_arg(calls[1].cmd, "latest"))

  local saw_jump = false
  for _, n in ipairs(notifications) do
    if n.msg:find("Switched Stage 1 -> Stage 6", 1, true) then
      saw_jump = true
    end
  end
  assert_true(saw_jump, "Expected Switched Stage 1 -> Stage 6 notification")

  -- 2. Second call via actions.switch('latest') reports already on latest active stage
  clear_notifications()
  local done2 = false
  actions.switch("latest", {
    strategy = "merge",
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.fromStage, 6)
      assert_eq(data.toStage, 6)
      done2 = true
    end,
  })
  wait_for(function() return done2 end)

  local saw_already = false
  for _, n in ipairs(notifications) do
    if n.msg:find("Already on latest active Stage 6", 1, true) then
      saw_already = true
    end
  end
  assert_true(saw_already, "Expected 'Already on latest active Stage 6' notification")

  -- 3. Direct cli.latest wrapper & `:Hyperskill latest` / `:Hyperskill switch latest` dispatch
  local done3 = false
  cli.latest({ cwd = temp_root }, function(err, data)
    assert_eq(err, nil)
    assert_eq(data.toStage, 6)
    done3 = true
  end)
  wait_for(function() return done3 end)

  clear_notifications()
  hyperskill.dispatch({ "switch", "latest", "--cwd", temp_root })
  wait_for(function()
    for _, n in ipairs(notifications) do
      if n.msg:find("Already on latest active Stage 6", 1, true) then
        return true
      end
    end
    return false
  end)
  flush_scheduled()
  flush_scheduled()
end)

test("sync supports pull_submissions and latest flags and notifies clearly", function()
  clear_notifications()
  ui.update_status_cache({
    projectDir = temp_root,
    projectTitle = "Battleship with Java",
    currentStage = { index = 1, total = 6, title = "Create the field", status = "Solved", completed = true },
  })

  local runner, calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "sync") then
      if has_arg(cmd, "--pull-submissions") and has_arg(cmd, "--latest") then
        return {
          ok = true,
          data = {
            updatedStages = 6,
            latestActiveStage = 6,
            switchedToStage = 6,
            pulledSubmissionId = 554433,
            filesWritten = { "src/battleship/Main.java", "src/battleship/Board.java" },
            message = "Synced 6 stages",
          },
        }
      end
      return {
        ok = true,
        data = {
          updatedStages = 6,
          latestActiveStage = 6,
          message = "Synced 6 stages",
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner)

  -- 1. Plain sync when local stage (1) is behind latestActiveStage (6)
  local done1 = false
  actions.sync({
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.latestActiveStage, 6)
      done1 = true
    end,
  })
  wait_for(function() return done1 end)

  local saw_hint = false
  for _, n in ipairs(notifications) do
    if n.msg:find("Stage 6 is active on server", 1, true) then
      saw_hint = true
    end
  end
  assert_true(saw_hint, "Expected hint about Stage 6 being active on server")

  -- 2. Sync with pull_submissions = true and latest = true
  clear_notifications()
  local done2 = false
  actions.sync({
    pull_submissions = true,
    latest = true,
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.switchedToStage, 6)
      assert_eq(data.pulledSubmissionId, 554433)
      done2 = true
    end,
  })
  wait_for(function() return done2 end)

  local sync_cmd = nil
  for _, c in ipairs(calls) do
    if has_arg(c.cmd, "sync") and has_arg(c.cmd, "--pull-submissions") then
      sync_cmd = c.cmd
      break
    end
  end
  assert_true(sync_cmd ~= nil, "Expected sync --pull-submissions CLI call")
  assert_true(has_arg(sync_cmd, "--latest"), "Expected --latest flag in sync CLI call")
  assert_eq(ui._state.stage_index, 6)
  assert_eq(ui._state.latest_active_stage, 6)

  local saw_full_sync = false
  for _, n in ipairs(notifications) do
    if n.msg:find("switched to Stage 6", 1, true)
      and n.msg:find("pulled submission #554433 (2 files)", 1, true)
    then
      saw_full_sync = true
    end
  end
  assert_true(saw_full_sync, "Expected sync notification reporting switched stage and pulled submission")

  -- 3. Verify `:Hyperskill sync --pull-submissions --latest` parsing & dispatch
  local parsed_sync = hyperskill.parse_args({ "--pull-submissions", "--latest" })
  assert_eq(parsed_sync.opts.pull_submissions, true)
  assert_eq(parsed_sync.opts.latest, true)
end)

test("status displays latestActiveStage hint when local stage is behind server", function()
  local runner = make_mock_runner(function()
    return {
      ok = true,
      data = {
        projectDir = temp_root,
        projectTitle = "Battleship with Java",
        projectId = 125,
        language = "Java",
        latestActiveStage = 6,
        currentStage = {
          index = 1,
          total = 6,
          title = "Create the field",
          status = "Solved",
          completed = true,
        },
        files = {},
      },
    }
  end)
  cli.set_runner(runner)

  local done = false
  actions.status({
    cwd = temp_root,
    on_done = function(err, data)
      assert_eq(err, nil)
      assert_eq(data.latestActiveStage, 6)
      done = true
    end,
  })
  wait_for(function() return done end)

  local text = table.concat(vim.api.nvim_buf_get_lines(ui._buffers.status, 0, -1, false), "\n")
  assert_contains(text, "Latest Active Stage")
  assert_contains(text, "Stage 6")
  assert_contains(text, ":Hyperskill latest")
end)

test("check runs local-only by default and renders submissionRejectionReason cleanly on check/submit", function()
  local runner_check, check_calls = make_mock_runner(function(cmd)
    if has_arg(cmd, "check") then
      return {
        ok = true,
        data = {
          passed = false,
          status = "Unchecked",
          message = "Local tests passed, but Hyperskill rejected submission #77001: Can't post a submission for this stage. Upgrade your subscription.",
          details = "Local check output:\nCongratulations!\n\nHyperskill submission #77001 rejected:\nCan't post a submission for this stage. Upgrade your subscription.",
          testResults = { { name = "Tests.start", passed = true } },
          durationMs = 1500,
          submitted = false,
          submissionId = 77001,
          submissionRejected = true,
          submissionRejectionReason = "Can't post a submission for this stage. Upgrade your subscription.",
          localPassed = true,
          localStatus = "Solved",
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner_check)

  -- Default check omits --submit (local-only)
  local done1 = false
  actions.check({
    cwd = temp_root,
    on_done = function(err)
      assert_eq(err, nil)
      done1 = true
    end,
  })
  wait_for(function() return done1 end)
  assert_eq(has_arg(check_calls[1].cmd, "--submit"), false, "Default check should not pass --submit")

  local rej_text = table.concat(vim.api.nvim_buf_get_lines(ui._buffers.check, 0, -1, false), "\n")
  assert_contains(rej_text, "LOCAL CHECK PASSED (SUBMISSION REJECTED)")
  assert_contains(rej_text, "Submission rejected (#77001)")
  assert_contains(rej_text, "Rejection: Can't post a submission for this stage. Upgrade your subscription.")

  -- check with submit=true passes --submit
  local done2 = false
  actions.check({
    cwd = temp_root,
    submit = true,
    on_done = function(err)
      assert_eq(err, nil)
      done2 = true
    end,
  })
  wait_for(function() return done2 end)
  local saw_submit_flag = false
  for _, c in ipairs(check_calls) do
    if has_arg(c.cmd, "check") and has_arg(c.cmd, "--submit") then
      saw_submit_flag = true
    end
  end
  assert_true(saw_submit_flag, "check({ submit = true }) should pass --submit")

  -- submit action notifies cleanly with submissionRejectionReason
  local notifications = {}
  cli.set_notifier(function(msg, level)
    table.insert(notifications, { msg = msg, level = level })
  end)
  local runner_sub = make_mock_runner(function(cmd)
    if has_arg(cmd, "submit") then
      return {
        ok = true,
        data = {
          submissionId = 77001,
          status = "Unchecked",
          score = "0",
          feedback = "Local tests passed, but Hyperskill rejected submission #77001",
          submitted = false,
          submissionRejected = true,
          submissionRejectionReason = "Can't post a submission for this stage. Upgrade your subscription.",
        },
      }
    end
    return { ok = true, data = {} }
  end)
  cli.set_runner(runner_sub)

  local done3 = false
  actions.submit({
    cwd = temp_root,
    on_done = function(err)
      assert_eq(err, nil)
      done3 = true
    end,
  })
  wait_for(function() return done3 end)

  local saw_rejection_notify = false
  for _, n in ipairs(notifications) do
    if n.msg:find("Hyperskill rejected submission #77001", 1, true)
      and n.msg:find("Upgrade your subscription.", 1, true)
    then
      saw_rejection_notify = true
    end
  end
  assert_true(saw_rejection_notify, "Expected submit notification to report Hyperskill rejection reason")
end)

-- Cleanup temp directory and mocks
cli.reset_runner()
cli.reset_notifier()
pcall(vim.fn.delete, temp_root, "rf")

io.write(string.format("\nSummary: %d passed, %d failed\n", passed, failed))
if failed > 0 then
  for _, f in ipairs(failures) do
    io.write(string.format("FAILURE [%s]: %s\n", f.name, f.err))
  end
  os.exit(1)
end
os.exit(0)
