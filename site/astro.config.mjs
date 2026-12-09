import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { fileURLToPath } from 'node:url';
import { docsAssetsIntegration } from './src/integrations/docs-assets.mjs';
import { rehypeMermaid } from './src/integrations/rehype-mermaid.mjs';
import { buildSkillSidebar } from './src/lib/skill-sidebar.mjs';

const skillPagesDir = fileURLToPath(new URL('./src/content/docs/skills', import.meta.url));
const docsAssetsDir = fileURLToPath(new URL('../docs/assets', import.meta.url));

export default defineConfig({
  site: 'https://docs.veqzo.dev',
  markdown: { rehypePlugins: [rehypeMermaid] },
  integrations: [
    docsAssetsIntegration({ docsAssetsDir }),
    starlight({
      title: 'signalbox',
      description:
        'Run Claude Code, OpenCode, and agy as one team. Specs and tickets in GitHub Issues, parallel workers in Paseo, guards in every agent.',
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/veqzo/signalbox',
        },
      ],
      expressiveCode: {
        themes: ['github-dark-default'],
        defaultProps: { wrap: true },
      },
      customCss: [
        '@fontsource-variable/geist',
        '@fontsource-variable/geist-mono',
        './src/styles/tokens.css',
        './src/styles/theme.css',
        './src/styles/home.css',
        './src/styles/docs.css',
      ],
      components: {
        ContentPanel: './src/components/ContentPanel.astro',
        Footer: './src/components/Footer.astro',
        Header: './src/components/Header.astro',
        MarkdownContent: './src/components/MarkdownContent.astro',
        MobileMenuFooter: './src/components/MobileMenuFooter.astro',
        MobileMenuToggle: './src/components/MobileMenuToggle.astro',
        PageFrame: './src/components/PageFrame.astro',
        PageSidebar: './src/components/PageSidebar.astro',
        PageTitle: './src/components/PageTitle.astro',
        Pagination: './src/components/Pagination.astro',
        Search: './src/components/Search.astro',
        Sidebar: './src/components/Sidebar.astro',
        ThemeProvider: './src/components/ThemeProvider.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
        TwoColumnContent: './src/components/TwoColumnContent.astro',
      },
      sidebar: [
        { label: 'Install', link: '/install/' },
        ...buildSkillSidebar(skillPagesDir),
        {
          label: 'Guides',
          items: [
            { label: 'Workflow', slug: 'guides/workflow' },
            { label: 'Paseo', slug: 'guides/paseo' },
            { label: 'Agent routing', slug: 'guides/agents' },
            { label: 'Bash Guard', slug: 'guides/bash-guard' },
            { label: 'Reference', slug: 'guides/reference' },
          ],
        },
      ],
    }),
  ],
});
