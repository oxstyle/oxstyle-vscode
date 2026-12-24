import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'

import {
  loadPnpApi,
  replaceTargetFromMainToBin,
  resolvePackageBin,
} from '../src/packageResolution.ts'

function createPackage(root: string, bin: string | Record<string, string> | undefined): string {
  const packageDir = path.join(root, 'node_modules', 'oxstyle')
  mkdirSync(path.join(packageDir, 'dist'), { recursive: true })
  mkdirSync(path.join(packageDir, 'bin'), { recursive: true })
  writeFileSync(
    path.join(packageDir, 'package.json'),
    JSON.stringify({
      name: 'oxstyle',
      main: 'dist/index.js',
      ...(bin === undefined ? {} : { bin }),
    }),
  )
  const main = path.join(packageDir, 'dist', 'index.js')
  writeFileSync(main, '')
  writeFileSync(path.join(packageDir, 'bin', 'oxstyle'), '')
  return main
}

test('resolves bin entries from package.json with string and object forms', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'oxstyle-package-'))
  try {
    const objectMain = createPackage(temp, { oxstyle: 'bin/oxstyle' })
    assert.equal(
      replaceTargetFromMainToBin(objectMain, 'oxstyle'),
      path.join(path.dirname(objectMain), '..', 'bin', 'oxstyle'),
    )

    const stringPackage = path.join(temp, 'string-package')
    mkdirSync(path.join(stringPackage, 'dist'), { recursive: true })
    writeFileSync(
      path.join(stringPackage, 'package.json'),
      JSON.stringify({ name: 'oxstyle', bin: 'bin/cli.js' }),
    )
    const stringMain = path.join(stringPackage, 'dist', 'index.js')
    writeFileSync(stringMain, '')
    assert.equal(
      replaceTargetFromMainToBin(stringMain, 'oxstyle'),
      path.join(stringPackage, 'bin', 'cli.js'),
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('throws when package.json has no matching bin entry', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'oxstyle-package-'))
  try {
    const main = createPackage(temp, { other: 'bin/oxstyle' })
    assert.throws(() => replaceTargetFromMainToBin(main, 'oxstyle'), /No bin entry/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('resolves package bins from workspace search folders', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'oxstyle-package-'))
  try {
    const extension = path.join(temp, 'extension')
    const workspace = path.join(temp, 'workspace')
    mkdirSync(extension, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(path.join(extension, 'package.json'), '{}')
    const main = createPackage(workspace, { oxstyle: 'bin/oxstyle' })
    assert.equal(
      resolvePackageBin('oxstyle', [workspace], extension),
      path.join(path.dirname(main), '..', 'bin', 'oxstyle'),
    )
    assert.equal(resolvePackageBin('oxstyle', [], extension), undefined)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('loads a PnP API from a pnp file', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'oxstyle-pnp-'))
  try {
    const extension = path.join(temp, 'extension')
    mkdirSync(extension, { recursive: true })
    writeFileSync(path.join(extension, 'package.json'), '{}')
    const pnpPath = path.join(temp, '.pnp.cjs')
    writeFileSync(
      pnpPath,
      'module.exports = { resolveRequest(request) { return request === "oxstyle" ? "/tmp/oxstyle" : null } }\n',
    )
    const api = loadPnpApi(pnpPath, extension)
    assert.ok(api)
    assert.equal(api.resolveRequest('oxstyle', temp), '/tmp/oxstyle')
    assert.equal(api.resolveRequest('other', temp), null)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
