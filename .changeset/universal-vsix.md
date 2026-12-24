---
'oxstyle-vscode': minor
---

Ship one universal VSIX without bundled server binaries. Resolve `oxstyle` through Node package resolution and `package.json#bin`, Yarn PnP, a sibling checkout build, global npm, pnpm or bun packages, or `PATH`. Read the login shell environment on macOS and Linux, use system Node.js by default with `oxstyle.useExecPath` as an override, support path variables, run Windows package shims through the shell, restart the server after lockfile changes, and require a trusted workspace. Document the install options and resolution order.
