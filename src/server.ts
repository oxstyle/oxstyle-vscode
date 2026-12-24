import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import type { Executable } from 'vscode-languageclient/node'

import { runCommand } from './runCommand.ts'

/** Arguments every launched server executable or module receives. */
export const SERVER_ARGS = ['--lsp']

export const SERVER_LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const

export type ServerLogLevel = (typeof SERVER_LOG_LEVELS)[number]

export function parseLogLevel(value: unknown): ServerLogLevel | undefined {
  return typeof value === 'string' &&
    (SERVER_LOG_LEVELS as readonly string[]).includes(value)
    ? (value as ServerLogLevel)
    : undefined
}

export interface ServerLaunchOptions {
  env: NodeJS.ProcessEnv
  cwd?: string
  shell?: boolean
}

export interface ServerLaunch {
  kind: 'executable' | 'node'
  command: string
  args: string[]
  options: ServerLaunchOptions
}

/**
 * Resolution failure reported instead of falling back to another server.
 *
 * An explicitly configured path wins over every automatic lookup, so a typo
 * should surface to the user rather than silently launching a different server.
 */
export interface ServerError {
  error: string
}

export type ServerResolution = ServerLaunch | ServerError

type MaybePromise<T> = T | Promise<T>

/**
 * Inputs for {@link resolveServer}.
 *
 * Defaults come from the host. Tests inject `exists`, `platform`,
 * `globalNodeModules` and `resolveYarnPnp` to exercise lookup order without
 * touching the filesystem, spawning processes or depending on the host platform.
 * `nodePath` overrides the Node executable used for JS modules.
 */
export interface ResolveServerInput {
  extensionPath?: string
  workspaceFolders?: readonly string[]
  serverPath?: string | null
  runtime?: string | null
  execArgv?: readonly string[] | null
  logLevel?: ServerLogLevel | null
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  cwd?: string
  nodePath?: string
  trusted?: boolean
  exists?: (candidate: string) => boolean
  globalNodeModules?: (
    env: NodeJS.ProcessEnv,
  ) => MaybePromise<string | readonly string[] | undefined>
  resolveYarnPnp?: (context: PnpResolutionContext) => MaybePromise<string | undefined>
}

export function isServerError(result: ServerResolution): result is ServerError {
  return 'error' in result
}

export function executableName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'oxstyle.exe' : 'oxstyle'
}

/**
 * Replaces every `${workspaceFolder}` placeholder; an undefined folder becomes
 * an empty string.
 */
export function expandWorkspaceFolder(value: string, folder: string | undefined): string {
  return value.replaceAll('${workspaceFolder}', folder ?? '')
}

/**
 * Returns `start` and each ancestor directory up to the filesystem root,
 * nearest first.
 */
export function ancestorDirectories(start: string): string[] {
  const directories: string[] = []
  let current = path.resolve(start)
  for (;;) {
    directories.push(current)
    const parent = path.dirname(current)
    if (parent === current) return directories
    current = parent
  }
}

function workspaceCliPath(folder: string): string {
  return path.join(folder, 'node_modules', 'oxstyle', 'src-js', 'cli.js')
}

export interface WorkspaceServer {
  script: string
  folder: string
}

/**
 * Walks each workspace folder upward and returns the first ancestor containing
 * the workspace-installed `oxstyle` CLI.
 *
 * The returned `folder` stays the original workspace folder, not the ancestor
 * holding `node_modules`, so the language server runs with the workspace as cwd.
 */
export function findWorkspaceServer(
  folders: readonly string[] = [],
  exists: (candidate: string) => boolean = existsSync,
): WorkspaceServer | undefined {
  for (const folder of folders) {
    if (typeof folder !== 'string' || folder.length === 0) continue
    for (const directory of ancestorDirectories(folder)) {
      const candidate = workspaceCliPath(directory)
      if (exists(candidate)) return { script: candidate, folder }
    }
  }
  return undefined
}

