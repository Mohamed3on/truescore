// The shipped models against newer ones on the price-performance frontier
// (2026-09). Each is registered as an extra PROVIDERS entry under its label, so
// summarize() and ask() resolve it like a provider name and token usage is
// reported per contestant.
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { PROVIDERS, type Provider } from '../llm';

export const registerCandidates = () => {
  const google = createGoogleGenerativeAI({ apiKey: process.env.GEMINI_API_KEY });

  const candidates = {
    'luna:low': PROVIDERS.openai,
    'flash-3:min': PROVIDERS.gemini,
    'flash-lite-3.5:min': { model: google('gemini-3.5-flash-lite'), providerOptions: PROVIDERS.gemini.providerOptions },
    // 3.8 has no minimal thinking level; low is its floor.
    'flash-3.8:low': { model: google('gemini-3.8-flash'), providerOptions: { google: { thinkingConfig: { thinkingLevel: 'low' as const } } } },
    'deepseek-flash:off': PROVIDERS.deepseek,
    // 2026-10-20, Sonnet 5.5 vs luna:low: the verdict depends on the judge: gpt-6-sol
    // picked luna in all 8 summary pairs, blind Claude judges picked Sonnet in
    // all 8. Both agree Sonnet covers more and luna is better grounded. In Ask
    // Sonnet took SEARCH_NOTE's "just answer" exit (45% recall); without it,
    // 62% recall and 13.71/15 vs luna's 13.00. Medium effort changed nothing,
    // so only low stays.
    'sonnet-5.6:low': PROVIDERS.anthropic,
  };

  Object.assign(PROVIDERS, candidates);
  // --only=a,b keeps just those labels.
  const only = process.argv.find((a) => a.startsWith('--only='))?.slice('--only='.length).split(',');

  // SAFETY: the Object.assign above made every label a PROVIDERS key, which is
  // all summarize() and ask() need of a Provider.
  return Object.keys(candidates).filter((label) => !only || only.includes(label)).map((label) => ({ label, provider: label as Provider }));
};
