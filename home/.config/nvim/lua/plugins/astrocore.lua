-- AstroCore provides a central place to modify mappings, vim options, autocommands, and more!
-- Configuration documentation can be found with `:h astrocore`
-- NOTE: We highly recommend setting up the Lua Language Server (`:LspInstall lua_ls`)
--       as this provides autocomplete and documentation while editing

---@type LazySpec
return {
  "AstroNvim/astrocore",
  ---@type AstroCoreOpts
  opts = {
    -- Configure core features of AstroNvim
    features = {
      large_buf = { size = 1024 * 256, lines = 10000 }, -- set global limits for large files for disabling features like treesitter
      autopairs = true, -- enable autopairs at start
      cmp = true, -- enable completion at start
      diagnostics = { virtual_text = true, virtual_lines = false }, -- diagnostic settings on startup
      highlighturl = true, -- highlight URLs at start
      notifications = true, -- enable notifications at start
    },
    -- Diagnostics configuration (for vim.diagnostics.config({...})) when diagnostics are on
    diagnostics = {
      virtual_text = true,
      underline = true,
    },
    -- passed to `vim.filetype.add`
    filetypes = {
      -- see `:h vim.filetype.add` for usage
      extension = {
        foo = "fooscript",
      },
      filename = {
        [".foorc"] = "fooscript",
      },
      pattern = {
        [".*/etc/foo/.*"] = "fooscript",
      },
    },
    -- vim options can be configured here
    options = {
      opt = { -- vim.opt.<key>
        relativenumber = true, -- sets vim.opt.relativenumber
        number = true, -- sets vim.opt.number
        spell = false, -- sets vim.opt.spell
        signcolumn = "yes", -- sets vim.opt.signcolumn to yes
        wrap = true, -- sets vim.opt.wrap
        linebreak = true, -- wrap at word boundaries, not mid-word
        breakindent = true, -- wrapped lines keep the indent of the original
        showbreak = "↳ ", -- prefix shown at the start of a wrapped line
      },
      g = { -- vim.g.<key>
        -- configure global vim variables (vim.g)
        -- NOTE: `mapleader` and `maplocalleader` must be set in the AstroNvim opts or before `lazy.setup`
        -- This can be found in the `lua/lazy_setup.lua` file
      },
    },
    -- Mappings can be configured through AstroCore as well.
    -- NOTE: keycodes follow the casing in the vimdocs. For example, `<Leader>` must be capitalized
    mappings = {
      -- first key is the mode
      n = {
        -- second key is the lefthand side of the map

        -- navigate buffer tabs
        ["]b"] = { function() require("astrocore.buffer").nav(vim.v.count1) end, desc = "Next buffer" },
        ["[b"] = { function() require("astrocore.buffer").nav(-vim.v.count1) end, desc = "Previous buffer" },

        -- mappings seen under group name "Buffer"
        ["<Leader>bd"] = {
          function()
            require("astroui.status.heirline").buffer_picker(
              function(bufnr) require("astrocore.buffer").close(bufnr) end
            )
          end,
          desc = "Close buffer from tabline",
        },

        -- smart close: drop the buffer while others remain, otherwise close the window
        ["<Leader>q"] = {
          function()
            if #(vim.t.bufs or {}) > 1 then
              require("astrocore.buffer").close()
            else
              vim.cmd "confirm q"
            end
          end,
          desc = "Close buffer or window",
        },

        -- which-key group label for the Markdown prefix
        ["<Leader>m"] = { desc = "Markdown" },

        -- Preview: HTML opens straight in the system browser; markdown goes to
        -- markdown-preview. Its :MarkdownPreview* commands are buffer-local
        -- (defined per FileType), so call the autoload function directly
        -- instead of the command, which raises E492 outside a markdown buffer.
        ["<Leader>mp"] = {
          function()
            local ft = vim.bo.filetype
            if ft == "html" then
              vim.cmd "silent! update"
              local ok, err = vim.ui.open(vim.api.nvim_buf_get_name(0))
              if not ok then vim.notify(tostring(err), vim.log.levels.ERROR) end
            elseif ft == "markdown" then
              require("lazy").load { plugins = { "markdown-preview.nvim" } }
              vim.fn["mkdp#util#toggle_preview"]()
            else
              vim.notify("No preview for filetype '" .. ft .. "'", vim.log.levels.WARN)
            end
          end,
          desc = "Preview in browser",
        },
        ["<Leader>mo"] = { "<cmd>MarkdownPreview<cr>", desc = "Open preview" },
        ["<Leader>ms"] = { "<cmd>MarkdownPreviewStop<cr>", desc = "Stop preview" },

        -- tables with just a `desc` key will be registered with which-key if it's installed
        -- this is useful for naming menus
        -- ["<Leader>b"] = { desc = "Buffers" },

        -- setting a mapping to false will disable it
        -- ["<C-S>"] = false,
      },
    },
  },
}
