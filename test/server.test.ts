import assert from 'node:assert/strict'
import * as path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  type ServerLaunch,
  ancestorDirectories,
  devServerCandidates,
  executableName,
  expandWorkspaceFolder,
  findDevServer,
  findWorkspaceServer,
  findYarnPnpProject,
  isServerError,
  resolveServer,
  toLanguageClientServerOptions,
} from '../src/server.ts'

const hostPlatform = process.platform
const exe = executableName(hostPlatform)
const pathCommand = hostPlatform === 'win32' ? '"oxstyle"' : 'oxstyle'

test('expands workspace folder placeholders and lists ancestor directories', () => {
  assert.equal(expandWorkspaceFolder('${workspaceFolder}/bin/oxstyle', '/repo'), '/repo/bin/oxstyle')
  assert.equal(expandWorkspaceFolder('${workspaceFolder}/x', undefined), '/x')

  const folder = path.resolve('repo', 'packages', 'app')
  const ancestors = ancestorDirectories(folder)
  assert.equal(ancestors[0], folder)
  assert.ok(ancestors.includes(path.dirname(folder)))
  assert.ok(ancestors.includes(path.parse(folder).root))
})

test('rejects untrusted workspaces before resolving a server', async () => {
  let lookedUp = false
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [],
    platform: hostPlatform,
    trusted: false,
    exists: () => {
      lookedUp = true
      return false
    },
  })
  assert.ok(isServerError(result))
  assert.match(result.error, /trusted workspace/)
  assert.equal(lookedUp, false)
})

test('resolves a configured native executable relative to the workspace folder', async () => {
  const folder = path.resolve('workspace')
  const expected = path.join(folder, 'bin', exe)
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: '${workspaceFolder}/bin/' + exe,
    logLevel: 'debug',
    platform: hostPlatform,
    exists: (candidate) => candidate === expected,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, hostPlatform === 'win32' ? `"${expected}"` : expected)
  assert.equal(result.options.shell, hostPlatform === 'win32' ? true : undefined)
  assert.deepEqual(result.args, ['--lsp'])
  assert.equal(result.options.cwd, folder)
  assert.equal(result.options.env.OXSTYLE_LOG_LEVEL, 'debug')
})

test('runs Windows executables through a shell', async () => {
  const folder = path.resolve('workspace')
  const expected = path.join(folder, 'bin', 'oxstyle.exe')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: '${workspaceFolder}/bin/oxstyle.exe',
    platform: 'win32',
    exists: (candidate) => candidate === expected,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, `"${expected}"`)
  assert.equal(result.options.shell, true)
})

test('resolves a configured JavaScript module with runtime and execArgv', async () => {
  const folder = path.resolve('workspace')
  const script = path.join(folder, 'server.mjs')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: script,
    runtime: '/custom/node',
    execArgv: ['--inspect=0', '--trace-warnings'],
    platform: hostPlatform,
    exists: (candidate) => candidate === script,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'node')
  assert.equal(result.command, '/custom/node')
  assert.deepEqual(result.args, ['--inspect=0', '--trace-warnings', script, '--lsp'])
})

test('reports a missing configured server path', async () => {
  const folder = path.resolve('workspace')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: './missing/oxstyle',
    platform: hostPlatform,
    exists: () => false,
  })
  assert.ok(isServerError(result))
  assert.match(result.error, /does not exist/)
})

test('omits OXSTYLE_LOG_LEVEL when inherited env has none configured', async () => {
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [],
    platform: hostPlatform,
    env: { OXSTYLE_LOG_LEVEL: 'warn' },
    exists: () => false,
    globalNodeModules: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.options.env.OXSTYLE_LOG_LEVEL, 'warn')
})

test('prefers a workspace-installed oxstyle package over workspace fallbacks', async () => {
  const folder = path.resolve('workspace')
  const cli = path.join(folder, 'node_modules', 'oxstyle', 'src-js', 'cli.js')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: (candidate) => candidate === cli,
    globalNodeModules: () => path.resolve('global'),
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'node')
  assert.equal(result.command, '/node')
  assert.deepEqual(result.args, [cli, '--lsp'])
  assert.equal(result.options.cwd, folder)
  assert.equal(result.options.env.ELECTRON_RUN_AS_NODE, '1')
})

