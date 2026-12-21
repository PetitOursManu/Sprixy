# Sprixy plugin for Claude Code

Connects Claude Code to **your own Sprixy server** (MCP over HTTP at `/mcp`) and adds short workflow skills: `basics`,
`sprites`, `animations`, `tilesets`, `ui-kits` and `godot-export`.

## Install

1. In Sprixy, create an API token: **Settings → API tokens**.
2. Set two environment variables where Claude Code runs (no secret is stored in this repository):

   | Variable | Value |
   | --- | --- |
   | `SPRIXY_URL` | Your server, e.g. `https://sprixy.example.com` (default `http://localhost:3210`) |
   | `SPRIXY_TOKEN` | The API token (`spx_…`) |

3. In Claude Code:

   ```
   /plugin marketplace add PetitOursManu/Sprixy
   /plugin install sprixy@sprixy
   ```

   On Claude Code 2.1.275 or later, one step: `/plugin install sprixy --marketplace PetitOursManu/Sprixy`.

Restart Claude Code after changing the variables. `/mcp` shows whether the `sprixy` server is connected; without
`SPRIXY_TOKEN`, Sprixy answers 401.

## Local files

A remote server cannot read your disk. The tools give a one-time upload link (`sprixy_create_upload_link`) and the
`curl` command that sends a file with it, for imports and for re-importing a retouch (frames kept). With the local
stdio server (`npx @sprixy/mcp`), tools take a file `path` directly.

## Privacy

The plugin talks only to the Sprixy server at `SPRIXY_URL`, which you run. What that server sends to AI providers
depends on the provider keys you configure in it: see the providers page of the Sprixy documentation
(`/docs` on your server, or `apps/docs/docs/en/providers.md` in this repository).
