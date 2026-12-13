import type { SourceResult } from '../../catalog/sources/http.ts';
import type { MusicBrainz } from '../../catalog/sources/musicbrainz.ts';
import type {
  DateProperty,
  MbEntityKind,
  Wikidata,
  WikidataDatedEntity,
} from '../../catalog/sources/wikidata.ts';
import { WIKIDATA_BATCH } from '../../catalog/sources/wikidata.ts';
import { MAX_LABEL_LENGTH } from '../model.ts';
import type { Observation } from './contract.ts';
import { contrastSources, type AutomaticKind, type ContrastInput } from './contrast.ts';
import type { Target } from './targets.ts';

export interface CollectorSources {
  musicbrainz: Pick<MusicBrainz, 'artistLifeSpan' | 'releaseGroupDate' | 'recordingFirstRelease'>;
  wikidata: Pick<Wikidata, 'datedStatements'>;
  /**
   * Si el plazo de estas fuentes ya no admite un pedido útil: un error en ese estado es falta de
   * tiempo, no una caída del proveedor.
   */
  exhausted?(): boolean;
}

/** `unavailable`: un proveedor falló; el objetivo se vuelve a consultar, nada se invalida. */
export type ProbeOutcome =
  { status: 'ok'; observations: Observation[] } | { status: 'unavailable'; detail: string };

type WikidataLookup = {
  error?: string;
  retrievedAt: string;
  entities: Record<string, WikidataDatedEntity>;
};

const PROPERTIES: Record<Target['type'], DateProperty[]> = {
  artist: ['P569', 'P570'],
  work: ['P577'],
  album: ['P577'],
};

/** Peor caso de pedidos de un lote: Wikidata (dos para obras) más uno por objetivo. */
export const requestsFor = (targets: readonly Target[]) =>
  targets.length + (targets[0]?.type === 'work' ? 2 : 1);

async function lookup(
  wikidata: CollectorSources['wikidata'],
  kind: MbEntityKind,
  mbids: string[],
  properties: DateProperty[],
): Promise<WikidataLookup> {
  if (mbids.length === 0) return { retrievedAt: '', entities: {} };
  const result = await wikidata.datedStatements(kind, mbids, properties);
  if (result.status === 'error') return { error: result.error, retrievedAt: '', entities: {} };
  return {
    retrievedAt: result.retrievedAt,
    entities: result.status === 'ok' ? result.data : {},
  };
}

const label = (text: string) =>
  text.length <= MAX_LABEL_LENGTH ? text : `${text.slice(0, MAX_LABEL_LENGTH - 1)}…`;

function observe(
  kind: AutomaticKind,
  input: Omit<ContrastInput, 'kind'>,
  rest: Pick<Observation, 'subject' | 'label'> & {
    entities: Omit<Observation['entities'], 'wikidata'>;
  },
): Observation[] {
  const { value, sources, assessment } = contrastSources({ kind, ...input });
  if (!value) return [];
  return [
    {
      kind,
      subject: rest.subject,
      label: label(rest.label),
      value: {
        year: value.year,
        ...(value.month !== undefined && { month: value.month }),
        ...(value.day !== undefined && { day: value.day }),
        precision: value.precision,
      },
      recurrence: 'annual',
      entities: { ...rest.entities, wikidata: input.wikidata?.items ?? [] },
      sources,
      assessment,
    },
  ];
}

const wikidataOf = (found: WikidataLookup, mbid: string | undefined) => {
  const entity = mbid ? found.entities[mbid] : undefined;
  return entity && { ...entity, retrievedAt: found.retrievedAt };
};

const mbDate = <T>(result: SourceResult<T>, pick: (data: T) => string | undefined) =>
  result.status === 'ok' ? pick(result.data) : undefined;

/**
 * Consulta un lote de objetivos del mismo tipo: una consulta a Wikidata para todo el lote y una a
 * MusicBrainz por objetivo, siempre por identificador. Cada objetivo vuelve con sus observaciones
 * contrastadas o como no disponible si algún proveedor falló.
 */
