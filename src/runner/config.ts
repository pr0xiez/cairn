import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface RunnerConfig {
  url: string
  token: string
  runnerId: number
  name: string
  labels: string[]
  workDir: string
}

export function runnerHome(explicit?: string): string {
  return path.resolve(
    explicit || process.env.CAIRN_RUNNER_DIR || path.join(process.cwd(), '.cairn-runner'),
  )
}

export function configPath(home: string): string {
  return path.join(home, 'runner.json')
}

export function loadConfig(home: string): RunnerConfig | null {
  try {
    const raw = readFileSync(configPath(home), 'utf8')
    const cfg = JSON.parse(raw) as RunnerConfig
    if (!cfg.url || !cfg.token) return null
    return { ...cfg, workDir: cfg.workDir || path.join(home, '_work') }
  } catch {
    return null
  }
}

export function saveConfig(home: string, cfg: RunnerConfig): void {
  mkdirSync(home, { recursive: true })
  writeFileSync(configPath(home), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 })
}

export function defaultRunnerName(): string {
  return process.env.CAIRN_RUNNER_NAME || os.hostname()
}

export function defaultLabels(): string[] {
  const env = process.env.CAIRN_RUNNER_LABELS
  const base = ['self-hosted', osLabel(), archLabel()]
  if (!env) return base
  return [
    ...new Set([
      ...base,
      ...env
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ]),
  ]
}

export function osLabel(): string {
  switch (process.platform) {
    case 'win32':
      return 'windows'
    case 'darwin':
      return 'macos'
    default:
      return 'linux'
  }
}

export function archLabel(): string {
  switch (process.arch) {
    case 'x64':
      return 'x64'
    case 'arm64':
      return 'arm64'
    default:
      return process.arch
  }
}
