# Oxstyle for Visual Studio Code

CSS, SCSS, Sass and Less linting for VS Code, powered by the native Oxstyle language server. See [Editor setup](https://oxstyle.vercel.app/guide/editors) for shared settings and other integrations.

## Features

- Inline diagnostics with rule codes and documentation links.
- Quick fixes for fixable problems and actions that insert `oxstyle-disable` comments.
- Fix all auto-fixable problems on save with `source.fixAll.oxstyle`.
- Document formatting.
- Completion snippets for `oxstyle-disable*` comments.
- Workspace commands for linting, clearing diagnostics, restarting the server and showing the output channel.
- Problem matchers for tasks.
- Configuration discovery using `.oxstylerc.json`, `.oxstylerc.jsonc`, `oxstyle.config.ts`, `oxstyle.config.mts` and `.oxstyleignore`. Without a config, the built-in recommended preset applies.

## Install

Install the extension from the VS Code Marketplace or Open VSX. The extension ships as a single universal VSIX without a bundled server binary and requires a trusted workspace.

Install a server with one of these options:

- A workspace dependency installed with your package manager, including Yarn PnP.
- A global npm package from `npm install -g oxstyle`.
- A native `oxstyle` executable on `PATH`, or a local build.

The extension starts a server in this order:

1. `oxstyle.serverPath`, with `${workspaceFolder}` expanded.
2. A workspace-installed `oxstyle` package at `node_modules/oxstyle/src-js/cli.js`.
3. A workspace `oxstyle` package resolved through Yarn PnP from `.pnp.cjs`.
4. A sibling [`oxstyle`](https://github.com/oxstyle/oxstyle) checkout build at `../oxstyle/target/release/oxstyle` or `../oxstyle/target/debug/oxstyle`.
5. A globally installed `oxstyle` package from npm, pnpm or bun.
6. `oxstyle` on `PATH`.

For npm packages, `oxstyle.runtime` selects the Node.js binary and `oxstyle.execArgv` adds Node.js arguments. Set `oxstyle.useExecPath` to use VS Code's embedded Node.js instead of system `node`. Native executables do not need Node.js. Path settings support `${workspaceFolder}`, `${userHome}` and `${env:NAME}`.

## Configure

Settings use the `oxstyle.*` namespace. For example, enable SCSS and lint both extensions:

```json
{
  "oxstyle.validate": ["css", "postcss", "scss"],
  "oxstyle.lintFiles.glob": "**/*.{css,scss}"
}
```

Fix all auto-fixable problems on save:

```json
{
  "editor.codeActionsOnSave": {
    "source.fixAll.oxstyle": "explicit"
  }
}
```

All language server settings are available under `oxstyle.*`, including `oxstyle.config`, `oxstyle.configFile`, `oxstyle.customSyntax`, `oxstyle.ignorePath`, `oxstyle.ignoreDisables`, `oxstyle.reportNeedlessDisables`, `oxstyle.reportInvalidScopeDisables`, `oxstyle.reportDescriptionlessDisables` and `oxstyle.rules.customizations`. See [Editor setup](https://oxstyle.vercel.app/guide/editors) and [LSP config](https://oxstyle.vercel.app/guide/lsp-config) for the full reference.

Configuration files use `.oxstylerc.json`, `.oxstylerc.jsonc`, `oxstyle.config.ts` and `oxstyle.config.mts`. Directive comments use `oxstyle-disable*`; `stylelint-disable*` is also recognized.

## Commands

- `oxstyle.executeAutofix`: Fix all auto-fixable problems.
- `oxstyle.lintAllFiles`: Lint files matched by `oxstyle.lintFiles.glob`.
- `oxstyle.lintWorkspaceFolder`: Lint one workspace folder.
- `oxstyle.clearAllProblems`: Clear published diagnostics.
- `oxstyle.restart`: Restart the server.
- `oxstyle.showOutputChannel`: Show the Oxstyle output channel.

## Development

From this repository:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm test
pnpm run test:integration
pnpm run build
```

The integration test launches a real VS Code instance against `test/fixtures/workspace` and starts the workspace-installed `oxstyle` package.

For local testing, clone the core [`oxstyle`](https://github.com/oxstyle/oxstyle) checkout next to this repository and build the server, then press `F5` in VS Code:

```sh
cargo build --release --bin oxstyle   # run in ../oxstyle
```

The extension finds the sibling checkout at `../oxstyle/target/release/oxstyle` or `../oxstyle/target/debug/oxstyle`. Set `oxstyle.serverPath` to use another executable or CLI module.

The extension uses the same native server as `oxstyle --lsp`. JavaScript and TypeScript configuration files are evaluated through Node.js when available. JavaScript plugins, custom syntax modules and processors are not executed.

## Release

Run the **Prepare Release** workflow from the Actions tab with the next version and an optional pre-release flag. It bumps `version` in `package.json` and opens a release pull request. Merging that pull request triggers the **Release** workflow, which packages the universal VSIX, publishes it to the VS Code Marketplace and Open VSX, and creates a GitHub Release.

Publishing uses GitHub OIDC trusted publishing through the `vscode-marketplace` and `open-vsx` environments.

## License

MIT
