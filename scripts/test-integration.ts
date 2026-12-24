import * as esbuild from 'esbuild'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { runTests } from '@vscode/test-electron'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'test-integration-out')
const extensionTestsPath = path.join(outDir, 'extension.spec.cjs')
const fixtureWorkspace = path.join(root, 'test', 'fixtures', 'workspace')

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

try {
  const build = spawnSync(process.execPath, [path.join(root, 'scripts', 'build.ts')], {
    cwd: root,
    stdio: 'inherit',
  })
  if (build.status !== 0) {
    process.exitCode = build.status ?? 1
  } else {
    await esbuild.build({
      absWorkingDir: root,
      entryPoints: ['test/integration/extension.spec.ts'],
      outfile: extensionTestsPath,
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node20',
      external: ['vscode'],
      logLevel: 'info',
    })

    const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE_PATH
    const exitCode = await runTests({
      ...(vscodeExecutablePath ? { vscodeExecutablePath } : {}),
      extensionDevelopmentPath: root,
      extensionTestsPath,
      launchArgs: [
        fixtureWorkspace,
        '--disable-extensions',
        '--skip-welcome',
        '--skip-release-notes',
      ],
      extensionTestsEnv: {
        OXSTYLE_TEST_WORKSPACE: fixtureWorkspace,
      },
    })
    if (exitCode !== 0) {
      process.exitCode = exitCode
    }
  }
} finally {
  rmSync(outDir, { recursive: true, force: true })
}
