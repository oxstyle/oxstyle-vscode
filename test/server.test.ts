import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
  findYarnPnpProject,
  isServerError,
  resolveServer,
  toLanguageClientServerOptions,
} from '../src/server.ts'

const hostPlatform = process.platform
const exe = executableName(hostPlatform)
const isWindowsHost = hostPlatform === 'win32'

function quoted(command: string): string {
  return isWindowsHost ? `"${command}"` : command
}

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
    serverPath: '${workspaceFolder}/bin/${env:OXSTYLE_BIN}',
    env: { OXSTYLE_BIN: exe },
    logLevel: 'debug',
    platform: hostPlatform,
    exists: (candidate) => candidate === expected,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, quoted(expected))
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

test('resolves a configured Windows executable without the exe suffix', async () => {
  const folder = path.resolve('workspace')
  const expected = path.join(folder, 'bin', 'oxstyle.exe')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: '${workspaceFolder}/bin/oxstyle',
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
  assert.equal(result.options.env.ELECTRON_RUN_AS_NODE, undefined)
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

test('ignores an unsafe configured server path and falls through', async () => {
  const folder = path.resolve('workspace')
  const pathDir = path.resolve('bin')
  const pathBin = path.join(pathDir, isWindowsHost ? 'oxstyle.exe' : 'oxstyle')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    serverPath: 'bad & command',
    env: { PATH: pathDir },
    platform: hostPlatform,
    exists: (candidate) => candidate === pathBin,
    globalNodeModules: () => undefined,
    resolvePackageBin: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, quoted(pathBin))
})

test('resolves a workspace bin before package resolution', async () => {
  const folder = path.resolve('workspace')
  const bin = path.join(
    folder,
    'node_modules',
    '.bin',
    isWindowsHost ? 'oxstyle.exe' : 'oxstyle',
  )
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    exists: (candidate) => candidate === bin,
    resolvePackageBin: () => {
      throw new Error('package resolution should not run')
    },
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, quoted(bin))
  assert.equal(result.options.cwd, folder)
})

test('searches package.json directories for workspace bins', async () => {
  const repo = path.resolve('repo')
  const packageDir = path.join(repo, 'packages', 'app')
  const bin = path.join(packageDir, 'node_modules', '.bin', 'oxstyle')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [repo],
    packageJsonDirs: [packageDir],
    platform: 'linux',
    exists: (candidate) => candidate === bin,
    resolvePackageBin: () => {
      throw new Error('package resolution should not run')
    },
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, bin)
  assert.equal(result.options.cwd, repo)
})

test('resolves a workspace package through package bin resolution', async () => {
  const folder = path.resolve('workspace')
  const script = path.join(folder, 'node_modules', 'oxstyle', 'src-js', 'cli.js')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    env: {},
    exists: () => false,
    resolvePackageBin: async (binaryName, folders) => {
      assert.equal(binaryName, 'oxstyle')
      assert.deepEqual(folders, [folder])
      return script
    },
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'node')
  assert.equal(result.command, 'node')
  assert.deepEqual(result.args, [script, '--lsp'])
  assert.equal(result.options.cwd, folder)
  assert.equal(result.options.env.ELECTRON_RUN_AS_NODE, undefined)
})

test('uses the extension host executable when useExecPath is enabled', async () => {
  const folder = path.resolve('workspace')
  const script = path.join(folder, 'node_modules', 'oxstyle', 'src-js', 'cli.js')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    env: {},
    nodePath: '/electron',
    useExecPath: true,
    exists: () => false,
    resolvePackageBin: () => script,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'node')
  assert.equal(result.command, '/electron')
  assert.equal(result.options.env.ELECTRON_RUN_AS_NODE, '1')
})

