-- Leader key for my own shortcuts (must be set before any mappings)
vim.g.mapleader = " "

-- Disable the built-in file browser (netrw); nvim-tree replaces it
vim.g.loaded_netrw = 1
vim.g.loaded_netrwPlugin = 1

vim.o.number = true
vim.o.relativenumber = true -- distance from the cursor, for jumps like 5j

-- Search: case-insensitive unless the search has a capital letter
vim.o.ignorecase = true
vim.o.smartcase = true

vim.o.undofile = true -- keep undo history after closing a file
vim.o.scrolloff = 8 -- keep 8 lines visible above/below the cursor
vim.o.signcolumn = "yes" -- always show the margin, so code doesn't shift when errors appear

-- Plugins (installed by Neovim's built-in plugin manager, vim.pack)
vim.pack.add({
  "https://github.com/sainnhe/everforest",
  "https://github.com/nvim-lua/plenary.nvim", -- required by telescope
  { src = "https://github.com/nvim-telescope/telescope.nvim", version = vim.version.range("*") },
  "https://github.com/neovim/nvim-lspconfig",
  "https://github.com/nvim-tree/nvim-tree.lua",
})

-- Use the terminal's background (must be set before colorscheme)
vim.g.everforest_transparent_background = 1
vim.cmd.colorscheme("everforest")

-- Telescope: find files and search text (needs ripgrep and fd)
local telescope = require("telescope.builtin")
vim.keymap.set("n", "<leader>f", telescope.find_files, { desc = "Find files" })
vim.keymap.set("n", "<leader>g", telescope.live_grep, { desc = "Search text" })
vim.keymap.set("n", "<leader>k", telescope.keymaps, { desc = "Search keymaps" })

-- File explorer
require("nvim-tree").setup()
vim.keymap.set("n", "<leader>e", "<cmd>NvimTreeFindFile<cr>", { desc = "Focus file explorer" })

-- LSP: nvim-lspconfig provides each server's default settings,
-- so enabling one is just its name here
vim.lsp.config("lua_ls", {
  -- Teach lua_ls about Neovim's Lua API (vim.o, vim.keymap, ...)
  settings = {
    Lua = {
      runtime = { version = "LuaJIT" },
      workspace = { library = { vim.env.VIMRUNTIME } },
    },
  },
})

vim.lsp.enable({
  "expert", -- Elixir
  "basedpyright", -- Python
  "ruff", -- Python (lint/format)
  "gopls", -- Go
  "lua_ls", -- Lua (this config)
})

-- Completion: show LSP suggestions automatically while typing
vim.o.completeopt = "menu,menuone,noinsert,popup" -- select the first item, insert nothing until Ctrl-y
vim.api.nvim_create_autocmd("LspAttach", {
  callback = function(args)
    local client = vim.lsp.get_client_by_id(args.data.client_id)
    if client and client:supports_method("textDocument/completion") then
      vim.lsp.completion.enable(true, client.id, args.buf, { autotrigger = true })
    end
  end,
})

-- Format on save with the file's language server; :FormatToggle turns it off/on
vim.g.format_on_save = true
vim.api.nvim_create_autocmd("BufWritePre", {
  callback = function(args)
    local formatters = vim.lsp.get_clients({ bufnr = args.buf, method = "textDocument/formatting" })
    if vim.g.format_on_save and #formatters > 0 then
      vim.lsp.buf.format({ bufnr = args.buf, timeout_ms = 2000 })
    end
  end,
})
vim.api.nvim_create_user_command("FormatToggle", function()
  vim.g.format_on_save = not vim.g.format_on_save
  vim.notify("Format on save: " .. (vim.g.format_on_save and "on" or "off"))
end, {})

-- Show LSP errors/warnings below the line, only for the line under the cursor
vim.diagnostic.config({ virtual_lines = { current_line = true } })
