#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { parseArgs } = require('node:util')
const manifest = require('./hooks.manifest.json')

const SOURCE = path.resolve(__dirname, '../..')
const MARKER = 'generated from ~/.claude, do not edit'
const WINDOWS = process.platform === 'win32'
// agy default model for a plain `agy` run. Paseo agents pick the model from
// their profile, and agent-policy allows only Gemini models there.
const AGY_MODEL = 'Gemini 4 Hydrogen (High)'
const PROVIDERS = new Set(['codex', 'agy', 'opencode'])
const MATCHERS = {
  codex: { shell: 'Bash', edit: 'Edit|Write' },
  agy: { shell: 'run_command', edit: 'write_to_file|replace_file_content|multi_replace_file_content' },
}

function read(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
}

function list(dir) {
  try {
    return fs.readdirSync(dir).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text)
  return match ? { metadata: match[1], body: text.slice(match[0].length) } : { metadata: '', body: text }
}

function scalar(text) {
  const value = text.trim()
  if (value.startsWith('"')) return JSON.parse(value)
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'")
  return value
}

function stripBlock(text, tag) {
  return text.replace(new RegExp(`^<!-- ${tag} -->\\n[\\s\\S]*?^<!-- \\/${tag} -->(?:\\n|$)`, 'gm'), '')
}

function unwrapBlock(text, tag) {
  return text.replace(new RegExp(`^<!-- ${tag} -->\\n([\\s\\S]*?)^<!-- \\/${tag} -->(?:\\n|$)`, 'gm'), '$1')
}

function claudeOnly(text) {
  return stripBlock(text, 'claude-only').replace(/\n{3,}/g, '\n\n')
}

function forProvider(text, provider) {
  const withoutClaude = stripBlock(text, 'claude-only')
  const result = provider === 'agy'
    ? unwrapBlock(withoutClaude, 'orchestrator')
    : stripBlock(withoutClaude, 'orchestrator')
  return result.replace(/\n{3,}/g, '\n\n')
}

function sourceRules(source = SOURCE) {
  const dir = path.join(source, 'rules')
  return list(dir).filter((name) => name.endsWith('.md')).map((name) => {
    const { metadata, body } = frontmatter(read(path.join(dir, name)))
    const block = /^paths:[ \t]*\n((?:[ \t]+- [^\n]+(?:\n|$))+)/m.exec(metadata)
    const globs = block && [...block[1].matchAll(/^[ \t]+- (.+)$/gm)].map((match) => scalar(match[1]))
    if (/^paths:/m.test(metadata) && !globs) throw new Error(`Unsupported paths list in rules/${name}`)
    return { name, globs, body }
  })
}

function rulesTable(configDir, source = SOURCE) {
  const rows = sourceRules(source).map(({ name, globs }) => {
    const scope = globs ? globs.map((glob) => `\`${glob.replaceAll('|', '\\|')}\``).join(', ') : 'Every task'
    return `| ${scope} | \`${path.join(configDir, 'rules', name).split(path.sep).join('/')}\` |`
  })
  return [
    '## Rules',
    '',
    'Read each rule that applies to your task. Read rules with file patterns before you edit matching files.',
    '',
    '| When to read | Rule file |',
    '| --- | --- |',
    ...rows,
  ].join('\n')
}

function globalRules(provider, configDir, source = SOURCE, { customSource = false } = {}) {
  const shared = forProvider(read(path.join(source, 'CLAUDE.md')), provider)
    .replace(/^- Stack detail lives in path-scoped rules.*\n/m, '')
    .trim()
  const sourceExtra = path.join(source, 'scripts', 'agents', `${provider}-extra.md`)
  const extraFile = fs.existsSync(sourceExtra) ? sourceExtra : path.join(__dirname, `${provider}-extra.md`)
  let extra = fs.existsSync(extraFile) ? read(extraFile).trim() : ''
  if (provider === 'agy' && customSource) {
    const skillsDir = `${path.join(configDir, 'skills').split(path.sep).join('/')}/`
    extra = extra.replaceAll('~/.claude/skills/', skillsDir)
  }
  // agy lists its topic rules natively (see agyRules), so its file puts the
  // implementer contract first and has no rules table.
  const parts = provider === 'agy' ? [extra, shared] : [shared, rulesTable(configDir, source), extra]
  return [`<!-- ${MARKER} -->`, ...parts].filter(Boolean).join('\n\n') + '\n'
}

