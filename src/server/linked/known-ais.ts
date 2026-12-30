import type { QualityTier } from '../../shared/types.js';
import type { LinkedAi, Price, Thinks } from './types.js';

/** Something that is linked with a few taps, because its address and its ways are known. */
export interface KnownAi {
  /** Kept in `linked_ais.choice`. */
  key: string;
  name: string;
  /** One sentence for the owner, where it is chosen. */
  about: string;
  /** Somebody linked it with this app and got an answer. */
  isTried?: true;
  /** On the owner's own computers. Otherwise a company, with a key. */
  isHome: boolean;
  speaks: LinkedAi['speaks'];
  /** What every path is put behind. Missing: the owner types it. */
  address?: string;
  /** How another address of the same company ends, for example that of a region. */
  otherEnding?: string;
  /** Where the owner gets a key, and what they have to know there. */
  keyAt?: { link: string; help: string };
  /** Where its server is looked for on this Mac, the usual port first. */
  ports?: readonly number[];
  /** The list of its models, below the address. */
  list: string;
  /** What a model can do, counted from the top of that server and not from the address. */
  facts?: string;
  /** Suggested only when the server lists them. */
  models?: Record<QualityTier, string>;
  context?: number;
  seesPictures?: Record<QualityTier, boolean>;
  thinks: Thinks;
  price?: Record<QualityTier, Price>;
  /** It sends questions on to other companies. */
  passesOn?: true;
  /** Fields that every question to it has. */
  extras?: Record<string, unknown>;
}

/** When a person last compared the table with the pages of the services. */
export const KNOWN_AIS_AT = Date.UTC(2026, 11, 30);
export const OTHER_ADDRESS = 'other';

/** Dollars per million tokens. Nobody asked these services with a real key yet. */
export const KNOWN_AIS: readonly KnownAi[] = [
  {
    key: 'ollama',
    name: 'Ollama',
    about: 'Free models on your own computer. The easiest way to begin.',
    isTried: true,
    isHome: true,
    speaks: 'ollama',
    address: 'http://127.0.0.1:11434',
    ports: [11434],
    list: '/api/tags',
    facts: '/api/show',
    thinks: 'ollama',
  },
  {
    key: 'lm-studio',
    name: 'LM Studio',
    about: 'Free models on your own computer, with a window for choosing them.',
    isHome: true,
    speaks: 'chat',
    address: 'http://127.0.0.1:1234/v1',
    ports: [1234],
    list: '/models',
    facts: '/api/v1/models',
    thinks: 'no',
  },
  {
    key: 'llama-cpp',
    name: 'llama.cpp',
    about: 'For those who start their models in the Terminal.',
    isTried: true,
    isHome: true,
    speaks: 'chat',
    address: 'http://127.0.0.1:9931/v1',
    // Older versions listen on the second one.
    ports: [9931, 8080],
    list: '/models',
    facts: '/props',
    thinks: 'no',
  },
  {
    key: 'deepseek',
    name: 'DeepSeek',
    about: 'Models of a company in China, at a low price.',
    isHome: false,
    speaks: 'chat',
    address: 'https://api.deepseek.com',
    keyAt: { link: 'https://platform.deepseek.com/api_keys', help: 'Sign in at DeepSeek, put some credit into your account, and create a key.' },
    list: '/models',
    models: { fast: 'deepseek-flash', deep: 'deepseek-v4-pro' },
    context: 1_000_000,
    seesPictures: { fast: true, deep: false },
    thinks: 'deepseek',
    price: { fast: { in: 0.3, out: 1.2 }, deep: { in: 1.32, out: 3.96 } },
  },
  {
    key: 'qwen',
    name: 'Qwen',
    about: 'Models of Alibaba.',
    isHome: false,
    speaks: 'chat',
    address: 'https://maas.qwencloudapi.com/compatible-mode/v1',
    otherEnding: '.maas.aliyuncs.com',
    keyAt: {
      link: 'https://qwencloud.com',
      help: 'Sign in at Qwen Cloud and create a key under API Keys. A key works only in its own region, and a key of a coding plan does not work here.',
    },
    list: '/models',
    models: { fast: 'qwen3.8-flash', deep: 'qwen4-max' },
    context: 1_000_000,
    seesPictures: { fast: true, deep: true },
    thinks: 'qwen',
    price: { fast: { in: 0.15, out: 0.47 }, deep: { in: 1.5, out: 4.5 } },
  },
  {
    key: 'hugging-face',
    name: 'Hugging Face',
    about: 'Many models, with one key. It passes your questions on to other companies.',
    isHome: false,
    speaks: 'chat',
    address: 'https://router.huggingface.co/v1',
    keyAt: {
      link: 'https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained',
      help: 'Hugging Face calls it an access token. It needs the permission “Make calls to Inference Providers”. A free account has to buy credit first.',
    },
    list: '/models',
    models: { fast: 'deepseek-ai/DeepSeek-V4.1-Flash', deep: 'zai-org/GLM-5.4' },
    thinks: 'effort',
    passesOn: true,
  },
  {
    key: 'openrouter',
    name: 'OpenRouter',
    about: 'Many models, with one key. It passes your questions on to other companies.',
    isHome: false,
    speaks: 'chat',
    address: 'https://openrouter.ai/api/v1',
    keyAt: { link: 'https://openrouter.ai/settings/keys', help: 'Sign in at OpenRouter, buy some credit, and create a key. You can give the key a limit of its own there.' },
    list: '/models',
    models: { fast: 'deepseek/deepseek-v4.1-flash', deep: 'qwen/qwen4-max' },
    thinks: 'nested',
    passesOn: true,
    extras: { provider: { data_collection: 'deny' } },
  },
  {
    key: OTHER_ADDRESS,
    name: 'Another address',
    about: 'A program of yours, or a company that is not in this list.',
    isHome: false,
    speaks: 'chat',
    list: '/models',
    thinks: 'no',
  },
];

/** Buttons under "Another address". They fill in a name and an address and know nothing else. Nobody tried them yet. */
export const ADDRESS_BUTTONS: ReadonlyArray<{ name: string; address: string }> = [
  { name: 'Mistral', address: 'https://api.mistral.ai/v1' },
  { name: 'Kimi', address: 'https://api.moonshot.ai/v1' },
  { name: 'Z.ai', address: 'https://api.z.ai/api/paas/v4' },
  { name: 'Groq', address: 'https://api.groq.com/openai/v1' },
  { name: 'OpenAI API', address: 'https://api.openai.com/v1' },
  { name: 'Google Gemini', address: 'https://generativelanguage.googleapis.com/v1beta/openai' },
];

export const knownAi = (key: string): KnownAi => KNOWN_AIS.find((one) => one.key === key) ?? KNOWN_AIS.at(-1)!;
