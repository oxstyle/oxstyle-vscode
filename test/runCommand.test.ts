import assert from 'node:assert/strict'
import process from 'node:process'
import { test } from 'node:test'

import { runCommand } from '../src/runCommand.ts'

test('returns stdout for a successful command', async () => {
  const output = await runCommand(process.execPath, ['-e', 'process.stdout.write("ok")'], {
    timeoutMs: 5_000,
  })
  assert.equal(output, 'ok')
})

test('returns undefined for a failing command and empty output', async () => {
  const failed = await runCommand(process.execPath, ['-e', 'process.exit(1)'], {
    timeoutMs: 5_000,
  })
  assert.equal(failed, undefined)

  const empty = await runCommand(process.execPath, ['-e', 'process.exit(0)'], {
    timeoutMs: 5_000,
  })
  assert.equal(empty, undefined)
})
