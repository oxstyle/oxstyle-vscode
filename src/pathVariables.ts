import { homedir } from 'node:os'

export function substitutePathVariables(
  value: string,
  folder: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  return value
    .replaceAll('${workspaceFolder}', folder ?? '')
    .replaceAll('${userHome}', homeDirectory(env) ?? '${userHome}')
    .replace(/\$\{env:([^}]+)\}/g, (_match, name: string) => env[name] ?? '')
}

/**
 * Rejects paths that could be interpreted by a shell. Native executables run
 * through the Windows shell, so these characters must not enter the command.
 */
export function validateSafeBinaryPath(value: string): boolean {
  return !/[$&;|`><!%^"]/.test(value)
}

function homeDirectory(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.HOME || env.USERPROFILE
  if (home) return home
  try {
    return homedir() || undefined
  } catch {
    return undefined
  }
}
