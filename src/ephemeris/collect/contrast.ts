import type { MbEntityKind, WikidataDatedStatement } from '../../catalog/sources/wikidata.ts';
import type { EphemerisKind, EphemerisSource } from '../model.ts';
import { fromWikidataTime, parsePartialDate, type PartialDate } from './partial-date.ts';

/** Ítem de Wikidata de MusicBrainz: una cita a él no es una fuente independiente. */
const MUSICBRAINZ_ITEM = 'Q14005';

export type AutomaticKind = Extract<
  EphemerisKind,
  'birth' | 'death' | 'work-anniversary' | 'album-anniversary'
>;

export type ReviewReason =
  | 'sources-disagree'
  | 'missing-source'
  | 'incomplete-date'
  | 'independence-unknown'
  | 'not-independent'
  | 'ambiguous-entity'
  | 'mourning';

export interface Assessment {
  /** `agree`: las dos fuentes coinciden al día con una referencia independiente. */
  outcome: 'agree' | 'disagree' | 'insufficient';
  reasons: ReviewReason[];
}

export interface ContrastInput {
  kind: AutomaticKind;
  musicbrainz?: {
    kind: MbEntityKind;
    mbid: string;
    /** Fecha tal como la da MusicBrainz; ausente = sin dato. */
    date?: string | undefined;
    retrievedAt: string;
  };
  wikidata?: { items: string[]; statements: WikidataDatedStatement[]; retrievedAt: string };
}

export interface ContrastResult {
  /** El dato más preciso que sostiene alguna fuente; nunca se completa. Precedencia: MusicBrainz. */
  value?: PartialDate;
  sources: EphemerisSource[];
  assessment: Assessment;
}

const PROPERTY: Record<AutomaticKind, WikidataDatedStatement['property']> = {
  birth: 'P569',
  death: 'P570',
  'work-anniversary': 'P577',
  'album-anniversary': 'P577',
};

const order = (date: PartialDate) => date.year * 10_000 + (date.month ?? 0) * 100 + (date.day ?? 0);

/** Coinciden en todo lo que ambas precisan. */
const compatible = (a: PartialDate, b: PartialDate) =>
  a.year === b.year &&
  (a.month === undefined || b.month === undefined || a.month === b.month) &&
  (a.day === undefined || b.day === undefined || a.day === b.day);

const RANK: Record<PartialDate['precision'], number> = { year: 0, month: 1, day: 2 };

const precise = (a: PartialDate, b: PartialDate) => (order(a) >= order(b) ? a : b);

const plain = ({ year, month, day, precision }: PartialDate): EphemerisSource['value'] => ({
  year,
  ...(month !== undefined && { month }),
  ...(day !== undefined && { day }),
  precision,
});

const independent = (statement: WikidataDatedStatement) =>
  statement.references.some(
    (ref) =>
      (ref.statedIn !== undefined && ref.statedIn !== MUSICBRAINZ_ITEM) ||
      (ref.url !== undefined &&
        !/^https?:\/\/([a-z0-9-]+\.)*musicbrainz\.org(\/|$)/i.test(ref.url)),
  );

/**
 * Contrasta la fecha de un nacimiento, muerte o lanzamiento entre MusicBrainz y Wikidata. Solo
 * describe la evidencia: el estado del registro lo decide el dominio con este resultado. Nunca
 * completa una fecha, nunca elige entre valores distintos y nunca cruza entidades por nombre.
 */
export function contrastSources(input: ContrastInput): ContrastResult {
  const reasons = new Set<ReviewReason>();
  const sources: EphemerisSource[] = [];
  const release = input.kind === 'work-anniversary' || input.kind === 'album-anniversary';

  const mb = input.musicbrainz;
  const mbDate = mb?.date === undefined ? undefined : parsePartialDate(mb.date);
  if (mb && mbDate) {
    sources.push({
      provider: 'musicbrainz',
      reference: `https://musicbrainz.org/${mb.kind}/${mb.mbid}`,
      publisher: 'musicbrainz.org',
      value: plain(mbDate),
      aspect: release ? 'original-release' : 'event',
      retrievedAt: mb.retrievedAt,
    });
  } else if (mb?.date !== undefined) {
    reasons.add('incomplete-date');
  }

  const wd = input.wikidata;
  if (wd && wd.items.length > 1) reasons.add('ambiguous-entity');
  const relevant = (wd?.statements ?? []).filter((s) => s.property === PROPERTY[input.kind]);
  const ranked = relevant.some((s) => s.rank === 'preferred')
    ? relevant.filter((s) => s.rank === 'preferred')
    : relevant;
  const usable = ranked.flatMap((statement) => {
    const date =
      statement.time === undefined || statement.precision === undefined
        ? undefined
        : fromWikidataTime(statement.time, statement.precision, statement.calendar);
    if (!date) reasons.add('incomplete-date');
    return date ? [{ statement, date }] : [];
  });
  usable.sort((a, b) => order(a.date) - order(b.date));
  // Una publicación puede tener varias fechas (países, ediciones): cuenta la más antigua. Un
  // nacimiento o una muerte con dos valores distintos es una discrepancia de la propia fuente.
  // Entre las compatibles con la más antigua manda la más precisa: un año redundante (que ordena
  // primero porque le faltan mes y día) no tapa la declaración que da el día.
  const compared = usable
    .filter(({ date }) => compatible(date, usable[0]!.date))
    .reduce<(typeof usable)[number] | undefined>(
      (best, entry) =>
        !best || RANK[entry.date.precision] > RANK[best.date.precision] ? entry : best,
      undefined,
    );
  if (!release && usable.some(({ date }) => compared && !compatible(date, compared.date))) {
    reasons.add('sources-disagree');
  }
  for (const { statement, date } of usable) {
    // La más antigua es la publicación original aunque tenga país; las demás no verifican.
    const aspect: EphemerisSource['aspect'] | undefined = !release
      ? 'event'
      : statement === compared?.statement
        ? 'original-release'
        : statement.place
          ? 'country-release'
          : undefined;
    sources.push({
      provider: 'wikidata',
      reference: `https://www.wikidata.org/wiki/${statement.item}#${statement.property}`,
      publisher: 'wikidata.org',
      value: plain(date),
      ...(aspect && { aspect }),
      referenced: statement.references.length > 0,
      retrievedAt: wd!.retrievedAt,
    });
  }

  let value: PartialDate | undefined = mbDate ?? compared?.date;
  if (!mbDate || !compared) {
    reasons.add('missing-source');
  } else if (!compatible(mbDate, compared.date)) {
    reasons.add('sources-disagree');
  } else {
    value = precise(mbDate, compared.date);
    if (mbDate.precision !== 'day' || compared.date.precision !== 'day')
      reasons.add('incomplete-date');
    if (compared.statement.references.length === 0) reasons.add('independence-unknown');
    else if (!independent(compared.statement)) reasons.add('not-independent');
  }

  const blocking = [...reasons];
  const outcome: Assessment['outcome'] = reasons.has('sources-disagree')
    ? 'disagree'
    : blocking.length > 0
      ? 'insufficient'
      : 'agree';
  if (input.kind === 'death') reasons.add('mourning');
  return {
    ...(value && { value }),
    sources,
    assessment: { outcome, reasons: [...reasons] },
  };
}
