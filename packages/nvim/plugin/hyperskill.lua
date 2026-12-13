if vim.g.loaded_hyperskill == 1 then
  return
end
vim.g.loaded_hyperskill = 1

vim.api.nvim_create_user_command("Hyperskill", function(cmd_opts)
  require("hyperskill").dispatch(cmd_opts.fargs)
end, {
  nargs = "*",
  desc = "Hyperskill Anywhere CLI & workflow commands",
  complete = function(arg_lead, cmd_line)
    return require("hyperskill").complete(arg_lead, cmd_line)
  end,
})
