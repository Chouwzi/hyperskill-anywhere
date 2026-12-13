local M = {}

---@class HyperskillUIConfig
---@field border string
---@field desc_layout "vsplit"|"float"
---@field width number
---@field height number
---@field split_width number
---@field max_split_cols integer
---@field min_split_cols integer

---@class HyperskillTermuxConfig
---@field auto_detect boolean
---@field open_cmd string
---@field prefer_manual_login boolean
---@field force? boolean

---@class HyperskillConfig
---@field cli string|string[]
---@field cli_args string[]
---@field ui HyperskillUIConfig
---@field keymaps boolean|table<string, string|false>
---@field keymap_prefix string
---@field termux HyperskillTermuxConfig
---@field picker "auto"|"snacks"|"telescope"|"fzf-lua"|"select"
---@field auto_reload_buffers boolean
---@field save_before_check boolean
---@field history_page_size integer
---@field notify_title string
---@field timeout_ms integer
---@field check_timeout_ms integer

---@type HyperskillConfig
M.defaults = {
  cli = "hyperskill",
  cli_args = {},
  ui = {
    border = "rounded",
    desc_layout = "vsplit",
    width = 0.85,
    height = 0.85,
    split_width = 0.42,
    max_split_cols = 92,
    min_split_cols = 42,
  },
  keymaps = true,
  keymap_prefix = "<leader>h",
  termux = {
    auto_detect = true,
    open_cmd = "termux-open-url",
    prefer_manual_login = true,
    force = nil,
  },
  picker = "auto",
  auto_reload_buffers = true,
  save_before_check = true,
  history_page_size = 50,
  notify_title = "Hyperskill",
  timeout_ms = 120000,
  check_timeout_ms = 300000,
}

---@type HyperskillConfig
M.options = vim.deepcopy(M.defaults)

---@param opts? table
---@return HyperskillConfig
function M.setup(opts)
  M.options = vim.tbl_deep_extend("force", {}, M.defaults, opts or {})
  return M.options
end

---@return HyperskillConfig
function M.get()
  return M.options
end

---Detect whether Neovim is running inside Android Termux.
---@return boolean
function M.is_termux()
  local termux = M.options.termux or {}
  if type(termux.force) == "boolean" then
    return termux.force
  end
  if termux.auto_detect == false then
    return false
  end
  if vim.env.TERMUX_VERSION and vim.env.TERMUX_VERSION ~= "" then
    return true
  end
  local prefix = vim.env.PREFIX or ""
  if prefix:find("/data/data/com.termux", 1, true) ~= nil then
    return true
  end
  if vim.fn.isdirectory("/data/data/com.termux") == 1 then
    return true
  end
  return false
end

return M
