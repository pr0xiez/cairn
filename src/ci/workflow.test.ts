import { describe, expect, it } from 'vitest'
import { parseWorkflow } from './workflow.ts'

describe('parseWorkflow', () => {
  it('parses a GitHub-style workflow', () => {
    const r = parseWorkflow(
      `
name: CI
on:
  push:
    branches: [main, 'release/**']
  pull_request:
env:
  NODE_ENV: test
jobs:
  build:
    runs-on: [self-hosted, linux]
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
      - run: npm test
        env: { CI: "1" }
  deploy:
    needs: build
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: ./deploy.sh
`,
      '.github/workflows/ci.yml',
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.workflow.name).toBe('CI')
    expect(r.workflow.on.push?.branches).toEqual(['main', 'release/**'])
    expect(r.workflow.on.pull_request).toBeDefined()
    expect(r.workflow.jobs).toHaveLength(2)
    const build = r.workflow.jobs[0]!
    expect(build.runsOn).toEqual(['self-hosted', 'linux'])
    expect(build.definition.steps).toHaveLength(3)
    expect(build.definition.steps[0]!.uses).toMatch(/actions\/checkout/)
    expect(build.definition.steps[1]!.name).toBe('Install')
    expect(build.definition.steps[2]!.env).toEqual({ CI: '1' })
    expect(build.timeoutMinutes).toBe(60)
    const deploy = r.workflow.jobs[1]!
    expect(deploy.needs).toEqual(['build'])
    expect(deploy.runsOn).toEqual(['self-hosted', 'linux'])
    expect(deploy.timeoutMinutes).toBe(10)
  })

  it('rejects unsupported actions and cycles', () => {
    const r = parseWorkflow(
      `
on: push
jobs:
  a:
    needs: b
    steps: [{ uses: actions/setup-node@v4 }]
  b:
    needs: a
    steps: [{ run: echo hi }]
`,
      'x.yml',
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join('\n')).toMatch(/reusable actions are not supported/)
    expect(r.errors.join('\n')).toMatch(/cycle/)
  })

  it('handles string and list triggers, and workflow_dispatch inputs', () => {
    const r = parseWorkflow(
      `
on:
  workflow_dispatch:
    inputs:
      env:
        type: choice
        options: [dev, prod]
        default: dev
jobs:
  j: { steps: [{ run: "echo" }] }
`,
      'x.yml',
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.workflow.on.workflow_dispatch?.inputs[0]).toMatchObject({
      name: 'env',
      type: 'choice',
      options: ['dev', 'prod'],
      default: 'dev',
    })
    expect(r.workflow.jobs[0]!.runsOn).toEqual(['self-hosted'])
    const list = parseWorkflow(
      'on: [push, pull_request]\njobs: { j: { steps: [{ run: x }] } }',
      'y.yml',
    )
    expect(list.ok && list.workflow.on.push && list.workflow.on.pull_request).toBeTruthy()
  })

  it('reports YAML errors', () => {
    const r = parseWorkflow('on: [push\njobs:', 'bad.yml')
    expect(r.ok).toBe(false)
  })
})
