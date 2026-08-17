#!/usr/bin/env node
import os from 'node:os'
import { RunnerClient } from './client.ts'
import {
  archLabel,
  defaultLabels,
  defaultRunnerName,
  loadConfig,
  osLabel,
  runnerHome,
  saveConfig,
} from './config.ts'
import { RUNNER_VERSION, runLoop } from './loop.ts'

const HELP = `cairn-runner ${RUNNER_VERSION} — self-hosted CI runner for Cairn

Usage:
  cairn-runner register --url <server> --token <registration-token> [--name <name>] [--labels a,b] [--dir <dir>]
  cairn-runner run [--dir <dir>] [--once] [--drain]
  cairn-runner start [same as register + run; registers only if not yet registered]
  cairn-runner status [--dir <dir>]

Environment (used as defaults):
  CAIRN_URL, CAIRN_REGISTRATION_TOKEN, CAIRN_RUNNER_NAME, CAIRN_RUNNER_LABELS (comma-separated),
  CAIRN_RUNNER_DIR (config + work dir, default ./.cairn-runner)

--once   wait for a single job, run it, exit (one-shot / ephemeral runners)
--drain  run queued jobs until the queue is empty, then exit (batch mode)

Steps run with bash (or the step's shell:) in <dir>/_work/<owner>/<repo>. The runner adds the
labels "self-hosted", its OS (linux/macos/windows) and arch (x64/arm64) automatically.
`

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {}
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2)
      if (v !== undefined) args[k!] = v
      else if (argv[i + 1] && !argv[i + 1]!.startsWith('--')) args[k!] = argv[++i]!
      else args[k!] = true
    } else positional.push(a)
  }
  return { args, positional }
}

async function register(args: Record<string, string | boolean>): Promise<void> {
  const url = String(args.url ?? process.env.CAIRN_URL ?? '')
  const token = String(args.token ?? process.env.CAIRN_REGISTRATION_TOKEN ?? '')
  if (!url || !token) {
    console.error('register needs --url and --token (or CAIRN_URL / CAIRN_REGISTRATION_TOKEN)')
    process.exit(2)
  }
  const home = runnerHome(typeof args.dir === 'string' ? args.dir : undefined)
  const name = typeof args.name === 'string' ? args.name : defaultRunnerName()
  const labels =
    typeof args.labels === 'string'
      ? [
          ...new Set([
            ...defaultLabels(),
            ...args.labels
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          ]),
        ]
      : defaultLabels()
  const client = new RunnerClient(url, null)
  const res = await client.register({
    registration_token: token,
    name,
    labels,
    version: RUNNER_VERSION,
    os: osLabel(),
    arch: archLabel(),
    hostname: os.hostname(),
  })
  saveConfig(home, {
    url: res.server_url || url,
    token: res.token,
    runnerId: res.runner_id,
    name: res.name,
    labels: res.labels,
    workDir: `${home}/_work`,
  })
  console.error(
    `registered runner "${res.name}" (#${res.runner_id}) with labels ${res.labels.join(', ')}; config saved to ${home}/runner.json`,
  )
}

async function main() {
  const { args, positional } = parseArgs(process.argv.slice(2))
  const cmd = positional[0]
  if (args.version) {
    console.log(RUNNER_VERSION)
    return
  }
  if (!cmd || args.help || cmd === 'help') {
    console.log(HELP)
    return
  }
  const home = runnerHome(typeof args.dir === 'string' ? args.dir : undefined)
  if (cmd === 'register') return register(args)
  if (cmd === 'status') {
    const cfg = loadConfig(home)
    if (!cfg) {
      console.log(`not registered (no ${home}/runner.json)`)
      process.exit(1)
    }
    const me = await new RunnerClient(cfg.url, cfg.token).me()
    console.log(JSON.stringify({ ...me, url: cfg.url, workDir: cfg.workDir }, null, 2))
    return
  }
  if (cmd === 'run' || cmd === 'start') {
    let cfg = loadConfig(home)
    if (!cfg && cmd === 'start') {
      await register(args)
      cfg = loadConfig(home)
    }
    if (!cfg) {
      console.error(
        `runner is not registered — run: cairn-runner register --url <server> --token <token>`,
      )
      process.exit(2)
    }
    await runLoop(cfg, { once: !!args.once, drain: !!args.drain })
    return
  }
  console.error(`unknown command: ${cmd}\n`)
  console.log(HELP)
  process.exit(2)
}

main().catch((err) => {
  console.error(`cairn-runner: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
