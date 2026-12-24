import * as path from 'node:path'
import process from 'node:process'

import * as vscode from 'vscode'
import { LanguageClient, State } from 'vscode-languageclient/node'
import type { LanguageClientOptions } from 'vscode-languageclient/node'

import {
  CLIENT_NAME,
  COMMAND_APPLY_AUTOFIX,
  COMMAND_EXECUTE_AUTOFIX,
  COMMAND_LINT_ALL_FILES,
  COMMAND_LINT_FILES,
  COMMAND_LINT_WORKSPACE_FOLDER,
  COMMAND_RESTART,
  COMMAND_SHOW_OUTPUT,
  DEFAULT_VALIDATE,
  LOCKFILE_WATCH_PATTERN,
  WATCH_PATTERNS,
  documentSelector,
  languageSelector,
  statusSeverity,
} from './config.ts'
import {
  isServerError,
  parseLogLevel,
  resolveServer,
  toLanguageClientServerOptions,
  type ServerLogLevel,
} from './server.ts'
import { getShellEnv } from './shellEnv.ts'

type ClientPhase = 'idle' | 'stopped' | 'starting' | 'running' | 'start-failed'
type RecreateReason = 'settings' | 'failed-start'

interface ClientLifecycle {
  phase: ClientPhase
  recreateFor: RecreateReason | null
}

interface RestartSettings {
  runtime: string | null
  useExecPath: boolean
  execArgv: string[] | null
  serverPath: string
  logLevel: ServerLogLevel | undefined
}

const OUTPUT_NAME = 'oxstyle'
const SETTINGS_SECTION = 'oxstyle'
const AUTOFIX_ERROR =
  'Failed to apply oxstyle fixes to the document. Please consider opening an issue with steps to reproduce.'
const LINT_FILES_ERROR =
  'Failed to lint files. Please consider opening an issue with steps to reproduce.'
const LINT_FOLDER_ERROR =
  'Failed to lint workspace folder. Please consider opening an issue with steps to reproduce.'

let client: LanguageClient | undefined
let outputChannel: vscode.LogOutputChannel | undefined
let statusItem: vscode.LanguageStatusItem | undefined
let extensionContext: vscode.ExtensionContext | undefined
let lifecycle: ClientLifecycle = { phase: 'idle', recreateFor: null }
let activated = false
const documentStatuses = new Map<string, number>()
const disposables: vscode.Disposable[] = []
let restartSnapshot: RestartSettings | undefined
let lockfileRestartTimer: ReturnType<typeof setTimeout> | undefined
let cachedWorkspacePackageJsonDirs: Promise<string[]> | undefined

function configuration(scope?: vscode.ConfigurationScope | null): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SETTINGS_SECTION, scope)
}

function isEnabled(): boolean {
  return configuration().get<boolean>('enable', true)
}

function validateLanguages(): unknown {
  return configuration().get('validate', DEFAULT_VALIDATE)
}

function writeLog(message: string): void {
  outputChannel?.appendLine(`[oxstyle] ${message}`)
}

function logError(error: unknown): void {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
  writeLog(message)
}

function showServerError(error: unknown): void {
  logError(error)
  const message = error instanceof Error ? error.message : String(error)
  void vscode.window.showErrorMessage(`oxstyle: ${message}`)
}

function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath)
}

async function fileExists(candidate: string): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(vscode.Uri.file(candidate))
    if ((stat.type & vscode.FileType.File) !== 0) return true
    return (
      (stat.type & vscode.FileType.SymbolicLink) !== 0 &&
      (stat.type & vscode.FileType.Directory) === 0
    )
  } catch {
    return false
  }
}

async function workspacePackageJsonDirs(): Promise<string[]> {
  if (!vscode.workspace.workspaceFolders?.length) return []
  cachedWorkspacePackageJsonDirs ??= Promise.resolve(
    vscode.workspace.findFiles('**/package.json', '**/node_modules/**'),
  ).then((files) => files.map((file) => path.dirname(file.fsPath)))
  return cachedWorkspacePackageJsonDirs
}

