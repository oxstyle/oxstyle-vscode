import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import type { Executable } from 'vscode-languageclient/node'

import {
  loadPnpApi,
  replaceTargetFromMainToBin,
  resolvePackageBin as resolveNodePackageBin,
} from './packageResolution.ts'
import { substitutePathVariables, validateSafeBinaryPath } from './pathVariables.ts'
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

export type FileExists = (candidate: string) => MaybePromise<boolean>

export type PackageBinResolver = (
  binaryName: string,
  searchFolders: readonly string[],
) => MaybePromise<string | undefined>

const fileIsMissing: FileExists = () => false

/**
 * Inputs for {@link resolveServer}.
 *
 * Defaults come from the host. Tests inject `exists`, `platform`,
 * `globalNodeModules`, `packageJsonDirs`, `resolvePackageBin` and
 * `resolveYarnPnp` to exercise lookup order without touching the filesystem,
 * spawning processes or depending on the host platform. `nodePath` overrides
 * the Node executable used for JS modules.
 */
export interface ResolveServerInput {
  extensionPath?: string
  workspaceFolders?: readonly string[]
  packageJsonDirs?: readonly string[]
  serverPath?: string | null
  runtime?: string | null
  useExecPath?: boolean
  execArgv?: readonly string[] | null
  logLevel?: ServerLogLevel | null
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  cwd?: string
  nodePath?: string
  trusted?: boolean
  exists?: FileExists
  globalNodeModules?: (
    env: NodeJS.ProcessEnv,
  ) => MaybePromise<string | readonly string[] | undefined>
  resolvePackageBin?: PackageBinResolver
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

export interface YarnPnpProject {
  pnpPath: string
  loaderPath: string
  folder: string
}

export interface PnpResolutionContext {
  project: YarnPnpProject
  extensionPath: string
}

/**
 * Walks each workspace folder upward and returns the first ancestor containing
 * a Yarn PnP runtime and its ESM loader.
 *
 * The returned `folder` stays the original workspace folder so resolution and
 * the language server run with the workspace as cwd.
 */
export async function findYarnPnpProject(
  folders: readonly string[] = [],
  exists: FileExists = fileIsMissing,
): Promise<YarnPnpProject | undefined> {
  for (const folder of folders) {
    if (typeof folder !== 'string' || folder.length === 0) continue
    let foundPnp = false
    for (const directory of ancestorDirectories(folder)) {
      for (const name of ['.pnp.cjs', '.pnp.js']) {
        const pnpPath = path.join(directory, name)
        if (!(await exists(pnpPath))) continue
        foundPnp = true
        const loaderPath = path.join(directory, '.pnp.loader.mjs')
        if (await exists(loaderPath)) return { pnpPath, loaderPath, folder }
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

export async function findDevServer(
  extensionPath: string,
  platform: NodeJS.Platform,
  exists: FileExists = fileIsMissing,
): Promise<string | undefined> {
  for (const candidate of devServerCandidates(extensionPath, platform)) {
    if (await exists(candidate)) return candidate
  }
  return undefined
}

function nodeModulesBinCandidates(
  folder: string,
  binaryName: string,
  platform: NodeJS.Platform,
): string[] {
  const basePath = path.join(folder, 'node_modules', '.bin', binaryName)
  return platform === 'win32' ? [`${basePath}.exe`] : [basePath]
}

async function findNodeModulesBin(
  folders: readonly string[],
  binaryName: string,
  platform: NodeJS.Platform,
  exists: FileExists,
): Promise<string | undefined> {
  for (const folder of folders) {
    if (typeof folder !== 'string' || folder.length === 0) continue
    for (const candidate of nodeModulesBinCandidates(folder, binaryName, platform)) {
      if (await exists(candidate)) return candidate
    }
  }
  return undefined
}

function pathExecutableNames(binaryName: string, platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    return [`${binaryName}.exe`, `${binaryName}.cmd`, `${binaryName}.bat`]
  }
  return [binaryName]
}

async function findBinaryOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: FileExists,
): Promise<string | undefined> {
  const rawPath = env.PATH ?? env.Path
  if (!rawPath) return undefined
  const delimiter = platform === 'win32' ? ';' : ':'
  for (const entry of rawPath.split(delimiter)) {
    if (!entry) continue
    for (const name of pathExecutableNames(binaryName, platform)) {
      const candidate = path.join(entry, name)
      if (await exists(candidate)) return candidate
    }
  }
  return undefined
}

function resolveBinFromMainPath(mainPath: string, binaryName: string): string | undefined {
  try {
    return replaceTargetFromMainToBin(mainPath, binaryName)
  } catch {
    // Yarn PnP archives cannot be read as ordinary files outside the project
    // working directory, so fall back to the package layout for our CLI.
    if (binaryName === 'oxstyle' && mainPath.endsWith(path.join('src-js', 'index.js'))) {
      return path.join(path.dirname(mainPath), 'cli.js')
    }
    return undefined
  }
}

function defaultResolveYarnPnp(context: PnpResolutionContext): string | undefined {
  const pnpApi = loadPnpApi(context.project.pnpPath, context.extensionPath)
  if (!pnpApi) return undefined

  const roots = new Set([
    path.resolve(context.project.folder),
    path.resolve(path.dirname(context.project.pnpPath)),
  ])
  for (const root of roots) {
    try {
      const issuer = root.endsWith(path.sep) ? root : `${root}${path.sep}`
      const resolvedMain = pnpApi.resolveRequest('oxstyle', issuer)
      if (!resolvedMain) continue
      return resolveBinFromMainPath(resolvedMain, 'oxstyle')
    } catch {
      // Try the next issuer root before giving up.
    }
  }
  return undefined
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

function defaultGlobalNodeModules(env: NodeJS.ProcessEnv): Promise<readonly string[]> {
  cachedGlobalNodeModules ??= discoverGlobalNodeModules(env)
  return cachedGlobalNodeModules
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

function prependNodeDirectory(env: NodeJS.ProcessEnv, command: string): void {
  if (!path.isAbsolute(command)) return
  const directory = path.dirname(command)
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      env[key] = `${directory}${path.delimiter}${env[key] ?? ''}`
      return
    }
  }
  env.PATH = `${directory}${path.delimiter}`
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
  const useExecPath = input.useExecPath === true
  const runtime = normalizeString(input.runtime)
  const command = useExecPath
    ? (input.nodePath ?? process.execPath)
    : (runtime || input.nodePath || 'node')
  const env = baseEnv(input)
  if (useExecPath) {
    // VS Code's extension host executable is Electron. Forking it as Node needs
    // these variables; plain Node ignores them.
    env.ELECTRON_RUN_AS_NODE = env.ELECTRON_RUN_AS_NODE ?? '1'
    env.ELECTRON_NO_ASAR = env.ELECTRON_NO_ASAR ?? '1'
  }
  prependNodeDirectory(env, command)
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

async function classifyConfiguredTarget(
  expanded: string,
  folder: string,
  platform: NodeJS.Platform,
  exists: FileExists,
): Promise<ConfiguredTarget> {
  const resolved = path.resolve(folder, expanded)
  const isBareCommand = !/[\\/]/.test(expanded) && !path.isAbsolute(expanded)
  if (isBareCommand && !(await exists(resolved))) {
    return { kind: 'command', name: expanded }
  }
  if (!(await exists(resolved))) {
    if (platform === 'win32' && !resolved.toLowerCase().endsWith('.exe')) {
      const executable = `${resolved}.exe`
      if (await exists(executable)) {
        return { kind: 'executable', path: executable }
      }
    }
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

async function configuredLaunch(
  expanded: string,
  input: ResolveServerInput,
  cwd: string | undefined,
  folder: string,
  platform: NodeJS.Platform,
  exists: FileExists,
): Promise<ServerResolution> {
  const target = await classifyConfiguredTarget(expanded, folder, platform, exists)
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
  const exists: FileExists = input.exists ?? fileIsMissing
  const workspaceFolders = (input.workspaceFolders ?? [])
    .filter((folder): folder is string => typeof folder === 'string' && folder.length > 0)
    .map((folder) => path.resolve(folder))
  const packageJsonDirs = (input.packageJsonDirs ?? [])
    .filter((folder): folder is string => typeof folder === 'string' && folder.length > 0)
    .map((folder) => path.resolve(folder))
  const cwd = input.cwd ?? workspaceFolders[0]
  const folder = workspaceFolders[0] ?? cwd ?? process.cwd()
  const env = input.env ?? process.env
  const rawRuntime = normalizeString(input.runtime)
  const expandedRuntime = rawRuntime
    ? substitutePathVariables(rawRuntime, folder, env)
    : ''
  const runtime =
    expandedRuntime && validateSafeBinaryPath(expandedRuntime) ? expandedRuntime : null
  const normalizedInput: ResolveServerInput = {
    ...input,
    runtime,
  }
  const extensionPath = input.extensionPath ?? process.cwd()
  const resolvePackageBin: PackageBinResolver =
    input.resolvePackageBin ??
    ((binaryName, searchFolders) =>
      resolveNodePackageBin(binaryName, searchFolders, extensionPath))

  const configuredPath = normalizeString(input.serverPath)
  const expandedConfiguredPath = configuredPath
    ? substitutePathVariables(configuredPath, folder, env)
    : ''
  if (expandedConfiguredPath && validateSafeBinaryPath(expandedConfiguredPath)) {
    return await configuredLaunch(
      expandedConfiguredPath,
      normalizedInput,
      cwd,
      folder,
      platform,
      exists,
    )
  }

  const workspaceBin =
    (await findNodeModulesBin(workspaceFolders, 'oxstyle', platform, exists)) ??
    (await findNodeModulesBin(packageJsonDirs, 'oxstyle', platform, exists))
  if (workspaceBin) {
    return executableLaunch(workspaceBin, normalizedInput, cwd)
  }

  const workspaceScript = await resolvePackageBin('oxstyle', workspaceFolders)
  if (workspaceScript) {
    return nodeLaunch(workspaceScript, normalizedInput, cwd)
  }

  const pnp = await findYarnPnpProject(workspaceFolders, exists)
  if (pnp) {
    const resolveYarnPnp = input.resolveYarnPnp ?? defaultResolveYarnPnp
    const script = await resolveYarnPnp({ project: pnp, extensionPath })
    if (script) {
      return nodeLaunch(script, normalizedInput, pnp.folder, [
        '--require',
        pnp.pnpPath,
        '--experimental-loader',
        pathToFileURL(pnp.loaderPath).href,
      ])
    }
  }

  const development = await findDevServer(extensionPath, platform, exists)
  if (development) {
    return executableLaunch(development, normalizedInput, cwd)
  }

  const globalResolver = input.globalNodeModules ?? defaultGlobalNodeModules
  const resolvedGlobalRoots = await globalResolver(env)
  const globalRoots =
    typeof resolvedGlobalRoots === 'string'
      ? [resolvedGlobalRoots]
      : (resolvedGlobalRoots ?? [])
  const globalBin = await findNodeModulesBin(globalRoots, 'oxstyle', platform, exists)
  if (globalBin) {
    return executableLaunch(globalBin, normalizedInput, cwd)
  }
  const globalScript = await resolvePackageBin('oxstyle', globalRoots)
  if (globalScript) {
    return nodeLaunch(globalScript, normalizedInput, cwd)
  }

  const pathBin = await findBinaryOnPath('oxstyle', env, platform, exists)
  if (pathBin) {
    return executableLaunch(pathBin, normalizedInput, cwd)
  }

  return {
    error:
      'Unable to find an oxstyle server. Install the oxstyle package in the workspace or globally, add oxstyle to PATH, or set oxstyle.serverPath.',
  }
}

/** Drops the resolution tag and returns the fields `LanguageClient` consumes. */
export function toLanguageClientServerOptions(launch: ServerLaunch): Executable {
  return {
    command: launch.command,
    args: launch.args,
    options: launch.options,
  }
}