test('resolves a Yarn PnP workspace package with the PnP runtime', async () => {
  const folder = path.resolve('workspace')
  const extensionPath = path.resolve('extension')
  const pnpPath = path.join(folder, '.pnp.cjs')
  const loaderPath = path.join(folder, '.pnp.loader.mjs')
  const script = path.join(folder, 'yarn-cache', 'oxstyle', 'src-js', 'cli.js')
  const result = await resolveServer({
    extensionPath,
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: (candidate) => candidate === pnpPath || candidate === loaderPath,
    resolvePackageBin: () => undefined,
    resolveYarnPnp: async (context) => {
      assert.deepEqual(context.project, { pnpPath, loaderPath, folder })
      assert.equal(context.extensionPath, extensionPath)
      return script
    },
  })
  assert.ok(!isServerError(result))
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

test('resolves a Yarn PnP package by loading the PnP API', async () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'oxstyle-pnp-'))
  try {
    const workspace = path.join(temp, 'workspace')
    const extension = path.join(temp, 'extension')
    const packageDir = path.join(temp, 'cache', 'node_modules', 'oxstyle')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(extension, { recursive: true })
    mkdirSync(path.join(packageDir, 'src-js'), { recursive: true })
    writeFileSync(path.join(extension, 'package.json'), '{}')
    writeFileSync(
      path.join(packageDir, 'package.json'),
      JSON.stringify({ name: 'oxstyle', bin: { oxstyle: 'src-js/cli.js' } }),
    )
    const main = path.join(packageDir, 'src-js', 'index.js')
    writeFileSync(main, '')
    writeFileSync(
      path.join(workspace, '.pnp.cjs'),
      `module.exports = { resolveRequest(request) { return request === 'oxstyle' ? ${JSON.stringify(main)} : null } }\n`,
    )
    writeFileSync(path.join(workspace, '.pnp.loader.mjs'), '')

    const result = await resolveServer({
      extensionPath: extension,
      workspaceFolders: [workspace],
      platform: 'linux',
      nodePath: '/node',
      env: {},
      exists: existsSync,
    })
    assert.ok(!isServerError(result))
    assert.equal(result.kind, 'node')
    assert.deepEqual(result.args, [
      '--require',
      path.join(workspace, '.pnp.cjs'),
      '--experimental-loader',
      pathToFileURL(path.join(workspace, '.pnp.loader.mjs')).href,
      path.join(packageDir, 'src-js', 'cli.js'),
      '--lsp',
    ])
    assert.equal(result.options.cwd, workspace)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('falls through when Yarn PnP does not resolve oxstyle', async () => {
  const folder = path.resolve('workspace')
  const pathDir = path.resolve('bin')
  const pathBin = path.join(pathDir, isWindowsHost ? 'oxstyle.exe' : 'oxstyle')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    env: { PATH: pathDir },
    exists: (candidate) =>
      candidate === path.join(folder, '.pnp.cjs') ||
      candidate === path.join(folder, '.pnp.loader.mjs') ||
      candidate === pathBin,
    resolvePackageBin: () => undefined,
    resolveYarnPnp: () => undefined,
    globalNodeModules: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, quoted(pathBin))
  assert.equal(result.options.shell, isWindowsHost ? true : undefined)
})

test('resolves a global package through package bin resolution', async () => {
  const folder = path.resolve('workspace')
  const globalRoot = path.resolve('global-root')
  const script = path.join(globalRoot, 'oxstyle', 'src-js', 'cli.js')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: () => false,
    globalNodeModules: async () => [path.resolve('other-root'), globalRoot],
    resolvePackageBin: async (binaryName) => {
      assert.equal(binaryName, 'oxstyle')
      return undefined
    },
  })
  assert.ok(isServerError(result))

  const fromGlobal = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [folder],
    platform: hostPlatform,
    nodePath: '/node',
    exists: () => false,
    globalNodeModules: async () => [path.resolve('other-root'), globalRoot],
    resolvePackageBin: async (binaryName, folders) => {
      assert.equal(binaryName, 'oxstyle')
      if (folders.includes(globalRoot)) return script
      return undefined
    },
  })
  assert.ok(!isServerError(fromGlobal))
  assert.equal(fromGlobal.kind, 'node')
  assert.equal(fromGlobal.command, '/node')
  assert.deepEqual(fromGlobal.args, [script, '--lsp'])
  assert.equal(fromGlobal.options.cwd, folder)
})

test('finds a Yarn PnP project from a parent directory', async () => {
  const repo = path.resolve('repo')
  const folder = path.join(repo, 'packages', 'app')
  const pnpPath = path.join(repo, '.pnp.cjs')
  const pnpJsPath = path.join(repo, '.pnp.js')
  const loaderPath = path.join(repo, '.pnp.loader.mjs')
  assert.deepEqual(
    await findYarnPnpProject(
      [folder],
      (candidate) => candidate === pnpPath || candidate === loaderPath,
    ),
    { pnpPath, loaderPath, folder },
  )
  assert.deepEqual(
    await findYarnPnpProject(
      [folder],
      (candidate) => candidate === pnpJsPath || candidate === loaderPath,
    ),
    { pnpPath: pnpJsPath, loaderPath, folder },
  )
  assert.equal(
    await findYarnPnpProject([folder], (candidate) => candidate === pnpPath),
    undefined,
  )
})

test('finds a development server binary in a sibling checkout', async () => {
  const extensionPath = path.resolve('repo', 'oxstyle-vscode')
  const devCandidates = devServerCandidates(extensionPath, hostPlatform)
  assert.equal(
    devCandidates[0],
    path.join(path.resolve('repo'), 'oxstyle', 'target', 'release', exe),
  )
  assert.equal(
    await findDevServer(extensionPath, hostPlatform, (candidate) => candidate === devCandidates[0]),
    devCandidates[0],
  )
})

test('finds oxstyle on PATH', async () => {
  const pathDir = path.resolve('bin')
  const expected = path.join(pathDir, isWindowsHost ? 'oxstyle.exe' : 'oxstyle')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [],
    platform: hostPlatform,
    env: { PATH: pathDir },
    exists: (candidate) => candidate === expected,
    globalNodeModules: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, quoted(expected))
  assert.equal(result.options.shell, isWindowsHost ? true : undefined)
  assert.deepEqual(result.args, ['--lsp'])
})

test('finds a Windows cmd shim on PATH', async () => {
  const pathDir = path.resolve('bin')
  const expected = path.join(pathDir, 'oxstyle.cmd')
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [],
    platform: 'win32',
    env: { PATH: pathDir },
    exists: (candidate) => candidate === expected,
    globalNodeModules: () => undefined,
  })
  assert.ok(!isServerError(result))
  assert.equal(result.kind, 'executable')
  assert.equal(result.command, `"${expected}"`)
  assert.equal(result.options.shell, true)
})

test('reports a missing server when nothing is found', async () => {
  const result = await resolveServer({
    extensionPath: path.resolve('extension'),
    workspaceFolders: [],
    platform: hostPlatform,
    env: {},
    exists: () => false,
    globalNodeModules: () => undefined,
  })
  assert.ok(isServerError(result))
  assert.match(result.error, /Unable to find an oxstyle server/)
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