// agy has no Claude tools such as WebFetch, Scrapling or the web-fetch agent.
const AGY_SKIPPED_RULES = new Set(['web-research.md'])
const AGY_SKILL_EXCLUDE = /^(\.|_|paseo|THIRD_PARTY|synced$|upstream\.json$)/i
// Keep push/release skills Claude-only; agy still needs planning/workflow skills when acting as main.
const AGY_SKIPPED_SKILLS = new Set(['ship', 'release'])
const AGY_RULE_LIMIT = 24_000
const AGY_RULE_WARNING = 22_000
const AGY_ALWAYS_ON_TOKEN_WARNING = 16_000

// agy 1.5.20 ignores `trigger: glob` in the CLI. `model_decision` rules are
// listed with their description, and the model reads them before matching work.
function agyRule({ name, globs, body }) {
  const text = forProvider(body, 'agy').trim()
  if (!text) return null
  let header = 'trigger: always_on'
  if (globs) {
    const title = /^# (.+)$/m.exec(text)?.[1].trim() ?? path.basename(name, '.md')
    const description = `${title}. Read this rule before you read or edit files that match ${globs.join(', ')}`
    // agy shows the description verbatim, so it must be a plain YAML scalar.
    if (/[\n"']|: | #/.test(description)) throw new Error(`Unsupported description for rules/${name}`)
    header = `trigger: model_decision\ndescription: ${description}`
  }
  return `---\n${header}\n---\n<!-- ${MARKER} -->\n\n${text}\n`
}

function agyRules(source = SOURCE) {
  const rules = new Map()
  for (const rule of sourceRules(source)) {
    if (AGY_SKIPPED_RULES.has(rule.name)) continue
    const content = agyRule(rule)
    if (content) rules.set(rule.name, content)
  }
  return rules
}

// agy cuts every rule file after 24,000 bytes and gives always-on rules a
// shared budget of 20,000 tokens. Bytes / 3 is a cautious token estimate.
function checkAgySizes(files, warn) {
  let alwaysOn = 0
  for (const [label, content] of files) {
    const bytes = Buffer.byteLength(content)
    if (bytes > AGY_RULE_LIMIT) throw new Error(`Antigravity ${label} has ${bytes} bytes, over 24 KB`)
    if (bytes > AGY_RULE_WARNING) warn(`Antigravity ${label} has ${bytes} bytes, close to the 24 KB limit`)
    if (!content.startsWith('---\ntrigger: model_decision\n')) alwaysOn += bytes
  }
  const tokens = Math.ceil(alwaysOn / 3)
  if (tokens > AGY_ALWAYS_ON_TOKEN_WARNING) {
    warn(`Antigravity always-on rules use about ${tokens} tokens of the 20,000-token budget`)
  }
}

function command(provider, configDir, script) {
  const file = path.join(configDir, 'scripts', 'hooks', script).split(path.sep).join('/')
  const node = process.execPath.split(path.sep).join('/')
  const quote = (value) => `'${value.replaceAll("'", WINDOWS ? "''" : "'\\''")}'`
  if (provider === 'agy' && WINDOWS) {
    const systemRoot = process.env.SystemRoot ?? ''
    if (!/^[a-z]:[\\/][a-z0-9_.\\/-]+$/i.test(systemRoot)) {
      throw new Error('Antigravity requires a Windows SystemRoot that can be passed to cmd without quotes')
    }
    const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // Antigravity passes the command as a cmd argument. Avoid cmd's quote parsing
    // and pass the absolute paths as data inside the PowerShell command.
    const decodePath = (value) => {
      const encoded = Buffer.from(value, 'utf8').toString('base64')
      return `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`
    }
    const launcher = [
      "$ErrorActionPreference = 'Stop'",
      "$ProgressPreference = 'SilentlyContinue'",
      '[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)',
      `$nodePath = ${decodePath(node)}`,
      `$hookPath = ${decodePath(file)}`,
      '[Console]::In.ReadToEnd() | & $nodePath $hookPath --agent=agy',
      'exit $LASTEXITCODE',
    ].join('\n')
    const encoded = Buffer.from(launcher, 'utf16le').toString('base64')
    return `${powershell} -NoProfile -NonInteractive -EncodedCommand ${encoded}`
  }
  return `${WINDOWS ? '& ' : ''}${quote(node)} ${quote(file)} --agent=${provider}`
}

const json = (value) => JSON.stringify(value, null, 2) + '\n'

function hooks(provider, configDir) {
  const generated = {}
  for (const { event, script, timeout, tool } of manifest) {
    const handler = { type: 'command', command: command(provider, configDir, script), timeout }
    const matcher = MATCHERS[provider][tool]
    const entry = provider === 'agy' && !matcher ? handler : { ...(matcher && { matcher }), hooks: [handler] }
    generated[event] ??= []
    generated[event].push(entry)
  }
  return provider === 'codex'
    ? json({ description: MARKER, hooks: generated })
    : json({ [MARKER]: { enabled: true, ...generated } })
}

function codexAgents(source = SOURCE) {
  const dir = path.join(source, 'agents')
  const agents = new Map()
  for (const file of list(dir).filter((name) => name.endsWith('.md'))) {
    const { metadata, body } = frontmatter(read(path.join(dir, file)))
    const name = scalar(/^name:[ \t]*(.*)$/m.exec(metadata)?.[1] ?? '')
    const description = scalar(/^description:[ \t]*(.*)$/m.exec(metadata)?.[1] ?? '')
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !description || !body.trim() || agents.has(name)) {
      throw new Error(`Invalid or duplicate agent in agents/${file}`)
    }
    const values = { name, description, developer_instructions: body.trim() }
    const toml = Object.entries(values).map(([key, value]) =>
      `${key} = ${JSON.stringify(value).replaceAll('\x7f', '\\u007f')}`)
    agents.set(name, [`# ${MARKER}`, ...toml, ''].join('\n'))
  }
  return agents
}

const OPENCODE_PROTECTED_RESOURCES = [
  '*.env', '*.env.*', '*.envrc', '*.env-*', '*.env_*', '*.env:*', '*.env *',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.ppk', '*.jks', '*.keystore',
  '*id_rsa*', '*id_ed25519*', '*id_ecdsa*', '*id_dsa*',
  '*.npmrc', '*.netrc', '*.pypirc', '*.tfvars*', '*credentials*', '*secret*',
  // Windows can expose protected filenames through DOS short names.
  ...Array.from('123456789', (digit) => `*~${digit}*`),
]
// Shell resources can include quotes and arguments after the filename.
const OPENCODE_SHELL_PROTECTED = OPENCODE_PROTECTED_RESOURCES.map((resource) =>
  resource.endsWith('*') ? resource : `${resource}*`)

function opencodeProtectedRules(actions) {
  return actions.flatMap((action) => [
    ...OPENCODE_PROTECTED_RESOURCES.map((resource) => ({ action, resource, effect: 'deny' })),
    { action, resource: '*.env.example', effect: 'allow' },
  ])
}

function opencodeAgentMarkdown(description, permissionRules, body) {
  const permissionLines = permissionRules.flatMap(({ action, resource, effect }) => [
    `  - action: ${action === '*' ? '"*"' : action}`,
    `    resource: ${JSON.stringify(resource)}`,
    `    effect: ${effect}`,
  ])
  return [
    '---',
    `description: ${description}`,
    'mode: primary',
    'permissions:',
    ...permissionLines,
    '---',
    `<!-- ${MARKER} -->`,
    '',
    body,
    '',
  ].join('\n')
}

const OPENCODE_SAFE_GIT_COMMANDS = [
  'git status',
  'git diff',
  'git log',
  'git show',
  'git ls-files',
  'git rev-parse --abbrev-ref HEAD',
  'git branch --show-current',
]

function opencodeExplorerAgent() {
  // Omit grep: OpenCode v2.4.6 passes the search pattern/dir as resource, so grep bypasses file-path denials.
  const readTools = ['read', 'glob', 'list']
  return opencodeAgentMarkdown(
    'Read-only repository explorer',
    [
      { action: '*', resource: '*', effect: 'deny' },
      ...readTools.map((action) => ({ action, resource: '*', effect: 'allow' })),
      ...opencodeProtectedRules(readTools),
      { action: 'grep', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'task', resource: '*', effect: 'deny' },
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
      ...OPENCODE_SAFE_GIT_COMMANDS.map((resource) => ({ action: 'shell', resource, effect: 'allow' })),
    ],
    'Read-only review. Do not edit, create or delete files. Do not commit, push or change branches. Answer with file:line references. Start no other agents.',
  )
}

// Pushes, GitHub writes and remote or admin commands ask first. These patterns match command text only, so a
// wrapped command passes them. They stop mistakes, not a hostile model.
const OPENCODE_SHELL_APPROVAL = [
  'git push*', 'git * push*', 'gh pr create*', 'gh pr merge*', 'gh pr edit*', 'gh pr close*',
  'gh pr comment*', 'gh pr review*', 'gh release *', 'gh api *',
  'gh workflow run*', 'gh run rerun*', 'gh run cancel*', 'gh run delete*', 'gh secret *', 'gh variable set*', 'gh variable delete*', 'gh repo edit*', 'gh repo delete*', 'git remote set-url*', 'ssh *', 'scp *', 'rsync *', 'bao *', 'sudo *', 'docker push*', 'mongosh*',
]

function opencodeImplementerFastAgent() {
  const readTools = ['read', 'glob', 'list']
  const fileTools = [...readTools, 'edit']
  return opencodeAgentMarkdown(
    'Fast worktree implementer',
    [
      { action: '*', resource: '*', effect: 'deny' },
      ...fileTools.map((action) => ({ action, resource: '*', effect: 'allow' })),
      ...opencodeProtectedRules(fileTools),
      { action: 'grep', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'task', resource: '*', effect: 'deny' },
      // Open shell (accepted risk, #70): the worker can reach whatever its OS user can.
      { action: 'shell', resource: '*', effect: 'allow' },
      ...OPENCODE_SHELL_APPROVAL.map((resource) => ({ action: 'shell', resource, effect: 'ask' })),
      ...OPENCODE_SHELL_PROTECTED.map((resource) => ({ action: 'shell', resource, effect: 'deny' })),
      { action: 'question', resource: '*', effect: 'allow' },
    ],
    'You are a worker. Implement the ticket in the brief. Start no other agents.',
  )
}

function stat(file) {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false })
  } catch (error) {
    if (error.code === 'ENOTDIR') return undefined
    throw error
  }
}