export interface YarnPnpProject {
  pnpPath: string
  loaderPath: string
  folder: string
}

export interface PnpResolutionContext {
  project: YarnPnpProject
  command: string
  env: NodeJS.ProcessEnv
}

/**
 * Walks each workspace folder upward and returns the first ancestor containing
 * a Yarn PnP runtime and its ESM loader.
 *
 * The returned `folder` stays the original workspace folder so resolution and
 * the language server run with the workspace as cwd.
 */
export function findYarnPnpProject(
  folders: readonly string[] = [],
  exists: (candidate: string) => boolean = existsSync,
): YarnPnpProject | undefined {
  for (const folder of folders) {
    if (typeof folder !== 'string' || folder.length === 0) continue
    let foundPnp = false
    for (const directory of ancestorDirectories(folder)) {
      for (const name of ['.pnp.cjs', '.pnp.js']) {
        const pnpPath = path.join(directory, name)
        if (!exists(pnpPath)) continue
        foundPnp = true
        const loaderPath = path.join(directory, '.pnp.loader.mjs')
        if (exists(loaderPath)) return { pnpPath, loaderPath, folder }
      }
      if (foundPnp) break
    }
  }
  return undefined
}

/**
 * Cargo outputs in a sibling `oxstyle` core checkout next to this repository.
 * Release builds win over debug builds.
 */
export function devServerCandidates(extensionPath: string, platform: NodeJS.Platform): string[] {
  const exe = executableName(platform)
  const core = path.join(path.resolve(extensionPath, '..'), 'oxstyle')
  return [path.join(core, 'target', 'release', exe), path.join(core, 'target', 'debug', exe)]
}

export function findDevServer(
  extensionPath: string,
  platform: NodeJS.Platform,
  exists: (candidate: string) => boolean = existsSync,
): string | undefined {
  for (const candidate of devServerCandidates(extensionPath, platform)) {
    if (exists(candidate)) return candidate
  }
  return undefined
}

async function resolveYarnEntry(
  context: PnpResolutionContext,
  cwd: string,
): Promise<string | undefined> {
  const output = await runCommand(
    context.command,
    [
      '--require',
      context.project.pnpPath,
      '-e',
      "process.stdout.write(require.resolve('oxstyle'))",
    ],
    {
      cwd,
      env: context.env,
      timeoutMs: 10_000,
    },
  )
  const entry = output?.trim()
  return entry || undefined
}

async function defaultResolveYarnPnp(context: PnpResolutionContext): Promise<string | undefined> {
  const projectRoot = path.dirname(context.project.pnpPath)
  const entry =
    (await resolveYarnEntry(context, context.project.folder)) ??
    (projectRoot === context.project.folder
      ? undefined
      : await resolveYarnEntry(context, projectRoot))
  return entry ? path.join(path.dirname(entry), 'cli.js') : undefined
}

let cachedGlobalNodeModules: Promise<readonly string[]> | undefined

export function clearGlobalNodeModulesCache(): void {
  cachedGlobalNodeModules = undefined
}

function expandGlobalRoots(roots: readonly string[]): string[] {
  const expanded = new Set<string>()
  for (const rawRoot of roots) {
    const root = rawRoot.trim()
    if (!root) continue
    expanded.add(root)
    if (!path.basename(root).startsWith('v')) continue
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.isSymbolicLink()) {
          expanded.add(path.join(root, entry.name))
        }
      }
    } catch {
      // Missing or inaccessible pnpm global roots contribute only the root itself.
    }
  }
  return [...expanded]
}

function defaultGlobalNodeModules(env: NodeJS.ProcessEnv): Promise<readonly string[]> {
  cachedGlobalNodeModules ??= discoverGlobalNodeModules(env)
  return cachedGlobalNodeModules
}

function packageManagerRootCommand(
  manager: 'npm' | 'pnpm',
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    return {
      command: env.ComSpec ?? process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', `${manager} root -g`],
    }
  }
  return { command: manager, args: ['root', '-g'] }
}