export async function probeTargets(
  targets: readonly Target[],
  { musicbrainz, wikidata }: CollectorSources,
): Promise<Map<string, ProbeOutcome>> {
  const type = targets[0]?.type;
  if (targets.some((t) => t.type !== type)) throw new Error('Un lote solo admite un tipo');
  if (targets.length > WIKIDATA_BATCH) throw new Error(`Un lote admite ${WIKIDATA_BATCH}`);
  const outcomes = new Map<string, ProbeOutcome>();
  if (!type) return outcomes;

  const byWork =
    type === 'work'
      ? targets.flatMap((t) => (t.type === 'work' && t.workMbid ? [t.workMbid] : []))
      : [];
  const byRecording =
    type === 'work'
      ? targets.flatMap((t) =>
          t.type === 'work' && !t.workMbid && t.recordingMbid ? [t.recordingMbid] : [],
        )
      : [];
  const primary = targets.flatMap((t) =>
    t.type === 'artist' ? [t.mbid] : t.type === 'album' ? [t.releaseGroupMbid] : [],
  );
  const [main, recordings] = await Promise.all([
    type === 'work'
      ? lookup(wikidata, 'work', byWork, PROPERTIES.work)
      : lookup(wikidata, type === 'artist' ? 'artist' : 'release-group', primary, PROPERTIES[type]),
    lookup(wikidata, 'recording', byRecording, PROPERTIES.work),
  ]);

  // Sin la consulta de Wikidata del objetivo, o con MusicBrainz ya fallando en este lote, el
  // objetivo queda no disponible sin pedir más: un proveedor caído no consume el plazo del resto.
  let musicbrainzDown = false;
  const unavailable = (target: Target) =>
    outcomes.set(target.key, { status: 'unavailable', detail: 'source-error' });
  for (const target of targets) {
    if (musicbrainzDown) {
      unavailable(target);
      continue;
    }
    if (target.type === 'artist') {
      if (main.error) {
        unavailable(target);
        continue;
      }
      const result = await musicbrainz.artistLifeSpan(target.mbid);
      if (result.status === 'error') {
        musicbrainzDown = true;
        unavailable(target);
        continue;
      }
      const span = result.status === 'ok' ? result.data : undefined;
      if (span?.type !== undefined && span.type !== 'Person') {
        // Un grupo u otra entidad: su comienzo no es un nacimiento.
        outcomes.set(target.key, { status: 'ok', observations: [] });
        continue;
      }
      const wd = wikidataOf(main, target.mbid);
      const entities = {
        artistIds: [target.artistId],
        workIds: [...target.workIds],
        musicbrainz: [target.mbid],
      };
      const mb = (date: string | undefined) => ({
        kind: 'artist' as const,
        mbid: target.mbid,
        date,
        retrievedAt: result.status === 'ok' ? result.retrievedAt : '',
      });
      const subject = { artistId: target.artistId };
      outcomes.set(target.key, {
        status: 'ok',
        observations: [
          ...observe(
            'birth',
            { musicbrainz: mb(span?.begin), ...(wd && { wikidata: wd }) },
            { subject, label: `Nacimiento de ${target.name}`, entities },
          ),
          ...observe(
            'death',
            { musicbrainz: mb(span?.end), ...(wd && { wikidata: wd }) },
            { subject, label: `Fallecimiento de ${target.name}`, entities },
          ),
        ],
      });
    } else if (target.type === 'work') {
      const found = target.workMbid ? main : recordings;
      if (found.error) {
        unavailable(target);
        continue;
      }
      const result = target.recordingMbid
        ? await musicbrainz.recordingFirstRelease(target.recordingMbid)
        : undefined;
      if (result?.status === 'error') {
        musicbrainzDown = true;
        unavailable(target);
        continue;
      }
      const wd = wikidataOf(found, target.workMbid ?? target.recordingMbid);
      outcomes.set(target.key, {
        status: 'ok',
        observations: observe(
          'work-anniversary',
          {
            ...(result &&
              target.recordingMbid && {
                musicbrainz: {
                  kind: 'recording' as const,
                  mbid: target.recordingMbid,
                  date: mbDate(result, (d) => d.firstReleaseDate),
                  retrievedAt: result.status === 'ok' ? result.retrievedAt : '',
                },
              }),
            ...(wd && { wikidata: wd }),
          },
          {
            subject: { workId: target.workId },
            label: `Publicación de «${target.title}»`,
            entities: {
              artistIds: [...target.artistIds],
              workIds: [target.workId],
              musicbrainz: [target.recordingMbid, target.workMbid].filter((m) => m !== undefined),
            },
          },
        ),
      });
    } else {
      if (main.error) {
        unavailable(target);
        continue;
      }
      const result = await musicbrainz.releaseGroupDate(target.releaseGroupMbid);
      if (result.status === 'error') {
        musicbrainzDown = true;
        unavailable(target);
        continue;
      }
      const wd = wikidataOf(main, target.releaseGroupMbid);
      const title = target.album ?? (result.status === 'ok' ? result.data.title : undefined);
      outcomes.set(target.key, {
        status: 'ok',
        observations: observe(
          'album-anniversary',
          {
            musicbrainz: {
              kind: 'release-group',
              mbid: target.releaseGroupMbid,
              date: mbDate(result, (d) => d.firstReleaseDate),
              retrievedAt: result.status === 'ok' ? result.retrievedAt : '',
            },
            ...(wd && { wikidata: wd }),
          },
          {
            subject: { releaseGroupMbid: target.releaseGroupMbid },
            label: title ? `Publicación del álbum «${title}»` : 'Publicación de un álbum',
            entities: {
              artistIds: [...target.artistIds],
              workIds: [...target.workIds],
              musicbrainz: [target.releaseGroupMbid],
              releaseGroupMbid: target.releaseGroupMbid,
            },
          },
        ),
      });
    }
  }
  return outcomes;
}
