import assert from 'node:assert/strict'
import * as vscode from 'vscode'

const EXTENSION_ID = 'oxstyle.oxstyle-vscode'
const EXPECTED_RULE = 'color-no-invalid-hex'

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function diagnosticCode(diagnostic: vscode.Diagnostic): string {
  const code = diagnostic.code
  if (typeof code === 'string' || typeof code === 'number') return String(code)
  if (code !== null && typeof code === 'object' && 'value' in code) {
    return String((code as { value: unknown }).value)
  }
  return String(code)
}

export async function run(): Promise<void> {
  assert.equal(vscode.workspace.isTrusted, true, 'the integration test workspace must be trusted')

  const extension = vscode.extensions.getExtension(EXTENSION_ID)
  assert.ok(extension, `extension ${EXTENSION_ID} was not found`)
  await extension.activate()

  const commands = await vscode.commands.getCommands(true)
  for (const command of [
    'oxstyle.executeAutofix',
    'oxstyle.lintAllFiles',
    'oxstyle.lintWorkspaceFolder',
    'oxstyle.restart',
    'oxstyle.showOutputChannel',
  ]) {
    assert.ok(commands.includes(command), `command ${command} was not registered`)
  }

  const folder = vscode.workspace.workspaceFolders?.[0]
  assert.ok(folder, 'the integration test workspace folder is missing')
  const cssUri = vscode.Uri.joinPath(folder.uri, 'sample.css')
  const document = await vscode.workspace.openTextDocument(cssUri)
  await vscode.window.showTextDocument(document)

  const deadline = Date.now() + 20_000
  let diagnostics: vscode.Diagnostic[] = []
  while (Date.now() < deadline) {
    diagnostics = vscode.languages.getDiagnostics(cssUri)
    if (diagnostics.some((diagnostic) => diagnosticCode(diagnostic).includes(EXPECTED_RULE))) {
      break
    }
    await sleep(100)
  }

  assert.ok(
    diagnostics.some((diagnostic) => diagnosticCode(diagnostic).includes(EXPECTED_RULE)),
    `expected ${EXPECTED_RULE} diagnostics, got ${JSON.stringify(
      diagnostics.map((diagnostic) => ({
        code: diagnosticCode(diagnostic),
        message: diagnostic.message,
      })),
    )}`,
  )

  await vscode.commands.executeCommand('oxstyle.restart')
  const restartDeadline = Date.now() + 20_000
  let restartedDiagnostics: vscode.Diagnostic[] = []
  while (Date.now() < restartDeadline) {
    restartedDiagnostics = vscode.languages.getDiagnostics(cssUri)
    if (
      restartedDiagnostics.some((diagnostic) =>
        diagnosticCode(diagnostic).includes(EXPECTED_RULE),
      )
    ) {
      break
    }
    await sleep(100)
  }
  assert.ok(
    restartedDiagnostics.some((diagnostic) =>
      diagnosticCode(diagnostic).includes(EXPECTED_RULE),
    ),
    'diagnostics did not return after restarting the server',
  )

  console.log('oxstyle integration tests passed')
}
