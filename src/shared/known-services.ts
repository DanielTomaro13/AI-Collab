export interface KnownService {
  key: string;
  name: string;
  slug: string;
  url: string;
  /** Names that also belong to this service, with everything below them. */
  hosts: string[];
  about: string;
  how: 'sign_in' | 'none' | 'key';
  /** Where the owner gets the key. It is sent as `<header>: <prefix><key>`. */
  keyHelp?: { link: string; steps: string[]; header: string; prefix?: string };
  /** How far we have seen it work: up to its login page, with an answer to a question, or not at all. */
  seen: 'login_page' | 'answers' | 'no';
  /** Who signs people in for it. Without this it has to be one of the service's own hosts. */
  issuer?: string;
  /** Hosts beside the issuer's that are part of the same sign-in. */
  alsoSignsInAt?: string[];
}

/** Addresses and steps are from the help pages of the services themselves, read in December 2026. */
export const KNOWN_SERVICES: KnownService[] = [
  {
    key: 'notion',
    name: 'Notion',
    slug: 'notion',
    url: 'https://mcp.notion.com/mcp',
    hosts: ['notion.com', 'notion.so', 'notion.site'],
    about: 'Find, read and write pages in your Notion.',
    how: 'sign_in',
    seen: 'login_page',
  },
  {
    key: 'linear',
    name: 'Linear',
    slug: 'linear',
    url: 'https://mcp.linear.app/mcp',
    hosts: ['linear.app'],
    about: 'Find, create and change issues and projects in Linear.',
    how: 'sign_in',
    seen: 'login_page',
  },
  {
    key: 'sentry',
    name: 'Sentry',
    slug: 'sentry',
    url: 'https://mcp.sentry.dev/mcp',
    hosts: ['sentry.io'],
    about: 'Look into the errors that Sentry collected from your apps.',
    how: 'sign_in',
    seen: 'login_page',
  },
  {
    key: 'airtable',
    name: 'Airtable',
    slug: 'airtable',
    url: 'https://mcp.airtable.com/mcp',
    hosts: ['airtable.com'],
    about: 'Read and change the tables in your Airtable.',
    how: 'sign_in',
    seen: 'login_page',
  },
  {
    key: 'huggingface',
    name: 'Hugging Face',
    slug: 'huggingface',
    url: 'https://huggingface.co/mcp',
    hosts: ['huggingface.co'],
    about: 'Search models, data and papers on Hugging Face.',
    how: 'sign_in',
    seen: 'login_page',
  },
  {
    key: 'deepwiki',
    name: 'DeepWiki',
    slug: 'deepwiki',
    url: 'https://mcp.deepwiki.com/mcp',
    hosts: ['deepwiki.com'],
    about: 'Ask how a public project on GitHub works.',
    how: 'none',
    seen: 'answers',
  },
  {
    key: 'context7',
    name: 'Context7',
    slug: 'context7',
    url: 'https://mcp.context7.com/mcp',
    hosts: ['context7.com'],
    about: 'Current handbooks of the libraries your code uses.',
    how: 'none',
    seen: 'answers',
  },
  {
    key: 'github',
    name: 'GitHub',
    slug: 'github',
    url: 'https://api.githubcopilot.com/mcp/',
    hosts: ['github.com', 'githubcopilot.com'],
    about: 'Issues, pull requests and code of your projects on GitHub.',
    how: 'key',
    keyHelp: {
      link: 'https://github.com/settings/personal-access-tokens/new',
      steps: [
        'Sign in to GitHub. The page "New fine-grained personal access token" opens.',
        'Give it a name and choose when it runs out.',
        'Under "Repository access", choose only the projects you want to use here.',
        'Under "Permissions", choose what may be done there: "Read-only" is enough for looking things up.',
        'Press "Generate token", copy the key and paste it here.',
      ],
      header: 'Authorization',
      prefix: 'Bearer ',
    },
    seen: 'no',
  },
  {
    key: 'zapier',
    name: 'Zapier',
    slug: 'zapier',
    url: 'https://mcp.zapier.com/api/v1/connect',
    hosts: ['zapier.com'],
    about: 'Use the actions of other apps that you chose in Zapier.',
    how: 'key',
    keyHelp: {
      link: 'https://mcp.zapier.com',
      steps: [
        'Sign in to Zapier and press "+ Add MCP Server".',
        'Under "Choose your AI agent", press "See all" and choose "Other".',
        'Add the actions you want to use here.',
        'Open "Connect", press "Generate token", copy the key and paste it here. Zapier shows it only once.',
      ],
      header: 'Authorization',
      prefix: 'Bearer ',
    },
    seen: 'no',
  },
  {
    key: 'todoist',
    name: 'Todoist',
    slug: 'todoist',
    url: 'https://ai.todoist.net/mcp',
    hosts: ['todoist.com', 'todoist.net'],
    about: 'Read, add and finish tasks in your Todoist.',
    how: 'sign_in',
    seen: 'no',
  },
  {
    key: 'atlassian',
    name: 'Atlassian',
    slug: 'atlassian',
    url: 'https://mcp.atlassian.com/v2/mcp',
    hosts: ['atlassian.com', 'atlassian.net'],
    about: 'Work with Jira and Confluence.',
    how: 'sign_in',
    seen: 'no',
  },
  {
    key: 'stripe',
    name: 'Stripe',
    slug: 'stripe',
    url: 'https://mcp.stripe.com',
    hosts: ['stripe.com'],
    about: 'Look up customers and payments in your Stripe account.',
    how: 'sign_in',
    seen: 'no',
  },
  {
    key: 'cloudflare',
    name: 'Cloudflare',
    slug: 'cloudflare',
    url: 'https://mcp.cloudflare.com/mcp',
    hosts: ['cloudflare.com'],
    about: 'Look after the sites and settings in your Cloudflare account.',
    how: 'sign_in',
    seen: 'no',
  },
];

export const NOT_POSSIBLE: { name: string; why: string }[] = [
  { name: 'Figma, Vercel and Canva', why: 'They let in only apps they know.' },
  { name: 'Google and Slack', why: 'They want you to have a developer account of your own.' },
];
