import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'

export interface FrameworkHint {
  name: string
  adapterPackage: string
  snippet: string
  note?: string
}

interface PackageManifest {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  packageManager?: string
}

type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

const lockfileOwners: Array<[string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm']
]

const addCommands: Record<PackageManager, string> = {
  npm: 'npm install',
  pnpm: 'pnpm add',
  yarn: 'yarn add',
  bun: 'bun add'
}

function packageManagerFromField(manifest: PackageManifest | undefined): PackageManager | undefined {
  const name = manifest?.packageManager?.split('@')[0]
  return name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun' ? name : undefined
}

export function detectPackageManager(cwd: string): PackageManager {
  let directory = cwd
  while (true) {
    const fromField = packageManagerFromField(readPackageManifest(directory))
    if (fromField !== undefined) return fromField
    for (const [lockfile, owner] of lockfileOwners) {
      if (existsSync(join(directory, lockfile))) return owner
    }
    if (existsSync(join(directory, '.git'))) return 'npm'
    const parent = dirname(directory)
    if (parent === directory) return 'npm'
    directory = parent
  }
}

export function installCommand(cwd: string, packageName: string): string {
  return `${addCommands[detectPackageManager(cwd)]} ${packageName}`
}

const nextSnippet = `import { withApiscope } from '@apiscope/next'

const apiscope = withApiscope({ appName: 'web' })
export const register = apiscope.register
export const onRequestError = apiscope.onRequestError`

const nestjsSnippet = `import { ApiscopeModule } from '@apiscope/nestjs'

@Module({ imports: [ApiscopeModule.forRoot({ appName: 'api' })] })
export class AppModule {}`

const fastifySnippet = `import { apiscopeFastify } from '@apiscope/fastify'

await app.register(apiscopeFastify, { appName: 'api' })`

const expressSnippet = `import { apiscopeErrorHandler, apiscopeExpress } from '@apiscope/express'

app.use(apiscopeExpress({ appName: 'api' }))

app.use(apiscopeErrorHandler())`

const honoSnippet = `import { apiscopeHono } from '@apiscope/hono'

apiscopeHono(app, { appName: 'edge-api' })`

const frameworkDetectors: Array<{ dependencyName: string; hint: FrameworkHint }> = [
  {
    dependencyName: 'next',
    hint: { name: 'Next.js', adapterPackage: '@apiscope/next', snippet: nextSnippet }
  },
  {
    dependencyName: '@nestjs/core',
    hint: { name: 'NestJS', adapterPackage: '@apiscope/nestjs', snippet: nestjsSnippet }
  },
  {
    dependencyName: 'fastify',
    hint: { name: 'Fastify', adapterPackage: '@apiscope/fastify', snippet: fastifySnippet }
  },
  {
    dependencyName: 'express',
    hint: {
      name: 'Express',
      adapterPackage: '@apiscope/express',
      snippet: expressSnippet,
      note: 'Add apiscopeExpress() before your routes and apiscopeErrorHandler() after them, so thrown errors show up with their stack trace.'
    }
  },
  {
    dependencyName: 'hono',
    hint: { name: 'Hono', adapterPackage: '@apiscope/hono', snippet: honoSnippet }
  }
]

function readPackageManifest(cwd: string): PackageManifest | undefined {
  try {
    const raw = readFileSync(join(cwd, 'package.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return parsed as PackageManifest
  } catch {
    return undefined
  }
}

function mergedDependencyNames(manifest: PackageManifest): Set<string> {
  return new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})])
}

export function detectFramework(cwd: string): FrameworkHint | undefined {
  const manifest = readPackageManifest(cwd)
  if (manifest === undefined) return undefined
  const dependencyNames = mergedDependencyNames(manifest)
  for (const detector of frameworkDetectors) {
    if (dependencyNames.has(detector.dependencyName)) return detector.hint
  }
  return undefined
}

export function alreadyInstrumented(cwd: string, hint: FrameworkHint): boolean {
  const manifest = readPackageManifest(cwd)
  if (manifest === undefined) return false
  return mergedDependencyNames(manifest).has(hint.adapterPackage)
}

export function openBrowser(url: string): void {
  try {
    const platform = process.platform
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open'
    const args = platform === 'darwin' ? [url] : platform === 'win32' ? ['/c', 'start', '""', url] : [url]
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.unref()
  } catch {}
}

export function shouldOpenBrowser(open: boolean): boolean {
  if (!open) return false
  if (process.env.CI !== undefined) return false
  return process.stdout.isTTY === true
}
