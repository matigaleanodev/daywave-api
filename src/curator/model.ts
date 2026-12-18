/**
 * Puerto del modelo de IA del curador. Selección, redacción y verificación son llamadas
 * distintas con plantillas propias (`promptVersion`). El adaptador real no forma parte de esta
 * etapa: las pruebas y los ensayos usan `ScriptedCuratorModel`.
 */
import { assertSpotifyFree } from './spotify-guard.ts';

export type ModelPurpose = 'select' | 'draft' | 'verify';

export interface ModelCall {
  purpose: ModelPurpose;
  promptVersion: string;
  /** Instrucciones fijas de la plantilla. */
  instructions: string;
  /** Datos ya filtrados por la lista de campos permitidos. */
  input: unknown;
  /** Esquema JSON estricto de la respuesta. */
  schema: Record<string, unknown>;
  maxOutputTokens?: number;
}

export interface ModelReply {
  /** JSON ya parseado; cada etapa lo valida contra su esquema antes de usarlo. */
  output: unknown;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
}

export interface CuratorModel {
  /** Identificador del modelo, para `versions.model`. */
  readonly id: string;
  complete(call: ModelCall): Promise<ModelReply>;
}

/** El modelo no respondió algo utilizable (no es un fallo de reglas). */
export class ModelResponseError extends Error {
  constructor(reason: string) {
    super(`Curator model response is not usable: ${reason}`);
    this.name = 'ModelResponseError';
  }
}

/**
 * Envuelve cualquier adaptador: comprueba que nada de Spotify viaje al modelo y acumula el uso.
 * Toda llamada del curador pasa por aquí.
 */
export function guardedModel(model: CuratorModel) {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  return {
    id: model.id,
    usage: () => ({ ...usage }),
    async complete(call: ModelCall): Promise<ModelReply> {
      assertSpotifyFree(call.input, `$${call.purpose}`);
      assertSpotifyFree(call.instructions, `$${call.purpose}.instructions`);
      const reply = await model.complete(call);
      usage.calls += 1;
      usage.inputTokens += reply.usage.inputTokens;
      usage.outputTokens += reply.usage.outputTokens;
      return reply;
    },
  };
}

export type GuardedModel = ReturnType<typeof guardedModel>;

export type ScriptedAnswer =
  unknown | ((call: ModelCall) => unknown | Promise<unknown>) | { error: Error };

/**
 * Modelo simulado: responde por propósito, en orden, con respuestas guionadas. Registra cada
 * llamada para que las pruebas inspeccionen lo que se envió. Sin red.
 */
export class ScriptedCuratorModel implements CuratorModel {
  readonly id: string;
  readonly calls: ModelCall[] = [];
  readonly #script: Map<ModelPurpose, ScriptedAnswer[]>;

  constructor(script: Partial<Record<ModelPurpose, ScriptedAnswer[]>>, id = 'scripted-model') {
    this.id = id;
    this.#script = new Map(
      Object.entries(script).map(([purpose, answers]) => [purpose as ModelPurpose, [...answers]]),
    );
  }

  async complete(call: ModelCall): Promise<ModelReply> {
    this.calls.push(structuredClone(call));
    const answers = this.#script.get(call.purpose) ?? [];
    if (answers.length === 0) {
      throw new ModelResponseError(`no scripted answer left for ${call.purpose}`);
    }
    // La última respuesta se reutiliza si se agotan las demás.
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next && typeof next === 'object' && 'error' in next && next.error instanceof Error) {
      throw next.error;
    }
    const output =
      typeof next === 'function' ? await (next as (c: ModelCall) => unknown)(call) : next;
    const size = (value: unknown) => Math.ceil(JSON.stringify(value ?? null).length / 4);
    return {
      output: structuredClone(output),
      model: this.id,
      usage: {
        inputTokens: size(call.input) + size(call.instructions),
        outputTokens: size(output),
      },
    };
  }
}
