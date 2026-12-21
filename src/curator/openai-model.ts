/**
 * Adaptador de OpenAI (Chat Completions con salida JSON) para el puerto `CuratorModel`. No guarda
 * nada y no recibe datos de Spotify: el guardián de `guardedModel` los filtra antes de llegar acá.
 */
import { ModelResponseError, type CuratorModel, type ModelCall, type ModelReply } from './model.ts';

/** Modelo económico por defecto; `openai/model` en Parameter Store lo reemplaza sin desplegar. */
export const DEFAULT_OPENAI_MODEL = 'gpt-5.4-mini';
const ENDPOINT = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MAX_OUTPUT = 6_000;

export interface OpenAiModelOptions {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface ChatResponse {
  model?: string;
  choices?: { message?: { content?: string | null; refusal?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function createOpenAiModel({
  apiKey,
  model = DEFAULT_OPENAI_MODEL,
  fetch: fetchImpl = fetch,
  timeoutMs = 45_000,
}: OpenAiModelOptions): CuratorModel {
  return {
    id: model,
    async complete(call: ModelCall): Promise<ModelReply> {
      const response = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: call.instructions },
            { role: 'user', content: JSON.stringify(call.input) },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: { name: `curator_${call.purpose}`, schema: call.schema, strict: false },
          },
          max_completion_tokens: call.maxOutputTokens ?? DEFAULT_MAX_OUTPUT,
        }),
      });
      // El cuerpo de un error puede repetir el pedido: solo viaja el estado HTTP.
      if (!response.ok) throw new ModelResponseError(`OpenAI respondió ${response.status}`);
      const body = (await response.json()) as ChatResponse;
      const content = body.choices?.[0]?.message?.content;
      if (!content) throw new ModelResponseError('respuesta vacía o rechazada');
      let output: unknown;
      try {
        output = JSON.parse(content);
      } catch {
        throw new ModelResponseError('la respuesta no es JSON');
      }
      return {
        output,
        model: body.model ?? model,
        usage: {
          inputTokens: body.usage?.prompt_tokens ?? 0,
          outputTokens: body.usage?.completion_tokens ?? 0,
        },
      };
    },
  };
}
