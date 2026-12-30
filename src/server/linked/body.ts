import type { QualityTier } from '../../shared/types.js';
import { thinksNow } from './fit.js';
import { knownAi } from './known-ais.js';
import type { LinkedAi, Thinks } from './types.js';

export interface Picture {
  mimeType: string;
  base64: string;
}

export interface Question {
  systemPrompt: string;
  prompt: string;
  pictures: readonly Picture[];
}

/** How much of the usual form a server took. The adapter keeps it until the app starts again. */
export interface Form {
  /** Fields that not every server knows: how long to think, and to say what was used. */
  hasMore: boolean;
  limit: 'max_tokens' | 'max_completion_tokens' | null;
}
export const USUAL_FORM: Form = { hasMore: true, limit: 'max_tokens' };

/**
 * What to leave out after a server did not take the form of a question. Null: nothing is left that could be the reason.
 * What the server names goes first.
 */
export function plainerForm({ hasMore, limit }: Form, { speaks }: Pick<LinkedAi, 'speaks'>, words = ''): Form | null {
  // Ollama has to know how much room it has and that it must not cut, so only the thinking can go.
  if (speaks === 'ollama') return hasMore && /think/i.test(words) ? { hasMore: false, limit } : null;
  if (limit === 'max_tokens' && /max_completion_tokens/.test(words)) return { hasMore, limit: 'max_completion_tokens' };
  if (limit && /max_(?:completion_)?tokens/.test(words)) return { hasMore, limit: null };
  return hasMore ? { hasMore: false, limit } : null;
}

const THINKING: Record<Exclude<Thinks, 'no' | 'ollama'>, Record<QualityTier, Record<string, unknown>>> = {
  deepseek: {
    fast: { thinking: { type: 'disabled' } },
    deep: { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
  },
  qwen: {
    fast: { enable_thinking: false },
    deep: { enable_thinking: true, reasoning_effort: 'high' },
  },
  effort: {
    fast: { reasoning_effort: 'low' },
    deep: { reasoning_effort: 'high' },
  },
  nested: {
    fast: { reasoning: { effort: 'none' } },
    deep: { reasoning: { effort: 'high' } },
  },
};

type Asked = Pick<LinkedAi, 'speaks' | 'choice' | 'settings'>;

/** `:local` makes Ollama refuse what would leave that computer. */
const ollamaModel = (model: string): string => `${model}:local`;

/** The same in every question: with another size of the context Ollama would load the model again. */
const ollamaOptions = (ai: Asked, answer: number) => ({ num_ctx: ai.settings.context, num_predict: answer });

/** Ollama loads a model when it gets no message, and answers when that is done. */
export const loadingBody = (ai: Asked, model: string, answer: number): string =>
  JSON.stringify({ model: ollamaModel(model), stream: false, options: ollamaOptions(ai, answer), messages: [] });

export function ollamaBody(ai: Asked, quality: QualityTier, { systemPrompt, prompt, pictures }: Question, answer: number, form: Form): string {
  return JSON.stringify({
    model: ollamaModel(ai.settings.models[quality]),
    stream: true,
    truncate: false,
    shift: false,
    ...(ai.settings.thinks === 'ollama' && form.hasMore ? { think: thinksNow(ai, quality) } : {}),
    options: ollamaOptions(ai, answer),
    messages: [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      { role: 'user', content: prompt, ...(pictures.length > 0 ? { images: pictures.map(({ base64 }) => base64) } : {}) },
    ],
  });
}

export function chatBody(ai: Asked, quality: QualityTier, { systemPrompt, prompt, pictures }: Question, answer: number, form: Form): string {
  const { thinks, models } = ai.settings;
  const images = pictures.map(({ mimeType, base64 }) => ({ type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64}` } }));
  return JSON.stringify({
    model: models[quality],
    messages: [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      { role: 'user', content: images.length > 0 ? [...images, { type: 'text', text: prompt }] : prompt },
    ],
    stream: true,
    ...(form.limit ? { [form.limit]: answer } : {}),
    ...(form.hasMore
      ? { stream_options: { include_usage: true }, ...(thinks === 'no' || thinks === 'ollama' ? {} : THINKING[thinks][thinksNow(ai, quality) ? 'deep' : 'fast']) }
      : {}),
    // They say what the service may do with the question, so they are in every form of it.
    ...knownAi(ai.choice).extras,
  });
}