async function discoverGlobalNodeModules(env: NodeJS.ProcessEnv): Promise<readonly string[]> {
  const options = {
    timeoutMs: 2_000,
    env,
  }
  const npm = packageManagerRootCommand('npm', env)
  const pnpm = packageManagerRootCommand('pnpm', env)
  const [npmRoot, pnpmRoot] = await Promise.all([
    runCommand(npm.command, npm.args, options),
    runCommand(pnpm.command, pnpm.args, options),
  ])
  const home = env.HOME ?? env.USERPROFILE ?? homedir()
  const bunRoot = path.join(home, '.bun', 'install', 'global', 'node_modules')
  return expandGlobalRoots(
    [npmRoot, pnpmRoot, bunRoot].filter(
      (root): root is string => typeof root === 'string' && root.trim().length > 0,
    ),
  )
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function normalizeString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function baseEnv(input: ResolveServerInput): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(input.env ?? process.env) }
  if (input.logLevel) {
    env.OXSTYLE_LOG_LEVEL = input.logLevel
  }
  return env
}

function optionsFor(env: NodeJS.ProcessEnv, cwd: string | undefined): ServerLaunchOptions {
  return cwd ? { env, cwd } : { env }
}

function executableLaunch(
  command: string,
  input: ResolveServerInput,
  cwd: string | undefined,
): ServerLaunch {
  const isWindows = (input.platform ?? process.platform) === 'win32'
  const launchCommand = isWindows ? `"${command}"` : command
  const options = optionsFor(baseEnv(input), cwd)
  if (isWindows) {
    // npm, pnpm and Yarn expose Windows package scripts as `.cmd` shims, which
    // can only be started through a shell.
    options.shell = true
  }
  return {
    kind: 'executable',
    command: launchCommand,
    args: [...SERVER_ARGS],
    options,
  }
}

function nodeRuntime(input: ResolveServerInput): { command: string; env: NodeJS.ProcessEnv } {
  const runtime = normalizeString(input.runtime)
  const command = runtime || input.nodePath || process.execPath
  const env = baseEnv(input)
  if (!runtime) {
    // VS Code's extension host executable is Electron. Forking it as Node needs
    // these variables; plain Node ignores them.
    env.ELECTRON_RUN_AS_NODE = env.ELECTRON_RUN_AS_NODE ?? '1'
    env.ELECTRON_NO_ASAR = env.ELECTRON_NO_ASAR ?? '1'
  }
  return { command, env }
}

function nodeLaunch(
  script: string,
  input: ResolveServerInput,
  cwd: string | undefined,
  nodeArgs: readonly string[] = [],
): ServerLaunch {
  const { command, env } = nodeRuntime(input)
  const args = [
    ...nodeArgs,
    ...normalizeStringList(input.execArgv),
    script,
    ...SERVER_ARGS,
  ]
  return {
    kind: 'node',
    command,
    args,
    options: optionsFor(env, cwd),
  }
}

type ConfiguredTarget =
  | { kind: 'command'; name: string }
  | { kind: 'module'; path: string }
  | { kind: 'executable'; path: string }
  | { kind: 'missing'; configured: string }

function classifyConfiguredTarget(
  expanded: string,
  folder: string,
  exists: (candidate: string) => boolean,
): ConfiguredTarget {
  const resolved = path.resolve(folder, expanded)
  const isBareCommand = !/[\\/]/.test(expanded) && !path.isAbsolute(expanded)
  if (isBareCommand && !exists(resolved)) {
    return { kind: 'command', name: expanded }
  }
  if (!exists(resolved)) {
    return { kind: 'missing', configured: expanded }
  }
  if (/\.(?:c|m)?js$/i.test(resolved)) {
    return { kind: 'module', path: resolved }
  }
  return { kind: 'executable', path: resolved }
}

