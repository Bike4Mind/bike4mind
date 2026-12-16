import { themes as prismThemes } from 'prism-react-renderer';
import type { Config } from '@docusaurus/types';
import { filterContributing } from './scripts/sidebar-helpers.mjs';
import type * as Preset from '@docusaurus/preset-classic';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

const config: Config = {
  title: 'Bike4Mind Documentation',
  tagline: 'Your bicycle for the mind in the age of AI',
  favicon: 'img/favicon.ico',

  // Use DOCS_URL from environment (set by SST) or fallback to production
  url: process.env.DOCS_URL || 'https://docs.bike4mind.com',
  baseUrl: '/',

  organizationName: 'bike4mind',
  projectName: 'docs',

  onBrokenLinks: 'throw',

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          routeBasePath: '/', // Serve docs at the root
          editUrl: 'https://github.com/Bike4Mind/bike4mind/tree/main/docs-site/',
          // sidebars.ts lists developers/contributing under Contribute, so drop it from the Developers category.
          async sidebarItemsGenerator({ defaultSidebarItemsGenerator, ...args }) {
            const items = await defaultSidebarItemsGenerator(args);
            if (args.item.dirName !== 'developers') return items;
            return filterContributing(items);
          },
          // Pages that live in the in-app help corpus but are not reviewed for the public site yet.
          // Default-excluded globs are repeated because setting `exclude` replaces them.
          exclude: [
            '**/_*.{js,jsx,ts,tsx,md,mdx}',
            '**/_*/**',
            '**/*.test.{js,jsx,ts,tsx}',
            '**/__tests__/**',
            'security/**',
            'developers/fleet-usage-export.md',
            'admin/data-lake-cost-governance.md',
            'features/libreoncology.md',
            'features/tavern/**',
            'features/b4m-pi.md',
            'deployment/ci-cd/github-actions.md',
          ],
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  plugins: [
    [
      '@docusaurus/plugin-client-redirects',
      {
        redirects: [
          { from: '/admin/subscribers', to: '/admin/waitlist' },
          { from: '/admin/llm-dashboard', to: '/admin/models' },
          { from: '/admin/feedbacks', to: '/admin/feedback' },
          { from: '/features/desktop-model-servers', to: '/desktop/model-servers' },
          { from: '/features/desktop-loops', to: '/desktop/loops' },
          { from: '/features/desktop-billing', to: '/desktop/billing' },
          { from: '/getting-started/development', to: '/developers/contributing/development' },
          { from: '/getting-started/fork-setup-guide', to: '/developers/contributing/fork-setup-guide' },
          { from: '/agents/architecture/chat-routing-and-react-mode', to: '/agents' },
          { from: '/agents/architecture/realtime-api-integration', to: '/agents' },
          { from: '/agents/architecture/voice-serverless-persistence', to: '/agents' },
          { from: '/agents/architecture/websocket-architecture-review', to: '/agents' },
          { from: '/agents/architecture/overview', to: '/agents' },
          { from: '/agents/development/realtime-quick-start', to: '/agents' },
          { from: '/agents/development/voice-agents-comprehensive', to: '/agents' },
          { from: '/agents/development/voice-implementation-guide', to: '/agents' },
          { from: '/agents/development/websocket-architecture-guide', to: '/agents' },
          { from: '/model-cards/fable-5-mythos-5', to: '/model-cards' },
          { from: '/agents/integration/api-reference', to: '/api/agents' },
          { from: '/agents/architecture', to: '/agents' },
          { from: '/agents/integration', to: '/agents' },
        ],
      },
    ],
  ],

  themes: [
    [
      '@easyops-cn/docusaurus-search-local',
      {
        hashed: true,
        language: ['en'],
        highlightSearchTermsOnTargetPage: true,
        explicitSearchResultPath: true,
      },
    ],
  ],

  themeConfig: {
    image: 'img/b4m-wordmark-light.png',
    navbar: {
      title: 'Bike4Mind Docs',
      logo: {
        alt: 'Bike4Mind Logo',
        src: 'img/b4m-logo.png',
      },
      items: [
        {
          type: 'docSidebar',
          sidebarId: 'tutorialSidebar',
          position: 'left',
          label: 'Documentation',
          to: '/',
        },
        {
          to: '/getting-started',
          label: 'Get started',
          position: 'left',
        },
        {
          to: '/tutorials',
          label: 'Tutorials',
          position: 'left',
        },
        {
          to: '/features/overview',
          label: 'Features',
          position: 'left',
        },
        {
          to: '/desktop',
          label: 'Desktop',
          position: 'left',
        },
        {
          to: '/cli',
          label: 'CLI',
          position: 'left',
        },
        {
          href: 'https://app.bike4mind.com/api/v1/docs',
          label: 'API reference',
          position: 'left',
        },
        {
          to: '/self-host',
          label: 'Self-Hosting',
          position: 'left',
        },
        {
          href: 'https://github.com/bike4mind/bike4mind',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      logo: {
        alt: 'Bike4Mind',
        src: 'img/b4m-wordmark-dark.png',
        href: 'https://bike4mind.com',
        width: 220,
      },
      links: [
        {
          title: 'Docs',
          items: [
            {
              label: 'Getting Started',
              to: '/getting-started',
            },
            {
              label: 'Tutorials',
              to: '/tutorials',
            },
            {
              label: "What's new",
              to: '/getting-started/whats-new',
            },
            {
              label: 'Features',
              to: '/features/overview',
            },
            {
              label: 'Desktop',
              to: '/desktop',
            },
            {
              label: 'Self-Hosting',
              to: '/self-host',
            },
          ],
        },
        {
          title: 'Community',
          items: [
            {
              label: 'GitHub Discussions',
              href: 'https://github.com/bike4mind/bike4mind/discussions',
            },
          ],
        },
        {
          title: 'More',
          items: [
            {
              label: 'App',
              href: 'https://app.bike4mind.com',
            },
            {
              label: 'GitHub',
              href: 'https://github.com/bike4mind/bike4mind',
            },
          ],
        },
      ],
      copyright: `Copyright \u00A9 ${new Date().getFullYear()} Bike4Mind, Inc. Built with Docusaurus.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
      additionalLanguages: ['bash', 'diff', 'json'],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
