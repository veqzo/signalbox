#!/usr/bin/env node
'use strict'

// Routing report script: joins `routing-outcome:` issue comments with agent-policy JSONL event logs.
//
// Usage:
//   node routing-report.js [--repo <owner/name>] <log1.jsonl> [log2.jsonl ...]

const { execFileSync } = require('node:child_process')
const { parseArgs } = require('node:util')
const { readJsonlObjects } = require('./jsonl.js')

/** Parses a `routing-outcome:` line from a comment body, or returns null. */
function parseOutcomeComment(body) {
  if (!body || typeof body !== 'string') return null
  const lines = body.split(/\r?\n/)
  const line = lines.map((l) => l.trim()).find((l) => l.startsWith('routing-outcome:'))
  if (!line) return null

  const rest = line.slice('routing-outcome:'.length).trim()
  if (!rest) return null

  const kv = Object.create(null)
  for (const token of rest.split(/\s+/)) {
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    kv[token.slice(0, eq)] = token.slice(eq + 1)
  }

  const firstTryRaw = (kv['first-try-check'] || '').toLowerCase()
  const firstTryCheck = firstTryRaw === 'yes' || firstTryRaw === 'true'
  const reviewRounds = Number.parseInt(kv['review-rounds'] ?? '0', 10)
  const attempts = Number.parseInt(kv.attempts ?? '1', 10)
  const reasonsRaw = kv.reasons || ''
  const reasons = reasonsRaw && reasonsRaw !== 'none'
    ? reasonsRaw.split(',').map((r) => r.trim()).filter(Boolean)
    : []

  return {
    label: kv.label || 'no-label',
    profile: kv.profile || '',
    model: kv.model || '',
    result: kv.result || '',
    firstTryCheck,
    reviewRounds: Number.isNaN(reviewRounds) ? 0 : reviewRounds,
    findings: kv.findings || '',
    attempts: Number.isNaN(attempts) ? 1 : attempts,
    path: kv.path || '',
    reasons,
  }
}

