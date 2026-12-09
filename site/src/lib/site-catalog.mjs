import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSkillSidebar } from './skill-sidebar.mjs';

export const GUIDES = [
  {
    slug: 'workflow',
    title: 'Workflow',
    fullTitle: 'The GitHub Issues workflow',
    href: '/guides/workflow/',
    summary: 'How a feature goes from an idea to a merged PR',
    badge: 'guide',
    icon: 'workflow',
  },
  {
    slug: 'paseo',
    title: 'Paseo',
    fullTitle: 'Paseo with Claude Code, OpenCode, and the Antigravity CLI',
    href: '/guides/paseo/',
    summary: 'Agent profiles, model routing, OpenCode Go, and host setup',
    badge: 'guide',
    icon: 'paseo',
  },
  {
    slug: 'agents',
    title: 'Agent routing',
    fullTitle: 'Agent routing',
    href: '/guides/agents/',
    summary: 'Route labels, OpenCode eligibility, escalation, and usage limits',
    badge: 'guide',
    icon: 'workflow',
  },
  {
    slug: 'bash-guard',
    title: 'Bash guard',
    fullTitle: 'bash-guard.js',
    href: '/guides/bash-guard/',
    summary: 'How the command guard decides',
    badge: 'guide',
    icon: 'shield',
  },
  {
    slug: 'reference',
    title: 'Reference',
    fullTitle: 'Reference',
    href: '/guides/reference/',
    summary: 'Every rule, skill, hook, permission and setting',
    badge: 'reference',
    icon: 'doc',
  },
];

const GROUP_IDS = {
  Shape: 'p-shape',
  Plan: 'p-plan',
  Build: 'p-build',
  'Review and ship': 'p-ship',
  Toolbox: 'toolbox',
};

const RUNNER_LABELS = {
  'main session': 'Main session',
  'Paseo worker': 'Paseo worker',
};

const PROVIDER_LABELS = {
  both: 'Claude and agy',
  Claude: 'Claude',
  agy: 'agy',
};

const TRIGGER_LABELS = {
  'user only': 'User only',
  'model too': 'Model too',
};

function unquoteScalar(value) {
  const trimmed = String(value ?? '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return trimmed;
}

function parseFrontmatterField(frontmatter, key) {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm'));
  return match ? unquoteScalar(match[1]) : '';
}

function stripMarkdown(text) {
  return String(text ?? '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractWhatItDoesSummary(body, slug) {
  const sectionMatch = body.match(/^##\s+What it does\s*\n+([\s\S]*?)(?=\n##\s|$)/m);
  if (!sectionMatch) return '';

  const lines = sectionMatch[1].split('\n');
  const paragraphLines = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    if (line.startsWith('#') || line.startsWith(':::')) break;
    paragraphLines.push(line);
  }

  let plain = stripMarkdown(paragraphLines.join(' '));
  if (!plain) return '';

  const sentenceBreak = plain.search(/\.(?:\s|$)/);
  if (sentenceBreak !== -1) {
    plain = plain.slice(0, sentenceBreak + 1);
  }

  if (slug) {
    const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    plain = plain.replace(new RegExp(`^${escapedSlug}\\s+`, 'i'), '');
  }

  plain = plain.replace(/:\s*$/, '.').trim();
  if (!plain) return '';

  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

function normalizePath(href) {
  const clean = String(href ?? '').split(/[?#]/)[0].trim();
  if (!clean || clean === '/') return '/';
  const withLead = clean.startsWith('/') ? clean : `/${clean}`;
  return withLead.endsWith('/') ? withLead : `${withLead}/`;
}

/**
 * Build an ordered skill catalog with sequential lever numbers
 * derived from `buildSkillSidebar` and Skill page frontmatter.
 */
export function buildSiteCatalog({ skillPagesDir }) {
  const sidebarGroups = buildSkillSidebar(skillPagesDir);
  const skills = [];
  const bySlug = new Map();
  const byHref = new Map();
  const groups = [];

  let index = 0;
  for (const sidebarGroup of sidebarGroups) {
    const groupSkills = [];
    for (const item of sidebarGroup.items) {
      const slug = item.label;
      const raw = readFileSync(join(skillPagesDir, `${slug}.md`), 'utf8').replace(/\r\n/g, '\n');
      const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n*([\s\S]*)$/);
      const frontmatter = fmMatch ? fmMatch[1] : '';
      const body = fmMatch ? fmMatch[2] : raw;

      index += 1;
      const leverNumber = String(index).padStart(2, '0');
      const group = parseFrontmatterField(frontmatter, 'group') || sidebarGroup.label;
      const runner = parseFrontmatterField(frontmatter, 'runner');
      const provider = parseFrontmatterField(frontmatter, 'provider');
      const trigger = parseFrontmatterField(frontmatter, 'trigger');
      const upstream = parseFrontmatterField(frontmatter, 'upstream') === 'true';
      const description = parseFrontmatterField(frontmatter, 'description');
      const summary = description || extractWhatItDoesSummary(body, slug);
      const href = `/skills/${slug}/`;

      const skill = {
        slug,
        title: parseFrontmatterField(frontmatter, 'title') || slug,
        href,
        leverNumber,
        group,
        groupId: GROUP_IDS[group] ?? 'toolbox',
        runner,
        runnerLabel: RUNNER_LABELS[runner] ?? runner,
        isWorker: runner === 'Paseo worker',
        provider,
        providerLabel: PROVIDER_LABELS[provider] ?? provider,
        trigger,
        triggerLabel: TRIGGER_LABELS[trigger] ?? trigger,
        command: `/${slug}`,
        upstream,
        summary,
      };

      skills.push(skill);
      groupSkills.push(skill);
      bySlug.set(slug, skill);
      byHref.set(href, skill);
    }

    groups.push({
      label: sidebarGroup.label,
      id: GROUP_IDS[sidebarGroup.label] ?? 'toolbox',
      skills: groupSkills,
    });
  }

  return {
    skills,
    groups,
    guides: GUIDES,
    bySlug,
    byHref,
  };
}

/**
 * Resolve `{ group, leverNumber }` metadata for pagination links (`prev`/`next`).
 */
export function getPaginationMeta(catalog, href) {
  const path = normalizePath(href);
  const skill = catalog.byHref.get(path);
  if (skill) {
    return {
      group: skill.group,
      leverNumber: skill.leverNumber,
    };
  }
  if (path.startsWith('/guides/')) {
    return {
      group: 'Guides',
      leverNumber: null,
    };
  }
  if (path === '/install/') {
    return {
      group: 'Start',
      leverNumber: null,
    };
  }
  return {
    group: 'signalbox',
    leverNumber: null,
  };
}

/**
 * Build the flat list of instant-search items for the Ctrl+K search dialog.
 */
export function buildSearchItems(catalog) {
  return [
    {
      name: 'Install',
      group: 'Start',
      leverNumber: null,
      href: '/install/',
      summary: 'Install signalbox with the agent wizard or as a Claude Code plugin.',
    },
    ...catalog.skills.map((skill) => ({
      name: skill.slug,
      group: skill.group,
      leverNumber: skill.leverNumber,
      href: skill.href,
      summary: skill.summary,
    })),
    ...catalog.guides.map((guide) => ({
      name: guide.title,
      group: 'Guides',
      leverNumber: null,
      href: guide.href,
      summary: guide.summary,
    })),
  ];
}
