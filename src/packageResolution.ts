import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'

export interface PnpApi {
  resolveRequest(request: string, issuer: string): string | null
}

function isPnpApi(value: unknown): value is PnpApi {
  return (
    typeof value === 'object' &&
    value !== null &&
    'resolveRequest' in value &&
    typeof value.resolveRequest === 'function'
  )
}

/**
 * Resolves the binary entry from the nearest package.json above a package's
 * main file. Matches Node's bin lookup without relying on `.bin` shims.
 */
export function replaceTargetFromMainToBin(resolvedPath: string, binaryName: string): string {
  let directory = path.dirname(resolvedPath)
  while (directory !== path.dirname(directory)) {
    let rawContent: string
    try {
      rawContent = readFileSync(path.join(directory, 'package.json'), 'utf8')
    } catch {
      directory = path.dirname(directory)
      continue
    }

    const packageJson = JSON.parse(rawContent) as {
      bin?: string | Record<string, string>
    }
    const binEntry =
      typeof packageJson.bin === 'string'
        ? packageJson.bin
        : packageJson.bin?.[binaryName]
    if (!entryIsValid(binEntry)) {
      throw new Error(`No bin entry for "${binaryName}" found in package.json`)
    }
    return path.resolve(directory, binEntry)
  }
  throw new Error(`Could not find package.json for "${binaryName}"`)
}

function entryIsValid(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export function loadPnpApi(pnpPath: string, extensionPath: string): PnpApi | undefined {
  try {
    const requireFromExtension = createRequire(path.join(extensionPath, 'package.json'))
    const resolved = requireFromExtension.resolve(pnpPath)
    delete requireFromExtension.cache[resolved]
    const loaded: unknown = requireFromExtension(resolved)
    return isPnpApi(loaded) ? loaded : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolves a package entry through Node's module resolution and maps the
 * package main file to its `bin` entry.
 */
export function resolvePackageBin(
  binaryName: string,
  searchFolders: readonly string[],
  extensionPath: string,
): string | undefined {
  if (searchFolders.length === 0) return undefined
  try {
    const requireFromExtension = createRequire(path.join(extensionPath, 'package.json'))
    const resolvedMain = requireFromExtension.resolve(binaryName, {
      paths: [...searchFolders],
    })
    return replaceTargetFromMainToBin(resolvedMain, binaryName)
  } catch {
    return undefined
  }
}