function linkTarget(file, info) {
  if (!info?.isSymbolicLink()) return null
  return path.resolve(path.dirname(file), fs.readlinkSync(file).replace(/^\\\\\?\\/, ''))
}

function samePath(a, b) {
  return WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b
}

function managed(text) {
  return text.startsWith(`<!-- ${MARKER} -->\n`) || text.startsWith(`# ${MARKER}\n`) ||
    text.startsWith(`{\n  "description": "${MARKER}",\n`) ||
    text.startsWith(`{\n  "$comment": "${MARKER}",\n`) || text.startsWith(`{\n  "${MARKER}": {\n`) ||
    (text.startsWith('---\n') && text.includes(`\n---\n<!-- ${MARKER} -->\n`))
}

function checkParents(home, target) {
  const parts = path.relative(home, target).split(path.sep).slice(0, -1)
  let dir = home
  for (const part of parts) {
    dir = path.join(dir, part)
    const info = stat(dir)
    if (info && !info.isDirectory()) throw new Error(`Expected a regular directory at ${dir}`)
  }
}

function checkLegacyHooks(target, provider) {
  const info = stat(target)
  if (!info) return
  if (!info.isFile()) throw new Error(`Expected a regular hook file at ${target}`)
  const previous = read(target)
  const config = JSON.parse(previous)
  if (managed(previous)) return
  const keys = Object.keys(config)
  if (!keys.length) return
  const legacyCommands = new Set(['rtk-rewrite.js', 'worker-check.js', ...manifest.map(({ script }) => script)]
    .map((script) => `node "$HOME/.claude/scripts/hooks/${script}"`))
  if (provider === 'codex' && config.hooks && keys.every((key) => ['description', 'hooks'].includes(key)) &&
      Object.values(config.hooks).every((entries) => Array.isArray(entries) && entries.every((entry) =>
        Array.isArray(entry.hooks) && entry.hooks.every(({ command }) => legacyCommands.has(command))))) return
  throw new Error(`Review existing hooks before migrating ${target}`)
}

