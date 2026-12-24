import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseShellEnvironment, SHELL_ENV_DELIMITER } from '../src/shellEnv.ts'

test('parses the environment printed between delimiters', () => {
  const output = `shell banner\n${SHELL_ENV_DELIMITER}PATH=/usr/local/bin:/usr/bin\nNODE_ENV=development\nEMPTY=\n${SHELL_ENV_DELIMITER}\n`
  assert.deepEqual(parseShellEnvironment(output, { PATH: '/fallback' }), {
    PATH: '/usr/local/bin:/usr/bin',
    NODE_ENV: 'development',
    EMPTY: '',
  })
})

test('falls back to the process environment when the shell output has no block', () => {
  const fallback = { PATH: '/fallback' }
  assert.deepEqual(parseShellEnvironment('no delimiters here', fallback), fallback)
  assert.deepEqual(parseShellEnvironment(`${SHELL_ENV_DELIMITER}${SHELL_ENV_DELIMITER}`, fallback), fallback)
})
