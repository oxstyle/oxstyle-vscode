---
'oxstyle-vscode': minor
---

Ship one universal VSIX without bundled server binaries. The extension now works on every desktop platform from a single package, while the language server comes from an `oxstyle` package installed in the workspace or globally, a sibling checkout build, or `PATH`.

Server discovery now follows Node package resolution and reads the `bin` entry from `package.json`. It checks workspace `node_modules/.bin` directories, package folders discovered across the workspace, Yarn PnP projects through `.pnp.cjs` and `.pnp.js`, global npm, pnpm and bun installations, a sibling checkout build, and `PATH`. Path settings support `${workspaceFolder}`, `${userHome}` and `${env:NAME}`.

npm packages run with system Node.js by default. Set `oxstyle.runtime` to choose another Node.js binary, `oxstyle.execArgv` to pass arguments, or `oxstyle.useExecPath` to use VS Code's embedded Node.js. On macOS and Linux, the extension reads the login shell environment so the server can be found when VS Code is launched outside a terminal. On Windows, package shims run through the shell. The extension restarts the server after lockfile changes and requires a trusted workspace.
