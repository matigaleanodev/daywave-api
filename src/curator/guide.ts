/**
 * Guía editorial versionada (identidad, reconocimiento, profundidad, voz, precedentes generales).
 * La fuente es un Markdown del workspace privado; publicarla es un acto de Mati y crea un ítem
 * inmutable `GUIDE` / `v<n>` más el puntero `GUIDE` / `active`. Ajustarla no requiere desplegar.
 */
import { createHash } from 'node:crypto';
import type { Actor } from '../editorial/types.ts';
import type { EditorialStore, Item } from '../editorial/store.ts';
import { assertSpotifyFree } from './spotify-guard.ts';

export const GUIDE_PARTITION = 'GUIDE';
export const ACTIVE_GUIDE_KEY = 'active';
/** La guía viaja entera en cada pedido de selección: se acota para que el contexto no crezca. */
export const MAX_GUIDE_BYTES = 24_000;

export interface GuideSnapshot {
  /** `v<n>` si está publicada; `draft-<hash>` si se ensaya desde un archivo sin publicar. */
  version: string;
  hash: string;
  markdown: string;
}

export interface PublishedGuide extends GuideSnapshot {
  number: number;
  publishedAt: string;
  actor: Actor;
  principal?: string;
  reason: string;
  /** Ruta del Markdown en el workspace, solo como referencia. */
  source?: string;
}

export class GuideError extends Error {
  readonly code: 'FORBIDDEN' | 'INVALID' | 'CONFLICT' | 'NOT_FOUND';

  constructor(code: GuideError['code'], message: string) {
    super(message);
    this.name = 'GuideError';
    this.code = code;
  }
}

interface ActivePointer {
  number: number;
  guideVersion: string;
  hash: string;
  activatedAt: string;
}

export type EditorialReader = Pick<EditorialStore, 'get' | 'list'>;

const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const sortKeyOf = (n: number) => `v${String(n).padStart(4, '0')}`;
const hashOf = (markdown: string) =>
  createHash('sha256').update(markdown).digest('hex').slice(0, 16);

/** Normaliza saltos de línea y espacios finales: la misma guía da siempre el mismo hash. */
export function normalizeGuide(markdown: string): string {
  return `${markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim()}\n`;
}

export function guideProblems(markdown: string): string[] {
  const problems: string[] = [];
  if (!markdown.trim()) problems.push('la guía está vacía');
  if (Buffer.byteLength(markdown) > MAX_GUIDE_BYTES) {
    problems.push(`la guía supera ${MAX_GUIDE_BYTES} bytes`);
  }
  if (!/^#\s+\S/m.test(markdown)) problems.push('la guía necesita un título Markdown');
  try {
    assertSpotifyFree(markdown);
  } catch {
    problems.push('la guía contiene referencias de Spotify');
  }
  return problems;
}

/** Guía sin publicar, para ensayar una corrida en sombra antes de publicarla. */
export function draftGuide(markdown: string): GuideSnapshot {
  const normalized = normalizeGuide(markdown);
  const problems = guideProblems(normalized);
  if (problems.length > 0) throw new GuideError('INVALID', problems.join('; '));
  const hash = hashOf(normalized);
  return { version: `draft-${hash.slice(0, 8)}`, hash, markdown: normalized };
}

const toPublished = (item: Item) => item.data as PublishedGuide;

export async function activeGuide(reader: EditorialReader): Promise<PublishedGuide | null> {
  const pointer = await reader.get(GUIDE_PARTITION, ACTIVE_GUIDE_KEY);
  const active = pointer?.data as ActivePointer | undefined;
  if (!active) return null;
  const item = await reader.get(GUIDE_PARTITION, sortKeyOf(active.number));
  if (!item) throw new GuideError('NOT_FOUND', `falta la guía ${active.guideVersion}`);
  return toPublished(item);
}

export async function listGuides(reader: EditorialReader): Promise<PublishedGuide[]> {
  const items = await reader.list(GUIDE_PARTITION, { from: 'v0000', to: 'v9999' });
  return items.map(toPublished);
}

export interface PublishResult {
  guide: PublishedGuide;
  /** Ya era la guía activa con el mismo contenido: no se escribió nada. */
  unchanged: boolean;
  dryRun: boolean;
}

/**
 * Publica una versión nueva y la activa en una sola transacción. Solo Mati. Las versiones son
 * inmutables: corregir una guía es publicar otra.
 */
export async function publishGuide(
  store: EditorialStore,
  input: {
    markdown: string;
    reason: string;
    actor: Actor;
    principal?: string;
    source?: string;
    dryRun?: boolean;
  },
  now: () => Date = () => new Date(),
): Promise<PublishResult> {
  if (input.actor !== 'mati') throw new GuideError('FORBIDDEN', 'solo Mati publica la guía');
  if (!input.reason.trim()) throw new GuideError('INVALID', 'publicar la guía necesita un motivo');
  const { markdown, hash } = draftGuide(input.markdown);
  const dryRun = input.dryRun ?? false;

  const pointer = await store.get(GUIDE_PARTITION, ACTIVE_GUIDE_KEY);
  const current = await activeGuide(store);
  if (current?.hash === hash) return { guide: current, unchanged: true, dryRun };

  const existing = await listGuides(store);
  const number = Math.max(0, ...existing.map((g) => g.number)) + 1;
  const guide: PublishedGuide = {
    version: `v${number}`,
    number,
    hash,
    markdown,
    publishedAt: now().toISOString(),
    actor: input.actor,
    ...(input.principal !== undefined && { principal: input.principal }),
    reason: input.reason.trim(),
    ...(input.source !== undefined && { source: input.source }),
  };
  if (dryRun) return { guide, unchanged: false, dryRun };

  const pointerVersion = typeof pointer?.version === 'number' ? pointer.version : undefined;
  await store.transact([
    {
      type: 'put',
      item: { pk: GUIDE_PARTITION, date: sortKeyOf(number), version: 1, data: plain(guide) },
      expect: 'absent',
    },
    {
      type: 'put',
      item: {
        pk: GUIDE_PARTITION,
        date: ACTIVE_GUIDE_KEY,
        version: (pointerVersion ?? 0) + 1,
        data: {
          number,
          guideVersion: guide.version,
          hash,
          activatedAt: guide.publishedAt,
        } satisfies ActivePointer,
      },
      expect: pointerVersion ?? 'absent',
    },
  ]);
  return { guide, unchanged: false, dryRun };
}