async function createClient(): Promise<LanguageClient> {
  if (!extensionContext) throw new Error('oxstyle extension is not activated')
  if (!outputChannel) throw new Error('oxstyle output channel is unavailable')
  if (!vscode.workspace.isTrusted) {
    throw new Error('oxstyle requires a trusted workspace to launch its language server.')
  }

  const settings = configuration()
  const shellEnv = await getShellEnv(process.env)
  const packageJsonDirs = await workspacePackageJsonDirs()
  const launch = await resolveServer({
    extensionPath: extensionContext.extensionPath,
    workspaceFolders: workspaceFolderPaths(),
    packageJsonDirs,
    serverPath: settings.get<string>('serverPath', ''),
    runtime: settings.get<string | null>('runtime', null),
    useExecPath: settings.get<boolean>('useExecPath', false),
    execArgv: settings.get<string[] | null>('execArgv', null),
    logLevel: parseLogLevel(settings.get('logLevel', 'info')),
    env: shellEnv,
    platform: process.platform,
    trusted: vscode.workspace.isTrusted,
    exists: fileExists,
  })
  if (isServerError(launch)) throw new Error(launch.error)

  writeLog(`Launching ${launch.command} ${launch.args.join(' ')}`)

  const serverOptions = toLanguageClientServerOptions(launch)
  const clientOptions: LanguageClientOptions = {
    documentSelector: documentSelector(),
    diagnosticCollectionName: 'oxstyle',
    outputChannel,
    synchronize: {
      fileEvents: WATCH_PATTERNS.map((pattern) =>
        vscode.workspace.createFileSystemWatcher(pattern),
      ),
    },
  }
  return new LanguageClient(CLIENT_NAME, serverOptions, clientOptions)
}

function clientPhaseFromState(state: State): ClientPhase {
  if (state === State.Running) return 'running'
  if (state === State.Stopped) return 'stopped'
  if (state === State.StartFailed) return 'start-failed'
  return 'starting'
}

function registerClientHandlers(current: LanguageClient): void {
  current.onDidChangeState((event) => {
    lifecycle = { ...lifecycle, phase: clientPhaseFromState(event.newState) }
    updateLanguageStatus()
  })

  current.onNotification('oxstyle/status', (params: unknown) => {
    if (
      params !== null &&
      typeof params === 'object' &&
      typeof (params as { uri?: unknown }).uri === 'string' &&
      typeof (params as { state?: unknown }).state === 'number'
    ) {
      const status = params as { uri: string; state: number }
      documentStatuses.set(status.uri, status.state)
      updateLanguageStatus()
    }
  })
}

async function startClient(): Promise<void> {
  if (!isEnabled()) return
  if (lifecycle.recreateFor) {
    await disposeClient()
    lifecycle = { phase: 'idle', recreateFor: null }
  }
  try {
    if (!client) {
      client = await createClient()
      registerClientHandlers(client)
    }
    await client.start()
    lifecycle = { phase: 'running', recreateFor: null }
  } catch (error) {
    const failed = client
    client = undefined
    lifecycle = { phase: 'start-failed', recreateFor: 'failed-start' }
    try {
      await failed?.dispose()
    } catch (cleanupError) {
      logError(cleanupError)
    }
    updateLanguageStatus()
    throw error
  }
}

async function stopClient(): Promise<void> {
  if (!client) return
  try {
    if (client.needsStop()) await client.stop()
  } catch (error) {
    if (!isInactiveClientError(error)) throw error
  }
  lifecycle = { ...lifecycle, phase: 'stopped' }
  updateLanguageStatus()
}

async function disposeClient(): Promise<void> {
  if (!client) return
  const current = client
  client = undefined
  try {
    if (current.needsStop()) await current.stop()
  } catch (error) {
    if (!isInactiveClientError(error)) throw error
  }
  try {
    await current.dispose()
  } catch (error) {
    if (!isInactiveClientError(error)) throw error
  }
  lifecycle = { phase: 'stopped', recreateFor: lifecycle.recreateFor }
  updateLanguageStatus()
}

// languageclient throws these when stop or dispose races an already-closed
// connection; callers treat them as a clean shutdown.
function isInactiveClientError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return (
    error.message.includes('connection got disposed') ||
    error.message.includes("can't be stopped")
  )
}

async function executeServerCommand(
  command: string,
  args: unknown[],
  errorMessage?: string,
): Promise<void> {
  if (!client) {
    if (errorMessage) await vscode.window.showErrorMessage(errorMessage)
    return
  }
  try {
    await client.sendRequest('workspace/executeCommand', {
      command,
      arguments: args,
    })
  } catch (error) {
    logError(error)
    if (errorMessage) await vscode.window.showErrorMessage(errorMessage)
  }
}

