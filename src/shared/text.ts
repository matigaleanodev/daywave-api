/** Normalización de texto para comparar títulos y artistas, común al catálogo y a los enlaces. */
export function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Compara nombres de artista sin artículo inicial ("The Beatles" = "Beatles"). */
export function normalizeArtist(value: string): string {
  return normalizeText(value).replace(/^the /, '');
}

/** Sufijos que no cambian la grabación: remasters, mono/stereo, versión de álbum o single. */
const NEUTRAL_SEGMENT =
  /^(?:\d{4} )?(?:digital )?re ?master(?:ed|izado|izada|izacao|ized)?(?: (?:version|\d{4}))*$|^(?:version )?remaster(?:izada|izado)(?: \d{4})?$|^(?:mono|stereo)(?: (?:version|mix))?$|^(?:single|album|original|radio) (?:version|edit|mix)$|^\d{4} (?:mix|version)$/;

/** Título sin sufijos neutros ni acentos: la base para decidir si dos títulos son el mismo. */
export function coreTitle(title: string): string {
  const withoutBrackets = title.replace(/[([][^)\]]*[)\]]/g, (group) =>
    NEUTRAL_SEGMENT.test(normalizeText(group)) ? ' ' : group,
  );
  const [head = '', ...rest] = withoutBrackets.split(/\s[-–]\s/);
  const kept = rest.filter((segment) => !NEUTRAL_SEGMENT.test(normalizeText(segment)));
  return normalizeText([head, ...kept].join(' '));
}

export type VersionKind = 'live' | 'remix' | 'demo' | 'karaoke' | 'alternate';

const VERSION_MARKERS: readonly [VersionKind, RegExp][] = [
  ['live', /\b(?:live|en vivo|ao vivo|unplugged|in concert)\b/],
  [
    'remix',
    /\b(?:remix|re mix|dub mix|dj mix|club mix|extended|12 (?:inch )?(?:mix|single version)|mashup)\b/,
  ],
  ['demo', /\b(?:demo|rehearsal|outtake|take \d+)\b/],
  ['karaoke', /\b(?:karaoke|instrumental version|tribute|made famous by)\b/],
  ['alternate', /\b(?:acoustic|acustic[oa]|re ?recorded|taylor s version|sped up|slowed)\b/],
];

/**
 * Marca de versión de una grabación. Para títulos solo se miran los sufijos (paréntesis,
 * corchetes o tras un guion), así "Live and Let Die" no cuenta como grabación en vivo.
 */
export function versionKindOfTitle(title: string): VersionKind | undefined {
  const suffixes = [
    ...[...title.matchAll(/[([]([^)\]]*)[)\]]/g)].map((match) => match[1] ?? ''),
    ...title.split(/\s[-–]\s/).slice(1),
  ];
  return suffixes.map(versionKindOfNote).find((kind) => kind !== undefined);
}

/** Igual, para textos que son solo una aclaración (p. ej. la desambiguación de MusicBrainz). */
export function versionKindOfNote(note: string): VersionKind | undefined {
  const text = normalizeText(note);
  return VERSION_MARKERS.find(([, pattern]) => pattern.test(text))?.[0];
}
