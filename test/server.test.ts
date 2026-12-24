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

test('expands workspace folder placeholders and lists ancestor directories', () => {
  assert.equal(expandWorkspaceFolder('${workspaceFolder}/bin/oxstyle', '/repo'), '/repo/bin/oxstyle')
  assert.equal(expandWorkspaceFolder('${workspaceFolder}/x', undefined), '/x')

  const folder = path.resolve('repo', 'packages', 'app')
  const ancestors = ancestorDirectories(folder)
  assert.equal(ancestors[0], folder)
  assert.ok(ancestors.includes(path.dirname(folder)))
  assert.ok(ancestors.includes(path.parse(folder).root))
})

test('resolves a configured native executable relative to the workspace folder', () => {
  const folder = path.resolve('workspace')
  const expected = path.join(folder, 'bin', exe)
  const result = resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: '${workspaceFolder}/bin/' + exe,
    logLevel: 'debug',
    platform: hostPlatform,
    exists: (candidate) => candidate === expected,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, expected)
  assert.deepEqual(result.args, ['--lsp'])
  assert.equal(result.options.cwd, folder)
  assert.equal(result.options.env.OXSTYLE_LOG_LEVEL, 'debug')
})

test('resolves a configured JavaScript module with runtime and execArgv', () => {
  const folder = path.resolve('workspace')
  const script = path.join(folder, 'server.mjs')
  const result = resolveServer({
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

test('reports a missing configured server path', () => {
  const folder = path.resolve('workspace')
  const result = resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: './missing/oxstyle',
    platform: hostPlatform,
    exists: () => false,
  })
  assert.ok(isServerError(result))
  assert.match(result.error, /does not exist/)
})

test('omits OXSTYLE_LOG_LEVEL when inherited env has none configured', () => {
  const result = resolveServer({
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

test('prefers a workspace-installed oxstyle package over workspace fallbacks', () => {
  const folder = path.resolve('workspace')
  const cli = path.join(folder, 'node_modules', 'oxstyle', 'src-js', 'cli.js')
  const result = resolveServer({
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

test('resolves a Yarn PnP workspace package with the PnP runtime', () => {
  const folder = path.resolve('workspace')
  const pnpPath = path.join(folder, '.pnp.cjs')
  const loaderPath = path.join(folder, '.pnp.loader.mjs')
  const script = path.join(folder, 'yarn-cache', 'oxstyle', 'src-js', 'cli.js')
  let seenCommand: string | undefined
  const result = resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: (candidate) => candidate === pnpPath || candidate === loaderPath,
    resolveYarnPnp: (context) => {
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

test('falls through when Yarn PnP does not resolve oxstyle', () => {
  const folder = path.resolve('workspace')
  const result = resolveServer({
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
  assert.equal(result.command, 'oxstyle')
})

test('resolves a global npm package when no workspace package exists', () => {
  const folder = path.resolve('workspace')
  const globalRoot = path.resolve('npm-root')
  const cli = path.join(globalRoot, 'oxstyle', 'src-js', 'cli.js')
  const result = resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: (candidate) => candidate === cli,
    globalNodeModules: () => globalRoot,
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
  const loaderPath = path.join(repo, '.pnp.loader.mjs')
  assert.deepEqual(
    findYarnPnpProject(
      [folder],
      (candidate) => candidate === pnpPath || candidate === loaderPath,
    ),
    { pnpPath, loaderPath, folder },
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

test('falls back to oxstyle on PATH', () => {
  const result = resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [],
    platform: hostPlatform,
    exists: () => false,
    globalNodeModules: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, 'oxstyle')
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