function launchConfiguredTarget(
  target: ConfiguredTarget,
  input: ResolveServerInput,
  cwd: string | undefined,
): ServerResolution {
  switch (target.kind) {
    case 'command':
      return executableLaunch(target.name, input, cwd)
    case 'module':
      return nodeLaunch(target.path, input, cwd)
    case 'executable':
      return executableLaunch(target.path, input, cwd)
    case 'missing':
      return { error: `Configured oxstyle.serverPath does not exist: ${target.configured}` }
  }
}

function configuredLaunch(
  configuredPath: string,
  input: ResolveServerInput,
  cwd: string | undefined,
  workspaceFolders: readonly string[],
  exists: (candidate: string) => boolean,
): ServerResolution {
  const folder = workspaceFolders[0] ?? cwd ?? process.cwd()
  const expanded = expandWorkspaceFolder(configuredPath, folder)
  const target = classifyConfiguredTarget(expanded, folder, exists)
  return launchConfiguredTarget(target, input, cwd)
}

/**
 * Picks the first available server in configuration order.
 *
 * Lookup order: configured `serverPath`, workspace npm package, Yarn PnP
 * package, repository development build, global npm/pnpm/bun package, then
 * `oxstyle` on PATH. A configured path is authoritative: a missing path returns
 * an error instead of falling through.
 */
export async function resolveServer(input: ResolveServerInput): Promise<ServerResolution> {
  if (input.trusted === false) {
    return { error: 'oxstyle requires a trusted workspace to launch its language server.' }
  }

  const platform = input.platform ?? process.platform
  const exists = input.exists ?? existsSync
  const workspaceFolders = (input.workspaceFolders ?? [])
    .filter((folder): folder is string => typeof folder === 'string' && folder.length > 0)
    .map((folder) => path.resolve(folder))
  const cwd = input.cwd ?? workspaceFolders[0]
  const normalizedInput: ResolveServerInput = {
    ...input,
    nodePath: input.nodePath ?? process.execPath,
  }

  const configuredPath = normalizeString(input.serverPath)
  if (configuredPath.length > 0) {
    return configuredLaunch(configuredPath, normalizedInput, cwd, workspaceFolders, exists)
  }

  const workspace = findWorkspaceServer(workspaceFolders, exists)
  if (workspace) {
    return nodeLaunch(workspace.script, normalizedInput, workspace.folder)
  }

  const pnp = findYarnPnpProject(workspaceFolders, exists)
  if (pnp) {
    const runtime = nodeRuntime(normalizedInput)
    const resolveYarnPnp = input.resolveYarnPnp ?? defaultResolveYarnPnp
    const script = await resolveYarnPnp({
      project: pnp,
      command: runtime.command,
      env: runtime.env,
    })
    if (script) {
      return nodeLaunch(script, normalizedInput, pnp.folder, [
        '--require',
        pnp.pnpPath,
        '--experimental-loader',
        pathToFileURL(pnp.loaderPath).href,
      ])
    }
  }

  const extensionPath = input.extensionPath ?? process.cwd()
  const development = findDevServer(extensionPath, platform, exists)
  if (development) {
    return executableLaunch(development, normalizedInput, cwd)
  }

  const globalResolver = input.globalNodeModules ?? defaultGlobalNodeModules
  const resolvedGlobalRoots = await globalResolver(normalizedInput.env ?? process.env)
  const globalRoots =
    typeof resolvedGlobalRoots === 'string'
      ? [resolvedGlobalRoots]
      : (resolvedGlobalRoots ?? [])
  for (const root of globalRoots) {
    for (const base of [root, path.join(root, 'node_modules')]) {
      const script = path.join(base, 'oxstyle', 'src-js', 'cli.js')
      if (exists(script)) {
        return nodeLaunch(script, normalizedInput, cwd)
      }
    }
  }

  return executableLaunch('oxstyle', normalizedInput, cwd)
}

/** Drops the resolution tag and returns the fields `LanguageClient` consumes. */
export function toLanguageClientServerOptions(launch: ServerLaunch): Executable {
  return {
    command: launch.command,
    args: launch.args,
    options: launch.options,
  }
}
