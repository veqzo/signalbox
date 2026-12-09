#!/usr/bin/env node
'use strict'

// Summarizes permission requests that reached the user from one or more
// agent-policy JSONL event logs, grouped by command pattern and rule.
//
// Usage:
//   node permission-report.js [--json] <log-path> [<log-path>...]

const { parseArgs } = require('node:util')
const { readJsonlObjects } = require('./jsonl.js')

const PLAIN_TOKEN = /^[a-zA-Z][a-zA-Z0-9_-]*$/
const SUBCOMMAND_DEPTH = new Map([
  ['gh', 2],
  ['git', 1],
  ['npm', 1],
  ['pnpm', 1],
  ['yarn', 1],
  ['npx', 1],
  ['docker', 1],
  ['kubectl', 1],
  ['cargo', 1],
  ['go', 1],
  ['uv', 1],
  ['pip', 1],
  ['paseo', 1],
])

function isPermissionEvent(event) {
  return event.type === 'permission'
}

function reachedUser(event) {
  return event.rule === 'passthrough'
}

/** Derives a normalized command pattern from a permission event (`command`, else `tool`). */
function extractCommandPattern(event) {
  if (typeof event.command === 'string' && event.command.trim()) {
    const tokens = event.command.trim().split(/\s+/)
    const cmd = tokens[0]
    const depth = SUBCOMMAND_DEPTH.get(cmd) ?? 0
    const parts = [cmd]
    for (let i = 1; i <= depth && i < tokens.length; i++) {
      if (!PLAIN_TOKEN.test(tokens[i])) break
      parts.push(tokens[i])
    }
    return parts.join(' ')
  }

  return typeof event.tool === 'string' && event.tool.trim() ? event.tool.trim() : '(unknown)'
}

function extractRule(event) {
  return typeof event.rule === 'string' && event.rule.trim() ? event.rule.trim() : '(none)'
}

/** Builds a permission report by merging one or more JSONL log files. */
function buildReport(logPaths, options = {}) {
  const warn = options.warn ?? ((msg) => process.stderr.write(`${msg}\n`))
  const hosts = new Set()
  const grouped = new Map()
  let totalEvents = 0

  for (const logPath of logPaths) {
    for (const event of readJsonlObjects(logPath, { warn, prefix: 'permission-report' })) {
      if (!isPermissionEvent(event) || !reachedUser(event)) continue
      const host = typeof event.host === 'string' && event.host.trim() ? event.host.trim() : '(unknown)'
      const commandPattern = extractCommandPattern(event)
      const rule = extractRule(event)
      const key = `${commandPattern}\0${rule}`

      hosts.add(host)
      totalEvents++

      let entry = grouped.get(key)
      if (!entry) {
        entry = { commandPattern, rule, count: 0, hosts: {} }
        grouped.set(key, entry)
      }
      entry.count++
      entry.hosts[host] = (entry.hosts[host] ?? 0) + 1
    }
  }

  const groups = [...grouped.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.commandPattern.localeCompare(b.commandPattern) ||
      a.rule.localeCompare(b.rule),
  )

  return {
    totalEvents,
    hosts: [...hosts].sort(),
    groups,
  }
}

/** Formats a permission report as a human-readable table. */
function formatReport(report) {
  const lines = [
    `Permission requests reaching user: ${report.totalEvents}`,
    `Hosts: ${report.hosts.length > 0 ? report.hosts.join(', ') : '(none)'}`,
  ]
  if (report.groups.length === 0) return lines.join('\n')

  const countWidth = Math.max(5, ...report.groups.map((g) => String(g.count).length))
  const patternWidth = Math.max(7, ...report.groups.map((g) => g.commandPattern.length))
  const ruleWidth = Math.max(4, ...report.groups.map((g) => g.rule.length))

  lines.push('')
  lines.push(
    `${'COUNT'.padStart(countWidth)}  ${'PATTERN'.padEnd(patternWidth)}  ${'RULE'.padEnd(ruleWidth)}  HOSTS`,
  )
  for (const group of report.groups) {
    const hostSummary = Object.entries(group.hosts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([host, count]) => `${host}=${count}`)
      .join(', ')
    lines.push(
      `${String(group.count).padStart(countWidth)}  ${group.commandPattern.padEnd(patternWidth)}  ${group.rule.padEnd(ruleWidth)}  ${hostSummary}`,
    )
  }
  return lines.join('\n')
}

function main(argv = process.argv.slice(2), io = {}) {
  const log = io.log ?? ((line) => process.stdout.write(`${line}\n`))
  const warn = io.warn ?? ((msg) => process.stderr.write(`${msg}\n`))
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
    },
  })
  if (positionals.length === 0) {
    throw new Error('at least one log path is required')
  }
  const report = buildReport(positionals, { warn })
  log(values.json ? JSON.stringify(report, null, 2) : formatReport(report))
}

if (require.main === module) {
  try {
    main()
  } catch (err) {
    process.stderr.write(`permission-report: ${err.message}\n`)
    process.exit(1)
  }
}

module.exports = { buildReport, extractCommandPattern, formatReport, main }
