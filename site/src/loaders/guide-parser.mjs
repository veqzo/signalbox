const GUIDE_LINK_REWRITES = [
  [/\]\(workflow\.md(#[^)]*)?\)/g, '](/guides/workflow/$1)'],
  [/\]\(paseo\.md(#[^)]*)?\)/g, '](/guides/paseo/$1)'],
  [/\]\(agents\.md(#[^)]*)?\)/g, '](/guides/agents/$1)'],
  [/\]\(bash-guard\.md(#[^)]*)?\)/g, '](/guides/bash-guard/$1)'],
  [/\]\(reference\.md(#[^)]*)?\)/g, '](/guides/reference/$1)'],
  [/\]\(\.\.\/INSTALL\.md(#[^)]*)?\)/g, '](/install/$1)'],
  [/\]\(\.\.\/README\.md(#[^)]*)?\)/g, '](https://github.com/veqzo/signalbox#readme)'],
  [/\]\(\.\.\/(plugin|setup)\/([^)]*)\)/g, '](https://github.com/veqzo/signalbox/tree/main/$1/$2)'],
  [/\]\(\.\.\/(plugin|setup)\)/g, '](https://github.com/veqzo/signalbox/tree/main/$1)'],
  [/\]\((?:\.\/)?assets\/([^)]+)\)/g, '](/assets/$1)'],
  [/(\bsrc\s*=\s*)(["'])(?:\.\/)?assets\/([^"']+)\2/gi, '$1$2/assets/$3$2'],
];

/**
 * Extract the title from a hand-written Markdown guide and rewrite repo-relative links
 * so it renders cleanly inside Starlight without duplicating the file in `site/`.
 */
export function parseGuideMarkdown(raw, slug) {
  const normalized = raw.replace(/\r\n/g, '\n');
  const headingMatch = normalized.match(/^#\s+(.+)\n+/);
  const title = headingMatch ? headingMatch[1].trim() : slug;
  let body = headingMatch ? normalized.slice(headingMatch[0].length) : normalized;

  for (const [pattern, replacement] of GUIDE_LINK_REWRITES) {
    body = body.replace(pattern, replacement);
  }

  return { title, body };
}
