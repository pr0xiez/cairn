export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void
  info(msg: string, data?: Record<string, unknown>): void
  warn(msg: string, data?: Record<string, unknown>): void
  error(msg: string, data?: Record<string, unknown>): void
  child(scope: string): Logger
}

export function createLogger(level: LogLevel, scope = 'cairn', out = process.stderr): Logger {
  const min = LEVELS[level]
  const emit = (lvl: LogLevel, msg: string, data?: Record<string, unknown>) => {
    if (LEVELS[lvl] < min) return
    const rec: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level: lvl,
      scope,
      msg,
      ...(data ?? {}),
    }
    if (rec.err instanceof Error) {
      rec.err = { message: rec.err.message, stack: rec.err.stack }
    }
    out.write(`${JSON.stringify(rec)}\n`)
  }
  return {
    debug: (m, d) => emit('debug', m, d),
    info: (m, d) => emit('info', m, d),
    warn: (m, d) => emit('warn', m, d),
    error: (m, d) => emit('error', m, d),
    child: (s) => createLogger(level, `${scope}:${s}`, out),
  }
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child: () => silentLogger,
}
