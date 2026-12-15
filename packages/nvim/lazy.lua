-- LazyVim / lazy.nvim plugin specification for hyperskill.nvim.
-- Compatible with LazyVim v14+ (Snacks.picker, which-key v3, lualine.nvim)
-- as well as standalone Neovim >= 0.10 on Desktop and Android Termux.

return {
  {
    "Chouwzi/hyperskill-anywhere",
    name = "hyperskill.nvim",
    cmd = { "Hyperskill" },
    keys = {
      { "<leader>hd", "<cmd>Hyperskill desc<cr>", desc = "Hyperskill: Task description" },
      { "<leader>hc", "<cmd>Hyperskill check<cr>", desc = "Hyperskill: Check stage" },
      { "<leader>hs", "<cmd>Hyperskill submit<cr>", desc = "Hyperskill: Submit solution" },
      { "<leader>hn", "<cmd>Hyperskill next<cr>", desc = "Hyperskill: Next stage" },
      { "<leader>hp", "<cmd>Hyperskill prev<cr>", desc = "Hyperskill: Previous stage" },
      { "<leader>hL", "<cmd>Hyperskill latest<cr>", desc = "Hyperskill: Jump to latest active stage" },
      { "<leader>hg", "<cmd>Hyperskill stages<cr>", desc = "Hyperskill: Stages picker" },
      { "<leader>hh", "<cmd>Hyperskill history<cr>", desc = "Hyperskill: History / Diff / Restore" },
      { "<leader>hS", "<cmd>Hyperskill submissions<cr>", desc = "Hyperskill: Past submissions" },
      { "<leader>hP", "<cmd>Hyperskill pull-submission<cr>", desc = "Hyperskill: Pull latest submission" },
      { "<leader>ho", "<cmd>Hyperskill open<cr>", desc = "Hyperskill: Open project" },
      { "<leader>hl", "<cmd>Hyperskill login<cr>", desc = "Hyperskill: Login" },
      { "<leader>hi", "<cmd>Hyperskill status<cr>", desc = "Hyperskill: Project status" },
    },
    init = function(plugin)
      -- When installed directly from the monorepo (`Chouwzi/hyperskill-anywhere`),
      -- register `packages/nvim` on Neovim's runtimepath.
      if plugin and plugin.dir then
        local subdir = plugin.dir .. "/packages/nvim"
        if vim.fn.isdirectory(subdir) == 1 then
          vim.opt.rtp:append(subdir)
        end
      end

      -- Auto-load lazily when opening a buffer inside a Hyperskill project (course-info.yaml).
      local group = vim.api.nvim_create_augroup("HyperskillLazyDetect", { clear = true })
      vim.api.nvim_create_autocmd({ "VimEnter", "BufEnter", "DirChanged" }, {
        group = group,
        callback = function(ev)
          if ev.event == "BufEnter" and vim.bo[ev.buf].buftype ~= "" then
            return
          end
          local buf_name = vim.api.nvim_buf_get_name(0)
          local origin = (buf_name ~= "" and not buf_name:match("^[%w+.-]+://")) and vim.fs.dirname(buf_name)
            or ((vim.uv or vim.loop).cwd() or vim.fn.getcwd())
          local found = vim.fs.find("course-info.yaml", { path = origin, upward = true, type = "file" })
          if found and #found > 0 then
            vim.api.nvim_del_augroup_by_id(group)
            local ok_lazy, lazy = pcall(require, "lazy")
            if ok_lazy and type(lazy.load) == "function" then
              pcall(lazy.load, { plugins = { "hyperskill.nvim" } })
            else
              pcall(require, "hyperskill")
            end
          end
        end,
      })
    end,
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
      },
      auto_reload_buffers = true,
    },
    config = function(_, opts)
      require("hyperskill").setup(opts)
    end,
  },

  -- which-key v3 group registration (only applied if which-key.nvim is installed)
  {
    "folke/which-key.nvim",
    optional = true,
    opts = {
      spec = {
        { "<leader>h", group = "hyperskill" },
      },
    },
  },

  -- Optional lualine.nvim status component (async-cached status)
  {
    "nvim-lualine/lualine.nvim",
    optional = true,
    opts = function(_, opts)
      opts.sections = opts.sections or {}
      opts.sections.lualine_x = opts.sections.lualine_x or {}
      table.insert(opts.sections.lualine_x, 1, {
        function()
          local ok, ui = pcall(require, "hyperskill.ui")
          if not ok then
            return ""
          end
          return ui.format_lualine(ui._state)
        end,
        cond = function()
          local ui = package.loaded["hyperskill.ui"]
          return ui ~= nil and ui._state ~= nil and ui._state.in_project == true
        end,
        color = function()
          local ui = package.loaded["hyperskill.ui"]
          if not ui or not ui._state then
            return "HyperskillInfo"
          end
          local st = tostring(ui._state.status or ""):lower()
          if ui._state.completed or st == "solved" or st == "correct" then
            return "HyperskillPass"
          elseif st == "failed" or st == "wrong" then
            return "HyperskillFail"
          end
          return "HyperskillInfo"
        end,
      })
    end,
  },
}
