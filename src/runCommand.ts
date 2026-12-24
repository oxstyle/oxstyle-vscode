import { type ChildProcess, spawn } from 'node:child_process'
import process from 'node:process'

const MAX_OUTPUT_CHARS = 1024 * 1024

export interface RunCommandOptions {
  timeoutMs: number
  cwd?: string
  env?: NodeJS.ProcessEnv
}

/**
 * Runs a short-lived command and resolves with stdout, or `undefined`.
 *
 * A non-zero exit, spawn error, timeout or oversized output resolves with
 * `undefined`. The child process group is killed when the wait ends.
 */
export async function runCommand(
  command: string,
  args: readonly string[],
  { timeoutMs, cwd, env }: RunCommandOptions,
): Promise<string | undefined> {
  let child: ChildProcess
  try {
    child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
  } catch {
    return undefined
  }

  return new Promise((resolve) => {
    let stdout = ''
    let settled = false
    let timeoutId: NodeJS.Timeout | undefined

    const settle = (output: string | undefined): void => {
      if (settled) return
      settled = true
      if (timeoutId) clearTimeout(timeoutId)
      killProcessTree(child)
      child.stdout?.destroy()
      resolve(output)
    }

    const settleFromExit = (code: number | null): void => {
      settle(code === 0 && stdout ? stdout : undefined)
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_OUTPUT_CHARS) {
        settle(undefined)
      }
    })
    child.stdout?.on('error', () => settle(undefined))
    child.once('error', () => settle(undefined))
    child.once('close', settleFromExit)

    timeoutId = setTimeout(() => settleFromExit(child.exitCode), timeoutMs)
  })
}

function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return
  }
  try {
    if (process.platform === 'win32') {
      child.kill('SIGKILL')
    } else {
      process.kill(-child.pid, 'SIGKILL')
    }
  } catch {
    // The process may already have exited between the check and the signal.
  }
}
