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
vim.o.clipboard = "unnamedplus" -- yank and paste use the macOS clipboard

-- After nvim-treesitter is installed or updated, update its parsers to match
-- (must be set before vim.pack.add, which triggers it)
vim.api.nvim_create_autocmd("PackChanged", {
  callback = function(ev)
    if ev.data.spec.name == "nvim-treesitter" and ev.data.kind ~= "delete" then
      if not ev.data.active then vim.cmd.packadd("nvim-treesitter") end
      vim.cmd("TSUpdate")
    end
  end,
})

-- Plugins (installed by Neovim's built-in plugin manager, vim.pack)
vim.pack.add({
  "https://github.com/sainnhe/everforest",
  "https://github.com/nvim-lua/plenary.nvim", -- required by telescope
  { src = "https://github.com/nvim-telescope/telescope.nvim", version = vim.version.range("*") },
  "https://github.com/neovim/nvim-lspconfig",
  "https://github.com/nvim-tree/nvim-tree.lua",
  { src = "https://github.com/nvim-treesitter/nvim-treesitter", version = "main" },
})

-- Use the terminal's background (must be set before colorscheme)
vim.g.everforest_transparent_background = 1
vim.cmd.colorscheme("everforest")

-- Telescope: find files and search text (needs ripgrep and fd)
local telescope = require("telescope.builtin")
vim.keymap.set("n", "<leader>f", telescope.find_files, { desc = "Find files" })
vim.keymap.set("n", "<leader>g", telescope.live_grep, { desc = "Search text" })
vim.keymap.set("n", "<leader>k", telescope.keymaps, { desc = "Search keymaps" })
vim.keymap.set("n", "<leader>b", telescope.buffers, { desc = "Open buffers" })
vim.keymap.set("n", "<leader>d", telescope.diagnostics, { desc = "Project errors/warnings" })
vim.keymap.set("n", "<leader>r", telescope.resume, { desc = "Reopen last search" })

-- File explorer
require("nvim-tree").setup()
vim.keymap.set("n", "<leader>e", "<cmd>NvimTreeFindFile<cr>", { desc = "Focus file explorer" })

-- Treesitter: accurate syntax highlighting (needs tree-sitter-cli and a C compiler).
-- Each parser loads only when a file of that language is opened.
-- Installs only the missing ones, in the background.
require("nvim-treesitter").install({
  "elixir", "heex", "eex", -- Elixir
  "python",
  "go", "gomod", "gosum",
  "astro", "typescript", "tsx", "javascript", "css", "html", -- this site
  "json", "yaml", "toml", "bash",
})
-- Use treesitter highlighting for any file type that has a parser
vim.api.nvim_create_autocmd("FileType", {
  callback = function(args)
    pcall(vim.treesitter.start, args.buf)
  end,
})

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

-- astro-ls needs TypeScript 6 (TS 7 dropped the file it loads), so point it
-- at the copy bundled with astro-ls (npm install -g @astrojs/language-server)
vim.lsp.config("astro", {
  init_options = {
    typescript = { tsdk = "/opt/homebrew/lib/node_modules/@astrojs/language-server/node_modules/typescript/lib" },
  },
})

vim.lsp.enable({
  "expert", -- Elixir
  "basedpyright", -- Python
  "ruff", -- Python (lint/format)
  "gopls", -- Go
  "lua_ls", -- Lua (this config)
  "astro", -- Astro (this site)
  "tsc", -- TypeScript/JavaScript (TypeScript 7's built-in server, brew install typescript)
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
    if not vim.g.format_on_save then
      return
    end
    -- Go: add missing imports and remove unused ones (gopls doesn't do it when formatting)
    for _, client in ipairs(vim.lsp.get_clients({ bufnr = args.buf, name = "gopls" })) do
      local params = vim.lsp.util.make_range_params(0, client.offset_encoding)
      params.context = { only = { "source.organizeImports" }, diagnostics = {} }
      local response = client:request_sync("textDocument/codeAction", params, 2000, args.buf)
      for _, action in ipairs(response and response.result or {}) do
        if action.edit then
          vim.lsp.util.apply_workspace_edit(action.edit, client.offset_encoding)
        end
      end
    end
    if #formatters > 0 then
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
