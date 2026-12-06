/**
 * Startup check for a local Ollama model: is the server running, is the model downloaded?
 * Also loads the model into memory so the first real question is not slowed by a cold load.
 * Returns a plain-language problem, or null when everything is ready.
 */
export async function prepareOllama(baseUrl: string, model: string, warm = true, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  const root = baseUrl.replace(/\/v1\/?$/, '');
  let tags: { models?: { name: string; model?: string }[] };
  try {
    const res = await fetchImpl(`${root}/api/tags`, { signal: AbortSignal.timeout(3000) });
    tags = (await res.json()) as typeof tags;
  } catch {
    return `Ollama is not running at ${root}. Install it from https://ollama.com/download, then run: ollama pull ${model}`;
  }
  const names = (tags.models ?? []).flatMap((m) => [m.name, m.model ?? '']);
  const want = model.includes(':') ? model : `${model}:latest`;
  if (!names.includes(want) && !names.includes(model)) {
    return `The model "${model}" is not downloaded yet. Run: ollama pull ${model}`;
  }
  if (!warm) return null;
  try {
    // An empty prompt just loads the model; keep it in memory for 30 minutes.
    await fetchImpl(`${root}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: '30m' }),
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    /* not fatal: the first question will load it instead */
  }
  return null;
}