// Skills with disable-model-invocation are started only by the user in Claude Code.
// Other tools may not honor that field, so they do not get these skills.
function userOnly(skillDir) {
  const file = path.join(skillDir, 'SKILL.md')
  if (!stat(file)?.isFile()) return false
  const front = read(file).match(/^---\r?\n([\s\S]*?)\r?\n---/)
  return Boolean(front && /^disable-model-invocation:\s*true\s*$/m.test(front[1]))
}

function planSync(home, { only, warn }) {
  const envSource = process.env.AGENT_SOURCE_DIR
  const source = envSource ? path.resolve(envSource) : SOURCE
  const configDir = envSource ? source : path.join(home, '.claude')
  const legacyClaude = path.join(home, '.claude')
  const sourceSkills = path.join(source, 'skills')
  const configSkills = path.join(configDir, 'skills')
  const skillNames = list(sourceSkills)
  const changes = []
  function file(target, content) {
    const info = stat(target)
    if (info && !info.isFile() && !info.isSymbolicLink()) throw new Error(`Expected a file at ${target}`)
    const previous = info?.isFile() ? read(target) : null
    if (previous !== content) changes.push({ target, content, backup: Boolean(info && !managed(previous ?? '')) })
  }
  function retire(target) {
    changes.push({ target, backup: true })
  }

  if (!only || only === 'codex') {
    const codex = path.join(home, '.codex')
    for (const target of [
      path.join(codex, 'agents', 'entry'),
      path.join(home, '.agents', 'skills', 'entry'),
      path.join(legacyClaude, 'AGENTS.md'),
    ]) checkParents(home, target)
    checkLegacyHooks(path.join(codex, 'hooks.json'), 'codex')
    file(path.join(codex, 'AGENTS.md'), globalRules('codex', configDir, source, { customSource: Boolean(envSource) }))
    file(path.join(codex, 'hooks.json'), hooks('codex', configDir))
    const agents = codexAgents(source)
    for (const [name, content] of agents) file(path.join(codex, 'agents', `${name}.toml`), content)
    for (const name of list(path.join(codex, 'agents')).filter((name) => name.endsWith('.toml'))) {
      if (agents.has(path.basename(name, '.toml'))) continue
      const target = path.join(codex, 'agents', name)
      if (['refactor-cleaner.toml', 'tdd-guide.toml'].includes(name) ||
          (stat(target)?.isFile() && managed(read(target)))) retire(target)
    }

    const codexSkills = path.join(home, '.agents', 'skills')
    const skills = new Set(skillNames.filter((name) =>
      !/^(\.|paseo|synced$)/i.test(name) && stat(path.join(sourceSkills, name, 'SKILL.md'))?.isFile() &&
      !userOnly(path.join(sourceSkills, name))))
    for (const name of skills) {
      const target = path.join(codexSkills, name)
      const link = path.join(configSkills, name)
      const info = stat(target)
      const old = linkTarget(target, info)
      if (!old || !samePath(old, link)) changes.push({ target, link, backup: Boolean(info) })
    }
    for (const name of list(codexSkills)) {
      if (skills.has(name) || /^paseo/i.test(name)) continue
      const target = path.join(codexSkills, name)
      const link = linkTarget(target, stat(target))
      const expected = path.join(configSkills, name)
      if (link && samePath(link, expected) &&
          (!stat(path.join(sourceSkills, name, 'SKILL.md')) || userOnly(path.join(sourceSkills, name)))) retire(target)
    }

    const staleRules = path.join(legacyClaude, 'AGENTS.md')
    if (stat(staleRules)?.isFile() && read(staleRules).includes('~/.Codex/rules/')) retire(staleRules)
  }

  if (!only || only === 'agy') {
    const agy = path.join(home, '.gemini', 'config')
    const agyRulesDir = path.join(agy, 'rules')
    checkParents(home, path.join(agyRulesDir, 'entry'))
    checkLegacyHooks(path.join(agy, 'hooks.json'), 'agy')
    const agents = globalRules('agy', configDir, source, { customSource: Boolean(envSource) })
    const rules = agyRules(source)
    checkAgySizes([['AGENTS.md', agents], ...[...rules].map(([name, content]) => [`rules/${name}`, content])], warn)
    file(path.join(agy, 'AGENTS.md'), agents)
    for (const [name, content] of rules) file(path.join(agyRulesDir, name), content)
    for (const name of list(agyRulesDir).filter((name) => name.endsWith('.md') && !rules.has(name))) {
      const target = path.join(agyRulesDir, name)
      if (stat(target)?.isFile() && managed(read(target))) retire(target)
    }
    file(path.join(agy, 'hooks.json'), hooks('agy', configDir))
    // agy owns this file (sign-in folders, trusted workspaces), so only the
    // model key is set. A wrong default made agy use the Claude and GPT pool.
    const agySettings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json')
    checkParents(home, agySettings)
    let settings = {}
    if (stat(agySettings)?.isFile()) {
      try {
        settings = JSON.parse(read(agySettings))
      } catch {
        settings = undefined
      }
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error(`Fix the JSON in ${agySettings}, then run the sync again`)
      }
    }
    if (settings.model !== AGY_MODEL) file(agySettings, json({ ...settings, model: AGY_MODEL }))
    file(path.join(agy, 'skills.json'), json({
      $comment: MARKER,
      entries: [{
        path: configSkills.split(path.sep).join('/'),
        exclude: skillNames.filter((name) =>
          AGY_SKILL_EXCLUDE.test(name) || AGY_SKIPPED_SKILLS.has(name)),
      }],
    }))
  }
  if (!only || only === 'opencode') {
    const opencodeDir = path.join(home, '.config', 'opencode')
    const opencodeAgentsFile = path.join(opencodeDir, 'AGENTS.md')
    const explorerAgentFile = path.join(opencodeDir, 'agents', 'explorer-opencode.md')
    const fastAgentFile = path.join(opencodeDir, 'agents', 'implementer-fast.md')
    checkParents(home, explorerAgentFile)
    file(opencodeAgentsFile, globalRules('opencode', configDir, source, { customSource: Boolean(envSource) }))
    file(explorerAgentFile, opencodeExplorerAgent())
    const fastAgentInfo = stat(fastAgentFile)
    const fastAgentManaged = fastAgentInfo?.isFile() && managed(read(fastAgentFile))
    // A user-owned file with this name stays untouched.
    if (!fastAgentInfo || fastAgentManaged) file(fastAgentFile, opencodeImplementerFastAgent())
    else warn(`${fastAgentFile} is user-owned; implementer-fast runs with its permissions`)
  }
  return changes
}