function registerCommands(): void {
  disposables.push(
    vscode.commands.registerCommand(COMMAND_EXECUTE_AUTOFIX, async () => {
      const editor = vscode.window.activeTextEditor
      if (!editor) return
      // Pass the document version so the server refuses to edit a buffer that
      // changed after the command was sent.
      await executeServerCommand(
        COMMAND_APPLY_AUTOFIX,
        [
          {
            uri: editor.document.uri.toString(),
            version: editor.document.version,
          },
        ],
        AUTOFIX_ERROR,
      )
    }),
    vscode.commands.registerCommand(COMMAND_RESTART, async () => {
      await restartClient()
    }),
    vscode.commands.registerCommand(COMMAND_LINT_ALL_FILES, async () => {
      await executeServerCommand(COMMAND_LINT_FILES, [], LINT_FILES_ERROR)
    }),
    vscode.commands.registerCommand(
      COMMAND_LINT_WORKSPACE_FOLDER,
      async (workspaceFolder?: vscode.WorkspaceFolder) => {
        const folder =
          workspaceFolder ??
          (vscode.workspace.workspaceFolders?.length === 1
            ? vscode.workspace.workspaceFolders[0]
            : await vscode.window.showWorkspaceFolderPick())
        if (!folder) return
        await executeServerCommand(
          COMMAND_LINT_FILES,
          [folder.uri.toString()],
          LINT_FOLDER_ERROR,
        )
      },
    ),
    vscode.commands.registerCommand(COMMAND_SHOW_OUTPUT, () => {
      outputChannel?.show()
    }),
  )
}

async function restartClient(): Promise<void> {
  try {
    await disposeClient()
  } catch (error) {
    if (!isInactiveClientError(error)) {
      showServerError(error)
      return
    }
  }
  documentStatuses.clear()
  lifecycle = { ...lifecycle, recreateFor: null }
  updateLanguageStatus()
  if (isEnabled()) {
    try {
      await startClient()
    } catch (error) {
      showServerError(error)
    }
  }
}

function createLanguageStatusItem(): vscode.LanguageStatusItem {
  const item = vscode.languages.createLanguageStatusItem(
    'oxstyle.languageStatus',
    languageSelector(validateLanguages()),
  )
  item.name = 'oxstyle'
  item.text = 'oxstyle'
  item.command = {
    title: 'Show oxstyle Output Channel',
    command: COMMAND_SHOW_OUTPUT,
  }
  item.severity = vscode.LanguageStatusSeverity.Information
  return item
}

function updateLanguageStatus(): void {
  if (!statusItem) return
  if (!isEnabled()) {
    statusItem.severity = vscode.LanguageStatusSeverity.Information
    statusItem.detail = 'Disabled'
    return
  }
  if (lifecycle.phase === 'start-failed') {
    statusItem.severity = vscode.LanguageStatusSeverity.Error
    statusItem.detail = 'Server failed to start'
    return
  }
  if (lifecycle.phase === 'stopped') {
    statusItem.severity = vscode.LanguageStatusSeverity.Error
    statusItem.detail = 'Server stopped'
    return
  }
  if (lifecycle.phase === 'starting') {
    statusItem.severity = vscode.LanguageStatusSeverity.Information
    statusItem.detail = 'Server starting…'
    return
  }
  const activeUri = vscode.window.activeTextEditor?.document.uri.toString()
  if (!activeUri) {
    statusItem.severity = vscode.LanguageStatusSeverity.Information
    statusItem.detail = undefined
    return
  }
  const state = documentStatuses.get(activeUri) ?? 1
  statusItem.severity = statusSeverity(state, vscode.LanguageStatusSeverity)
  statusItem.detail = undefined
}

function nextRestartSettings(): RestartSettings {
  const settings = configuration()
  return {
    runtime: settings.get<string | null>('runtime', null),
    useExecPath: settings.get<boolean>('useExecPath', false),
    execArgv: settings.get<string[] | null>('execArgv', null),
    serverPath: settings.get<string>('serverPath', ''),
    logLevel: parseLogLevel(settings.get('logLevel', 'info')),
  }
}

function sameRestartSettings(left: RestartSettings, right: RestartSettings): boolean {
  const leftArgv = left.execArgv
  const rightArgv = right.execArgv
  return (
    left.runtime === right.runtime &&
    left.useExecPath === right.useExecPath &&
    left.serverPath === right.serverPath &&
    left.logLevel === right.logLevel &&
    (leftArgv === rightArgv ||
      (leftArgv !== null &&
        rightArgv !== null &&
        leftArgv.length === rightArgv.length &&
        leftArgv.every((value, index) => value === rightArgv[index])))
  )
}

