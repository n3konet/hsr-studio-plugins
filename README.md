# HSR Studio plugins

The plugin store for [HSR Studio](https://github.com/n3konet/hsr-studio).
Studio reads the index this repository publishes to GitHub Pages and
lists it in Settings › Plugin store.

Every plugin here is reviewed before it is merged. On `main`, CI packs
each one, signs it with the store's key, and publishes:

- `index.json`: the plugins, format 1 (HSR Studio's `docs/plugins.md`, Store)
- `packages/<id>-<version>.hsrplugin`: the signed packages

Studio checks each download's size and SHA-256 against the index and its
signature against the `store-1` key, so store plugins show as verified.

## Layout

    plugins/<folder>/manifest.json   the plugin's manifest
    plugins/<folder>/store.json      { "author": "…" }, kept out of the package
    plugins/<folder>/…               its files
    scripts/build.mjs                check, pack, sign and index

## Build locally

    node scripts/build.mjs           check every plugin
    node scripts/build.mjs dist      pack into dist/, unsigned without a key

To try the index in Studio, serve `dist/` and install a package from
Settings › Plugins › Install from File….

## Publishing

The `Publish` workflow needs the repository secret `PLUGIN_SIGNING_KEY`
(the PEM text of the store's Ed25519 private key) and GitHub Pages set
to deploy from Actions. Never commit the key.

See [CONTRIBUTING.md](CONTRIBUTING.md) to add a plugin.
