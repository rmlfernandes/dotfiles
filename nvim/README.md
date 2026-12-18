# neovim

Shortcuts and commands added by this config. Leader is `Space`.

- `Space f`: find files
- `Space g`: search text in the project
- `Space k`: search keymaps
- `Space b`: switch between open buffers
- `Space d`: list errors/warnings in the project
- `Space r`: reopen the last search
- `Space e`: open or focus the file explorer on the current file (`q` closes it)
- `:FormatToggle`: turn format on save off/on for the session

Built into Neovim (no config needed): `grn` rename, `gra` code actions,
`grr` references, `gri` implementation, `K` hover docs, `]d` / `[d` next/previous error.

## Languages

Elixir, Python, Go, Lua, Astro and TypeScript/JavaScript: language server
(errors, completion, go to definition, format on save) and treesitter highlighting.
Go also adds and removes imports on save.

Requirements (Homebrew unless noted):

- `ripgrep`, `fd`: Telescope
- `tree-sitter-cli`: building treesitter parsers (they install on first start)
- `expert`, `basedpyright`, `ruff`, `gopls`, `lua-language-server`
- `typescript` (7+, includes the TypeScript language server)
- `npm install -g @astrojs/language-server`