async function applyEnableChange(): Promise<void> {
  if (isEnabled()) {
    try {
      if (lifecycle.recreateFor) {
        await disposeClient()
        lifecycle = { phase: 'idle', recreateFor: null }
      }
      await startClient()
    } catch (error) {
      showServerError(error)
    }
  } else {
    try {
      await stopClient()
    } catch (error) {
      if (!isInactiveClientError(error)) showServerError(error)
    }
  }
  updateLanguageStatus()
}

function restartSettingsAffected(event: vscode.ConfigurationChangeEvent): boolean {
  return (
    event.affectsConfiguration(`${SETTINGS_SECTION}.runtime`) ||
    event.affectsConfiguration(`${SETTINGS_SECTION}.useExecPath`) ||
    event.affectsConfiguration(`${SETTINGS_SECTION}.execArgv`) ||
    event.affectsConfiguration(`${SETTINGS_SECTION}.serverPath`) ||
    event.affectsConfiguration(`${SETTINGS_SECTION}.logLevel`)
  )
}

async function applyRestartSettingsChange(): Promise<void> {
  const next = nextRestartSettings()
  const previous = restartSnapshot
  restartSnapshot = next
  if (previous === undefined || sameRestartSettings(previous, next)) return
  lifecycle = { ...lifecycle, recreateFor: 'settings' }
  if (!isEnabled()) return
  const choice = await vscode.window.showInformationMessage(
    'oxstyle server settings have changed. Restart the oxstyle server for the change to take effect.',
    'Restart oxstyle Server',
  )
  if (choice === 'Restart oxstyle Server') {
    await vscode.commands.executeCommand(COMMAND_RESTART)
  }
}

function registerConfigurationHandlers(): void {
  restartSnapshot = nextRestartSettings()

  disposables.push(
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration(`${SETTINGS_SECTION}.enable`)) {
        await applyEnableChange()
      }
    }),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (restartSettingsAffected(event)) {
        await applyRestartSettingsChange()
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(SETTINGS_SECTION) && client) {
        // Ask the server to clear caches and re-pull workspace/configuration;
        // the notification itself carries no settings values.
        void client
          .sendNotification('workspace/didChangeConfiguration', { settings: null })
          .catch((error: unknown) => {
            logError(error)
          })
      }

      if (
        event.affectsConfiguration(`${SETTINGS_SECTION}.validate`) ||
        event.affectsConfiguration(`${SETTINGS_SECTION}.snippet`)
      ) {
        if (statusItem) statusItem.selector = languageSelector(validateLanguages())
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      updateLanguageStatus()
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      documentStatuses.delete(document.uri.toString())
      updateLanguageStatus()
    }),
  )

  const lockfileWatcher = vscode.workspace.createFileSystemWatcher(LOCKFILE_WATCH_PATTERN)
  const scheduleLockfileRestart = (): void => {
    if (lockfileRestartTimer) clearTimeout(lockfileRestartTimer)
    lockfileRestartTimer = setTimeout(() => {
      lockfileRestartTimer = undefined
      cachedWorkspacePackageJsonDirs = undefined
      void restartClient()
    }, 1_000)
  }
  lockfileWatcher.onDidChange(scheduleLockfileRestart)
  lockfileWatcher.onDidCreate(scheduleLockfileRestart)
  lockfileWatcher.onDidDelete(scheduleLockfileRestart)
  disposables.push(
    lockfileWatcher,
    new vscode.Disposable(() => {
      if (lockfileRestartTimer) {
        clearTimeout(lockfileRestartTimer)
        lockfileRestartTimer = undefined
      }
    }),
  )
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (activated) return
  activated = true
  extensionContext = context
  outputChannel = vscode.window.createOutputChannel(OUTPUT_NAME, { log: true })
  context.subscriptions.push(outputChannel)

  registerCommands()
  statusItem = createLanguageStatusItem()
  disposables.push(statusItem)
  registerConfigurationHandlers()
  context.subscriptions.push(...disposables)

  if (isEnabled()) {
    try {
      await startClient()
    } catch (error) {
      showServerError(error)
    }
  } else {
    updateLanguageStatus()
  }
}

function disposeResources(): void {
  for (const disposable of disposables) {
    try {
      disposable.dispose()
    } catch (error) {
      logError(error)
    }
  }
  disposables.length = 0
  statusItem = undefined
  outputChannel = undefined
  extensionContext = undefined
  documentStatuses.clear()
  lifecycle = { phase: 'idle', recreateFor: null }
  restartSnapshot = undefined
}

export async function deactivate(): Promise<void> {
  if (!activated) return
  activated = false
  try {
    await disposeClient()
  } catch (error) {
    if (!isInactiveClientError(error)) showServerError(error)
  }
  disposeResources()
}
