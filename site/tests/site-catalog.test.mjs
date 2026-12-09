import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildSearchItems,
  buildSiteCatalog,
  getPaginationMeta,
  GUIDES,
} from '../src/lib/site-catalog.mjs';

const testsDir = dirname(fileURLToPath(import.meta.url));
const siteDir = resolve(testsDir, '..');
const realSkillPagesDir = join(siteDir, 'src', 'content', 'docs', 'skills');

const tempDirs = [];

function createFixturePages(pages) {
  const dir = mkdtempSync(join(tmpdir(), 'signalbox-catalog-'));
  tempDirs.push(dir);

  for (const page of pages) {
    const lines = [
      '---',
      `title: ${page.title ?? page.slug}`,
      ...(page.description ? [`description: ${JSON.stringify(page.description)}`] : []),
      `group: ${page.group}`,
      `runner: ${page.runner ?? 'main session'}`,
      `provider: ${page.provider ?? 'both'}`,
      `trigger: ${page.trigger ?? 'user only'}`,
      `upstream: ${page.upstream ?? true}`,
      ...(page.order === undefined ? [] : ['sidebar:', `  order: ${page.order}`]),
      '---',
      '',
      page.body ?? `## What it does\n\n\`${page.slug}\` builds one thing.`,
    ];
    writeFileSync(join(dir, `${page.slug}.md`), lines.join('\n'), 'utf8');
  }

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('site catalog', () => {
  it('assigns sequential two-digit lever numbers in workflow order then Toolbox alphabetically', () => {
    const dir = createFixturePages([
      { slug: 'zeta', group: 'Toolbox' },
      { slug: 'alpha', group: 'Toolbox' },
      { slug: 'tdd', group: 'Build', order: 3, runner: 'Paseo worker', trigger: 'model too' },
      { slug: 'implement-spec', group: 'Build', order: 1 },
      { slug: 'to-spec', group: 'Plan', order: 1 },
      { slug: 'grill-with-docs', group: 'Shape', order: 1 },
      { slug: 'ship', group: 'Review and ship', order: 1, provider: 'Claude', upstream: false },
    ]);

    const catalog = buildSiteCatalog({ skillPagesDir: dir });

    assert.deepEqual(
      catalog.skills.map((s) => [s.leverNumber, s.slug, s.group]),
      [
        ['01', 'grill-with-docs', 'Shape'],
        ['02', 'to-spec', 'Plan'],
        ['03', 'implement-spec', 'Build'],
        ['04', 'tdd', 'Build'],
        ['05', 'ship', 'Review and ship'],
        ['06', 'alpha', 'Toolbox'],
        ['07', 'zeta', 'Toolbox'],
      ],
    );
  });

  it('derives display labels, worker flag, command, groupId, and clean summaries', () => {
    const dir = createFixturePages([
      {
        slug: 'grill-with-docs',
        group: 'Shape',
        order: 1,
        runner: 'main session',
        provider: 'both',
        trigger: 'user only',
        body: '## What it does\n\n`grill-with-docs` runs [grilling](/skills/grilling/) and **domain-modeling** together. Second sentence.',
      },
      {
        slug: 'review',
        group: 'Review and ship',
        order: 1,
        runner: 'Paseo worker',
        provider: 'agy',
        trigger: 'model too',
        body: '## What it does\n\n`review` checks changes across three passes:',
      },
      {
        slug: 'custom',
        group: 'Toolbox',
        description: 'Explicit frontmatter summary.',
        provider: 'Claude',
        upstream: false,
      },
    ]);

    const catalog = buildSiteCatalog({ skillPagesDir: dir });
    const grill = catalog.bySlug.get('grill-with-docs');
    assert.equal(grill.runnerLabel, 'Main session');
    assert.equal(grill.isWorker, false);
    assert.equal(grill.providerLabel, 'Claude and agy');
    assert.equal(grill.triggerLabel, 'User only');
    assert.equal(grill.command, '/grill-with-docs');
    assert.equal(grill.groupId, 'p-shape');
    assert.equal(grill.summary, 'Runs grilling and domain-modeling together.');

    const review = catalog.bySlug.get('review');
    assert.equal(review.runnerLabel, 'Paseo worker');
    assert.equal(review.isWorker, true);
    assert.equal(review.providerLabel, 'agy');
    assert.equal(review.triggerLabel, 'Model too');
    assert.equal(review.groupId, 'p-ship');
    assert.equal(review.summary, 'Checks changes across three passes.');

    const custom = catalog.bySlug.get('custom');
    assert.equal(custom.providerLabel, 'Claude');
    assert.equal(custom.groupId, 'toolbox');
    assert.equal(custom.summary, 'Explicit frontmatter summary.');
  });

  it('exposes guides metadata and pagination meta for skills, guides, and install', () => {
    const dir = createFixturePages([
      { slug: 'to-tickets', group: 'Plan', order: 2 },
      { slug: 'implement-spec', group: 'Build', order: 1 },
    ]);
    const catalog = buildSiteCatalog({ skillPagesDir: dir });

    assert.deepEqual(
      GUIDES.map((g) => g.slug),
      ['workflow', 'paseo', 'agents', 'bash-guard', 'reference'],
    );

    assert.deepEqual(getPaginationMeta(catalog, '/skills/to-tickets/'), {
      group: 'Plan',
      leverNumber: '01',
    });
    assert.deepEqual(getPaginationMeta(catalog, '/skills/implement-spec'), {
      group: 'Build',
      leverNumber: '02',
    });
    assert.deepEqual(getPaginationMeta(catalog, '/guides/workflow/'), {
      group: 'Guides',
      leverNumber: null,
    });
    assert.deepEqual(getPaginationMeta(catalog, '/install/'), {
      group: 'Start',
      leverNumber: null,
    });
  });

  it('builds search items containing Install, skills with lever numbers, and guides', () => {
    const dir = createFixturePages([
      { slug: 'tdd', group: 'Build', order: 1, runner: 'Paseo worker', trigger: 'model too' },
    ]);
    const catalog = buildSiteCatalog({ skillPagesDir: dir });
    const items = buildSearchItems(catalog);

    assert.equal(items[0].name, 'Install');
    assert.equal(items[0].href, '/install/');
    assert.equal(items[0].leverNumber, null);

    assert.equal(items[1].name, 'tdd');
    assert.equal(items[1].leverNumber, '01');
    assert.equal(items[1].group, 'Build');
    assert.equal(items[1].href, '/skills/tdd/');

    assert.equal(items.length, 1 + 1 + GUIDES.length);
  });

  it('assigns lever numbers 01 through 28 on the real repo skill pages', () => {
    const catalog = buildSiteCatalog({ skillPagesDir: realSkillPagesDir });
    assert.equal(catalog.skills.length, 28);
    assert.equal(catalog.skills[0].leverNumber, '01');
    assert.equal(catalog.skills[0].slug, 'grill-with-docs');
    assert.equal(catalog.bySlug.get('implement-spec')?.leverNumber, '05');
    assert.equal(catalog.bySlug.get('tdd')?.leverNumber, '07');
    assert.equal(catalog.bySlug.get('tdd')?.isWorker, true);
    assert.equal(catalog.skills[25].leverNumber, '26');
    assert.equal(catalog.skills[25].slug, 'wayfinder');
    assert.equal(catalog.skills[27].leverNumber, '28');
    assert.equal(catalog.skills[27].slug, 'writing-for-agents');
  });
});