/** Extracts an integer ticket number from an event object, or null. */
function extractTicketNumber(raw) {
  const candidate =
    raw?.routing?.ticket ??
    raw?.labels?.['routing.ticket'] ??
    raw?.ticket
  if (candidate === undefined || candidate === null) return null
  const num = Number.parseInt(String(candidate).replace(/^#/, ''), 10)
  return Number.isNaN(num) ? null : num
}

/** Extracts the OpenCode usage delta from an event object, or null. */
function extractOpenCodeUsageDelta(raw) {
  const start = raw?.openCodeUsageStart
  const end = raw?.openCodeUsageEnd
  if (start && end && typeof start === 'object' && typeof end === 'object') {
    if (typeof start.monthlyPct === 'number' && typeof end.monthlyPct === 'number') {
      return end.monthlyPct - start.monthlyPct
    }
    if (typeof start.weeklyPct === 'number' && typeof end.weeklyPct === 'number') {
      return end.weeklyPct - start.weeklyPct
    }
  }
  if (typeof raw?.opencodeUsageDelta === 'number') return raw.opencodeUsageDelta
  if (typeof raw?.usageDelta === 'number') return raw.usageDelta
  if (typeof raw?.opencodeUsage?.start === 'number' && typeof raw?.opencodeUsage?.end === 'number') {
    return raw.opencodeUsage.end - raw.opencodeUsage.start
  }
  if (typeof raw?.usage?.start === 'number' && typeof raw?.usage?.end === 'number') {
    return raw.usage.end - raw.usage.start
  }
  if (typeof raw?.opencodeUsageStart === 'number' && typeof raw?.opencodeUsageEnd === 'number') {
    return raw.opencodeUsageEnd - raw.opencodeUsageStart
  }
  if (typeof raw?.usageStart === 'number' && typeof raw?.usageEnd === 'number') {
    return raw.usageEnd - raw.usageStart
  }
  return null
}

/** Reads one or more JSONL event log files and returns normalized events. */
function readEventLogs(logPaths, warn = (msg) => process.stderr.write(`routing-report: ${msg}\n`)) {
  const events = []
  for (const filePath of logPaths) {
    for (const raw of readJsonlObjects(filePath, { warn })) {
      events.push({
        raw,
        host: raw.host || '',
        type: raw.type || raw.event || '',
        profile: raw.profile || raw.labels?.profile || '',
        model: raw.model || '',
        reason: raw.reason || raw.routing?.reason || '',
        ticket: extractTicketNumber(raw),
        opencodeUsageDelta: extractOpenCodeUsageDelta(raw),
      })
    }
  }
  return events
}

const TIER_ORDER = ['route:fast', 'route:standard', 'route:complex', 'no-label']
const OPENCODE_PROFILES = new Set(['implementer-fast', 'implementer-standard'])

function normalizeTier(label) {
  if (!label || label === 'none') return 'no-label'
  return label
}

function isOpenCodeProfile(profile, model) {
  if (OPENCODE_PROFILES.has(profile)) return true
  if (typeof model === 'string' && model.startsWith('opencode')) return true
  return false
}

function isEscalatedOutcome(outcome, ticketEvents) {
  if (outcome.reasons.includes('escalated')) return true
  if (outcome.path.includes('>')) return true
  if (outcome.attempts > 1 && !outcome.reasons.includes('usage-handoff') && !outcome.reasons.includes('budget-downgrade')) {
    return true
  }
  return ticketEvents.some((ev) => ev.reason === 'escalated' || ev.type === 'escalation')
}

function extractRegressionTargets(issue) {
  const labels = Array.isArray(issue.labels) ? issue.labels.map((l) => l.name || l) : []
  if (!labels.includes('regression')) return []
  const text = `${issue.title || ''}\n${issue.body || ''}`
  const targets = []
  for (const match of text.matchAll(/Regression of #(\d+)/gi)) {
    const num = Number.parseInt(match[1], 10)
    if (!Number.isNaN(num)) targets.push(num)
  }
  return targets
}

function extractPrTickets(pr) {
  const tickets = new Set()
  if (Array.isArray(pr.closingIssuesReferences)) {
    for (const ref of pr.closingIssuesReferences) {
      if (typeof ref?.number === 'number') tickets.add(ref.number)
    }
  }
  if (typeof pr.body === 'string') {
    for (const match of pr.body.matchAll(/(?:closes|fixes|resolves)\s+#(\d+)/gi)) {
      tickets.add(Number.parseInt(match[1], 10))
    }
  }
  if (typeof pr.headRefName === 'string') {
    const branchMatch = pr.headRefName.match(/(?:^|[/-])t(\d+)(?:-|$)/i)
    if (branchMatch) tickets.add(Number.parseInt(branchMatch[1], 10))
  }
  if (typeof pr.title === 'string') {
    for (const match of pr.title.matchAll(/#(\d+)/g)) {
      tickets.add(Number.parseInt(match[1], 10))
    }
  }
  return [...tickets]
}

function sampleRandom(items, count, random = Math.random) {
  const copy = items.slice()
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy.slice(0, count)
}

/** Joins issues (outcome comments + regression labels), merged PRs, and log events by ticket number. */
function buildRoutingReport({ issues = [], mergedPrs = [], events = [], random = Math.random }) {
  const eventsByTicket = new Map()
  for (const ev of events) {
    if (ev.ticket === null) continue
    if (!eventsByTicket.has(ev.ticket)) eventsByTicket.set(ev.ticket, [])
    eventsByTicket.get(ev.ticket).push(ev)
  }

  const ticketRecords = new Map()
  const regressionTargets = []

  for (const issue of issues) {
    regressionTargets.push(...extractRegressionTargets(issue))
    const comments = Array.isArray(issue.comments) ? issue.comments : []
    let latestOutcome = null
    for (const comment of comments) {
      const parsed = parseOutcomeComment(comment.body)
      if (parsed) latestOutcome = parsed
    }
    if (!latestOutcome) continue

    const tier = normalizeTier(latestOutcome.label)
    const ticketEvents = eventsByTicket.get(issue.number) || []
    const opencodeUsageTotal = ticketEvents.reduce(
      (sum, ev) => sum + (typeof ev.opencodeUsageDelta === 'number' ? ev.opencodeUsageDelta : 0),
      0,
    )
    const ranOnOpenCode =
      isOpenCodeProfile(latestOutcome.profile, latestOutcome.model) ||
      ticketEvents.some((ev) => isOpenCodeProfile(ev.profile, ev.model))

    ticketRecords.set(issue.number, {
      ticket: issue.number,
      tier,
      outcome: latestOutcome,
      escalated: isEscalatedOutcome(latestOutcome, ticketEvents),
      opencodeUsageTotal,
      ranOnOpenCode,
    })
  }

  const regressionsByTier = new Map()
  for (const targetTicket of regressionTargets) {
    const record = ticketRecords.get(targetTicket)
    if (!record) continue
    regressionsByTier.set(record.tier, (regressionsByTier.get(record.tier) || 0) + 1)
  }

  const byTier = new Map()
  for (const record of ticketRecords.values()) {
    if (!byTier.has(record.tier)) byTier.set(record.tier, [])
    byTier.get(record.tier).push(record)
  }

  const tierNames = [
    ...TIER_ORDER.filter((t) => byTier.has(t)),
    ...[...byTier.keys()].filter((t) => !TIER_ORDER.includes(t)).sort(),
  ]

  const tiers = tierNames.map((tier) => {
    const records = byTier.get(tier)
    const tickets = records.length
    const escalatedCount = records.filter((r) => r.escalated).length
    const firstTryPassCount = records.filter((r) => r.outcome.firstTryCheck).length
    const totalReviewRounds = records.reduce((sum, r) => sum + r.outcome.reviewRounds, 0)
    const opencodeUsageTotal = records.reduce((sum, r) => sum + r.opencodeUsageTotal, 0)

    return {
      tier,
      tickets,
      escalatedCount,
      escalationRate: tickets > 0 ? escalatedCount / tickets : 0,
      firstTryPassCount,
      firstTryPassRate: tickets > 0 ? firstTryPassCount / tickets : 0,
      totalReviewRounds,
      avgReviewRounds: tickets > 0 ? totalReviewRounds / tickets : 0,
      regressionCount: regressionsByTier.get(tier) || 0,
      opencodeUsageTotal,
      opencodeUsageDeltaPerTicket: tickets > 0 ? opencodeUsageTotal / tickets : 0,
    }
  })

  const openCodePrs = mergedPrs.filter((pr) => {
    const prTickets = extractPrTickets(pr)
    return prTickets.some((t) => ticketRecords.get(t)?.ranOnOpenCode)
  })
  const spotCheckPrs = sampleRandom(openCodePrs, 3, random)

  return { tiers, spotCheckPrs }
}

function formatPct(rate) {
  return `${(rate * 100).toFixed(1)}%`
}

/** Formats the routing report as human-readable lines. */
function formatRoutingReport(report) {
  const lines = []
  if (report.tiers.length === 0) {
    lines.push('No routing-outcome comments found.')
  } else {
    lines.push('Tier            Tickets  Escalation  First-try  Review rounds  Regressions  OpenCode usage/ticket')
    for (const t of report.tiers) {
      lines.push(
        `${t.tier.padEnd(15)} ${String(t.tickets).padStart(7)}  ${formatPct(t.escalationRate).padStart(10)}  ${formatPct(t.firstTryPassRate).padStart(9)}  ${t.avgReviewRounds.toFixed(2).padStart(13)}  ${String(t.regressionCount).padStart(11)}  ${t.opencodeUsageDeltaPerTicket.toFixed(2).padStart(21)}`,
      )
    }
  }

  lines.push('')
  lines.push('Spot check (3 random merged OpenCode PRs):')
  if (report.spotCheckPrs.length === 0) {
    lines.push('  (none)')
  } else {
    for (const pr of report.spotCheckPrs) {
      lines.push(`  #${pr.number} ${pr.title} (${pr.url})`)
    }
  }
  return lines
}

function defaultRunGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

function ghArgs(baseArgs, repo) {
  return repo ? [...baseArgs, '--repo', repo] : baseArgs
}

function main(
  argv = process.argv.slice(2),
  {
    runGh = defaultRunGh,
    log = (line) => process.stdout.write(`${line}\n`),
    warn = (msg) => process.stderr.write(`routing-report: ${msg}\n`),
    random = Math.random,
  } = {},
) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { repo: { type: 'string' } },
    allowPositionals: true,
  })

  if (values.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(values.repo)) {
    throw new Error('--repo must have the form owner/name')
  }
  if (positionals.length === 0) {
    throw new Error('At least one event log path is required')
  }

  const events = readEventLogs(positionals, warn)
  const issuesJson = runGh(
    ghArgs(['issue', 'list', '--state', 'all', '--limit', '500', '--json', 'number,title,body,labels,comments'], values.repo),
  )
  const prsJson = runGh(
    ghArgs(['pr', 'list', '--state', 'merged', '--limit', '200', '--json', 'number,title,url,body,headRefName,closingIssuesReferences'], values.repo),
  )

  const report = buildRoutingReport({
    issues: JSON.parse(issuesJson),
    mergedPrs: JSON.parse(prsJson),
    events,
    random,
  })

  for (const line of formatRoutingReport(report)) {
    log(line)
  }
  return report
}

if (require.main === module) {
  try {
    main()
  } catch (err) {
    process.stderr.write(`routing-report: ${err.message}\n`)
    process.exit(1)
  }
}

module.exports = { parseOutcomeComment, readEventLogs, buildRoutingReport, formatRoutingReport, main }
