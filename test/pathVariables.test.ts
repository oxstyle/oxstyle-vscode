import assert from 'node:assert/strict'
import { test } from 'node:test'

import { substitutePathVariables, validateSafeBinaryPath } from '../src/pathVariables.ts'

test('substitutes workspace, home and environment variables', () => {
  const env = { HOME: '/home/user', OXSTYLE_BIN: 'oxstyle' }
  assert.equal(
    substitutePathVariables('${workspaceFolder}/bin/${env:OXSTYLE_BIN}', '/repo', env),
    '/repo/bin/oxstyle',
  )
  assert.equal(
    substitutePathVariables('${userHome}/bin/oxstyle', '/repo', env),
    '/home/user/bin/oxstyle',
  )
  assert.equal(
    substitutePathVariables('${workspaceFolder}/${env:MISSING}/x', '/repo', env),
    '/repo//x',
  )
})

test('rejects shell metacharacters in executable paths', () => {
  assert.equal(validateSafeBinaryPath('/usr/local/bin/oxstyle'), true)
  assert.equal(validateSafeBinaryPath('/path with spaces/oxstyle'), true)
  assert.equal(validateSafeBinaryPath('/tmp/run & calc'), false)
  assert.equal(validateSafeBinaryPath('/tmp/run; calc'), false)
  assert.equal(validateSafeBinaryPath('C:\\temp\\%"oxstyle".exe'), false)
})
