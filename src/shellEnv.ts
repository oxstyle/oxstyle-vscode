import process from 'node:process'

import { runCommand } from './runCommand.ts'

export const SHELL_ENV_DELIMITER = '_OXSTYLE_ENV_DELIMITER_'

const SHELL_ENV_TIMEOUT_MS = 5_000

let cachedShellEnv: Promise<NodeJS.ProcessEnv> | undefined

export function parseShellEnvironment(
  output: string,
  fallback: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const start = output.indexOf(SHELL_ENV_DELIMITER)
  const end = output.lastIndexOf(SHELL_ENV_DELIMITER)
  if (start === -1 || end <= start) {
    return { ...fallback }
  }

  const block = output.slice(start + SHELL_ENV_DELIMITER.length, end)
  const env: NodeJS.ProcessEnv = {}
  for (const line of block.split(/\r?\n/)) {
    if (!line) continue
    const separator = line.indexOf('=')
    if (separator <= 0) continue
    env[line.slice(0, separator)] = line.slice(separator + 1)
  }
  return Object.keys(env).length > 0 ? env : { ...fallback }
}

/**
 * Reads the user's shell environment on macOS and Linux.
 *
 * GUI-launched VS Code does not always inherit the PATH from the user's shell,
 * which hides Node.js, package managers and global binary shims from discovery.
 * Windows inherits the process environment directly.
 */
export async function getShellEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  if (process.platform === 'win32') {
    return { ...baseEnv }
  }
  cachedShellEnv ??= readShellEnv(baseEnv)
  return cachedShellEnv
}

async function readShellEnv(baseEnv: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const shell = baseEnv.SHELL || '/bin/bash'
  const command = `echo -n "${SHELL_ENV_DELIMITER}"; command env; echo -n "${SHELL_ENV_DELIMITER}"; exit`
  const output = await runCommand(shell, ['-ilc', command], {
    timeoutMs: SHELL_ENV_TIMEOUT_MS,
    env: {
      HOME: baseEnv.HOME,
      VSCODE_RESOLVING_ENVIRONMENT: '1',
    },
  })
  return parseShellEnvironment(output ?? '', baseEnv)
}

export function clearShellEnvCache(): void {
  cachedShellEnv = undefined
}
