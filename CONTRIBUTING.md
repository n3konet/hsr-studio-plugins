# Adding a plugin

1. Write and test it in Studio: Settings › Developer › Load Plugin
   Folder… runs it from its folder. The plugin API is in HSR Studio's
   `docs/plugins.md`.
2. Add its folder under `plugins/`, with a `store.json` naming you as
   author. Leave out `signature.json`; the store signs plugins itself.
3. Run `node scripts/build.mjs` and open a pull request. Say what the
   plugin does and why it needs each permission.

To update a plugin, raise its `version` in the same pull request as the
change. Studio offers the update to everyone who installed it.

## Review

A reviewer reads every line before merging. Pull requests are declined
when a plugin:

- asks for more than it uses: `edit` it doesn't need, network origins it
  doesn't call, or `"access": "full"` when the sandbox would do
- loads code at runtime, or minifies or obfuscates its source
- includes content its author has no right to share, such as files
  extracted from a game or a headset's apps
- collects data about the person using it

Full-access plugins run with all of Studio's rights and get the closest
review; most plugins don't need it.