function applyChange({ target, content, link, backup }, home, backupRoot) {
  let saved
  let moved = false
  let pending
  try {
    if (content !== undefined || link) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      pending = `${target}.${randomUUID()}.tmp`
      if (link) fs.symlinkSync(link, pending, WINDOWS ? 'junction' : 'dir')
      else fs.writeFileSync(pending, content, { flag: 'wx' })
    }
    if (backup && stat(target)) {
      saved = path.join(backupRoot, path.relative(home, target))
      fs.mkdirSync(path.dirname(saved), { recursive: true, mode: 0o700 })
      if (content !== undefined && stat(target)?.isFile()) {
        fs.copyFileSync(target, saved, fs.constants.COPYFILE_EXCL)
      } else {
        fs.renameSync(target, saved)
        moved = true
      }
    }
    if (pending) fs.renameSync(pending, target)
  } catch (error) {
    if (moved && !stat(target)) fs.renameSync(saved, target)
    throw error
  } finally {
    if (pending && stat(pending)) fs.unlinkSync(pending)
  }
}

function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: {
      'dry-run': { type: 'boolean' },
      home: { type: 'string' },
      only: { type: 'string' },
    },
  })
  if (values.only !== undefined && !PROVIDERS.has(values.only)) {
    throw new Error('--only must be codex, agy, or opencode')
  }
  if (values.home === '') throw new Error('--home needs a directory')
  const home = path.resolve(values.home ?? os.homedir())
  const changes = planSync(home, { only: values.only, warn: (message) => console.warn(`Warning: ${message}`) })
  if (changes.some(({ backup }) => backup)) checkParents(home, path.join(home, '.claude-sync-backup', 'entry'))
  const date = new Date().toISOString().replaceAll(':', '-')
  const backupRoot = path.join(home, '.claude-sync-backup', `${date}-${randomUUID()}`)
  for (const change of changes) {
    const { target, content, link, backup } = change
    const action = link ? 'Link' : content === undefined ? 'Retire' : 'Write'
    if (!values['dry-run']) applyChange(change, home, backupRoot)
    console.log(`${action} ${target}${link ? ` -> ${link}` : ''}${backup ? ' (backup)' : ''}`)
  }
  if (!changes.length) console.log('Agent configuration is up to date.')
  if (!values['dry-run'] && stat(backupRoot)) console.log(`Backup: ${backupRoot}`)
}

module.exports = { AGY_SKILL_EXCLUDE, agyRule, checkAgySizes, claudeOnly, forProvider }

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(`Agent sync failed: ${error.message}`)
    process.exitCode = 1
  }
}