test('resolves a Yarn PnP workspace package with the PnP runtime', async () => {
  const folder = path.resolve('workspace')
  const pnpPath = path.join(folder, '.pnp.cjs')
  const loaderPath = path.join(folder, '.pnp.loader.mjs')
  const script = path.join(folder, 'yarn-cache', 'oxstyle', 'src-js', 'cli.js')
  let seenCommand: string | undefined
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: (candidate) => candidate === pnpPath || candidate === loaderPath,
    resolveYarnPnp: async (context) => {
      seenCommand = context.command
      assert.deepEqual(context.project, { pnpPath, loaderPath, folder })
      return script
    },
  })
  assert.ok(!isServerError(result))
  assert.equal(seenCommand, '/node')
  assert.equal(result.kind, 'node')
  assert.equal(result.command, '/node')
  assert.deepEqual(result.args, [
    '--require',
    pnpPath,
    '--experimental-loader',
    pathToFileURL(loaderPath).href,
    script,
    '--lsp',
  ])
  assert.equal(result.options.cwd, folder)
})

test('falls through when Yarn PnP does not resolve oxstyle', async () => {
  const folder = path.resolve('workspace')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    exists: (candidate) =>
      candidate === path.join(folder, '.pnp.cjs') ||
      candidate === path.join(folder, '.pnp.loader.mjs'),
    resolveYarnPnp: () => undefined,
    globalNodeModules: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, pathCommand)
  assert.equal(result.options.shell, hostPlatform === 'win32' ? true : undefined)
})

test('resolves a global npm package when no workspace package exists', async () => {
  const folder = path.resolve('workspace')
  const globalRoot = path.resolve('npm-root')
  const cli = path.join(globalRoot, 'oxstyle', 'src-js', 'cli.js')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: (candidate) => candidate === cli,
    globalNodeModules: async () => [path.resolve('other-root'), globalRoot],
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'node')
  assert.equal(result.command, '/node')
  assert.deepEqual(result.args, [cli, '--lsp'])
  assert.equal(result.options.cwd, folder)
})

test('finds a workspace package from a parent directory', () => {
  const repo = path.resolve('repo')
  const folder = path.join(repo, 'packages', 'app')
  const cli = path.join(repo, 'node_modules', 'oxstyle', 'src-js', 'cli.js')
  const found = findWorkspaceServer([folder], (candidate) => candidate === cli)
  assert.deepEqual(found, { script: cli, folder })
})

test('finds a Yarn PnP project from a parent directory', () => {
  const repo = path.resolve('repo')
  const folder = path.join(repo, 'packages', 'app')
  const pnpPath = path.join(repo, '.pnp.cjs')
  const pnpJsPath = path.join(repo, '.pnp.js')
  const loaderPath = path.join(repo, '.pnp.loader.mjs')
  assert.deepEqual(
    findYarnPnpProject(
      [folder],
      (candidate) => candidate === pnpPath || candidate === loaderPath,
    ),
    { pnpPath, loaderPath, folder },
  )
  assert.deepEqual(
    findYarnPnpProject(
      [folder],
      (candidate) => candidate === pnpJsPath || candidate === loaderPath,
    ),
    { pnpPath: pnpJsPath, loaderPath, folder },
  )
  assert.equal(
    findYarnPnpProject([folder], (candidate) => candidate === pnpPath),
    undefined,
  )
})

test('finds a development server binary in a sibling checkout', () => {
  const extensionPath = path.resolve('repo', 'oxstyle-vscode')
  const devCandidates = devServerCandidates(extensionPath, hostPlatform)
  assert.equal(
    devCandidates[0],
    path.join(path.resolve('repo'), 'oxstyle', 'target', 'release', exe),
  )
  assert.equal(
    findDevServer(extensionPath, hostPlatform, (candidate) => candidate === devCandidates[0]),
    devCandidates[0],
  )
})

test('falls back to oxstyle on PATH', async () => {
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [],
    platform: hostPlatform,
    exists: () => false,
    globalNodeModules: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, pathCommand)
  assert.equal(result.options.shell, hostPlatform === 'win32' ? true : undefined)
  assert.deepEqual(result.args, ['--lsp'])
})

test('maps a launch to language client executable options', () => {
  const launch: ServerLaunch = {
    kind: 'executable',
    command: '/bin/oxstyle',
    args: ['--lsp'],
    options: { env: {}, cwd: '/repo' },
  }
  const options = toLanguageClientServerOptions(launch)
  assert.equal(options.command, '/bin/oxstyle')
  assert.deepEqual(options.args, ['--lsp'])
  assert.equal(options.options?.cwd, '/repo')
})
