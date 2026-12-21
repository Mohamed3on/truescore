import { createAnthropic, type AnthropicProviderSettings } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { wrapLanguageModel, type LanguageModel } from 'ai';
import { deepseekModel } from './deepseek';
import { MODELS, type Provider, type ReasoningEffort } from './wire';
import type { ProviderOptions } from './write';

// Each Provider's settings, written once for the server and the extension:
// a key in, the configured model call out. DEFAULT_PROVIDER and MODELS
// (wire.ts) pick the active one and each one's model.
export type ModelCall = { model: LanguageModel; providerOptions: ProviderOptions; maxOutputTokens: number };

export type ModelSetup = {
  apiKey: string | undefined;
  // gpt-6-luna's only; the other providers' thinking is fixed below.
  reasoningEffort?: ReasoningEffort;
  // For a call that needs no reasoning (web/llm.ts aliasesFor): each provider's
  // lowest setting. Claude, Gemini and DeepSeek already run at theirs.
  noReasoning?: boolean;
  // The server's: OpenAI then writes a prompt cache only at a breakpoint a call
  // places. Its default (implicit) mode bills a cache write at 1.25x input on
  // every request, at the end of the prompt, which a call with a different
  // ending never reads — so summaries and varied questions paid 25% more for
  // nothing.
  explicitCaching?: boolean;
  // The extension's: Anthropic only answers a browser's cross-origin call with
  // its direct-browser-access header.
  browser?: boolean;
};

// Sonnet 5.6 can't turn thinking off, and at low effort it still thought ~1,300
// tokens before a summary where 5.5 thought none, doubling the wait (17s vs 7.5s,
// 2026-12-21). Anthropic's own line for such a route brings it back to ~8s, with
// summaries on a par with 5.5's. Only for a call without instructions: an Ask,
// which has its own, may think.
const ZERO_THINKING = "Use zero thinking. Go on instinct and reply immediately. Even one line of thinking is too slow. The one exception is arithmetic that takes several steps: always work that out in your thinking, using only numbers. Your reply should still be complete. If you're missing information, look it up before you reply.";

export const modelCall = (provider: Provider, { apiKey, reasoningEffort = 'low', noReasoning, explicitCaching, browser }: ModelSetup): ModelCall => {
  switch (provider) {
    case 'gemini':
      return { model: createGoogleGenerativeAI({ apiKey })(MODELS.gemini), providerOptions: { google: { thinkingConfig: { thinkingLevel: 'minimal' } } }, maxOutputTokens: 32768 };
    // V4.1 Flash, non-thinking. V4 Flash tied nano/flash on latency+quality at a
    // fraction of the cost (web evals/latency.ts) and its thinking ladder ran
    // 2.5-7x slower for no quality gain, so it stays disabled. Structured output
    // goes through a strict tool call (deepseek.ts).
    case 'deepseek':
      return { model: deepseekModel(apiKey, MODELS.deepseek), providerOptions: { deepseek: { thinking: { type: 'disabled' } } }, maxOutputTokens: 8192 };
    // Claude Sonnet 5.6 at low effort (5.5 until 2026-12-21), the default since
    // 2026-10-20 (Ask, summaries and the Tally; web evals/candidates.ts has
    // 5.5's results, where medium scored no better). It always thinks, so low
    // is its lowest setting, noReasoning or not.
    case 'anthropic': {
      const settings: AnthropicProviderSettings = { apiKey };

      if (browser) settings.headers = { 'anthropic-dangerous-direct-browser-access': 'true' };

      const model = wrapLanguageModel({
        model: createAnthropic(settings)(MODELS.anthropic),
        middleware: {
          transformParams: async ({ params }) => (params.prompt.some((m) => m.role === 'system') ? params : { ...params, prompt: [{ role: 'system', content: ZERO_THINKING }, ...params.prompt] }),
        },
      });

      return { model, providerOptions: { anthropic: { effort: 'low' } }, maxOutputTokens: 32768 };
    }

    // GPT-6 Luna (the fast/cheap GPT-6 tier), low reasoning effort unless the
    // popup picks another. 2026-09-22 evals against GPT-5.6 Luna at low
    // (gpt-6-sol judge): its summaries are terser but beat 5.6's 26-6 once
    // grounding counts the weight of evidence (5.6's extra detail overstated
    // consensus), 1.5-3x faster at about half the cost; Ask quality matches.
    // Medium effort brought back 5.6's latency for no gain, and 5.6's ladder
    // showed high/xhigh burning 20-60x the reasoning tokens for no quality
    // gain — so keep the cheapest level.
    case 'openai': {
      const model = createOpenAI({ apiKey })(MODELS.openai);
      const openai: ProviderOptions[string] = { reasoningEffort: noReasoning ? 'none' : reasoningEffort };

      if (explicitCaching) openai.promptCacheOptions = { mode: 'explicit' };

      return { model, providerOptions: { openai }, maxOutputTokens: 32768 };
    }
  }
};
