'use strict'

const fs = require('node:fs')

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Reads a JSONL file and returns parsed plain-object records,
 * skipping blank lines and warning on malformed lines.
 */
function readJsonlObjects(filePath, options = {}) {
  const warn = options.warn ?? ((msg) => process.stderr.write(`${msg}\n`))
  const prefix = options.prefix ? `${options.prefix}: ` : ''
  const content = fs.readFileSync(filePath, 'utf8')
  const lines = content.split(/\r?\n/)
  const records = []
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim()
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw)
      if (!isPlainObject(parsed)) {
        warn(`${prefix}skipping malformed line ${filePath}:${i + 1}: expected JSON object`)
        continue
      }
      records.push(parsed)
    } catch (err) {
      warn(`${prefix}skipping malformed line ${filePath}:${i + 1}: ${err.message}`)
    }
  }
  return records
}

module.exports = { readJsonlObjects }
