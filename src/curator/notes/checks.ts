/**
 * Comprobaciones deterministas de una nota redactada (política §6, casos A-2 a A-6). Puras: no
 * llaman al modelo. La segunda llamada de verificación (`verify`) complementa esto; ninguna de
 * las dos aprueba nada.
 */
import { noteIssues } from '../../editorial/context.ts';
import type { Entry } from '../../editorial/types.ts';
import type { Claim, Fact, FactSheet, NoteFinding } from '../types.ts';

export type Language = 'es' | 'en';
export const LANGUAGES: readonly Language[] = ['es', 'en'];

const MAX_EXCERPT = 120;
export const excerptOf = (text: string) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_EXCERPT ? `${clean.slice(0, MAX_EXCERPT - 1)}…` : clean;
};

/**
 * Intenciones del artista que la nota presenta como sabidas (A-5). Heurística: solo se aceptan si
 * una afirmación de hecho con `factRef` válido contiene esa frase.
 */
const INTENT_PATTERNS: Record<Language, RegExp[]> = {
  es: [
    /\b(?:quiso|quer[ií]a|pretend[ií]a|buscaba|intentaba|necesitaba)\s+(?:expresar|transmitir|contar|decir|mostrar|retratar|reflejar|denunciar|homenajear|hablar)\b/i,
    /\b(?:la\s+)?(?:escribi[óo]|compuso|pens[óo])\s+(?:la\s+canci[óo]n\s+)?(?:para|sobre|pensando\s+en)\b/i,
    /\b(?:se\s+la\s+|la\s+)?dedic[óo]\s+a\b/i,
    /\bse\s+inspir[óo]\s+en\b/i,
    /\binspirad[ao]\s+en\b/i,
    /\ben\s+homenaje\s+a\b/i,
    /\bsu\s+intenci[óo]n\s+(?:era|fue)\b/i,
  ],
  en: [
    /\b(?:wanted|meant|intended|tried|sought|needed)\s+to\s+(?:express|convey|say|tell|show|capture|portray|reflect|protest|pay\s+tribute)\b/i,
    /\b(?:wrote|composed|dedicated)\s+(?:it|the\s+song|this\s+song)\s+(?:for|about|to|as)\b/i,
    /\b(?:was|were)\s+inspired\s+by\b/i,
    /\binspired\s+by\b/i,
    /\bas\s+a\s+tribute\s+to\b/i,
    /\b(?:his|her|their)\s+intention\s+(?:was|is)\b/i,
  ],
};

/** El modelo no afirma haber escuchado nada (curador-editorial, «Decisión y motivo»). */
const LISTENING_PATTERNS: Record<Language, RegExp[]> = {
  es: [
    // Solo formas en primera persona con tilde: «que la gente la escuche» no es una afirmación.
    /(?<!\p{L})(?:escuché|escuchamos|oí|oímos)(?!\p{L})/iu,
    /(?<!\p{L})al\s+escucharla\s+(?:por\s+primera\s+vez|hoy|ahora)(?!\p{L})/iu,
  ],
  en: [
    /\bI(?:'ve|\s+have)?\s+(?:listened|heard)\b/i,
    /\bwe(?:'ve|\s+have)?\s+(?:listened|heard)\b/i,
    /\bwhen\s+I\s+first\s+(?:heard|listened)\b/i,
    /\bon\s+my\s+first\s+listen\b/i,
  ],
};

/** Cifras de la nota (años, aniversarios, puestos). Se comparan con los valores de la ficha. */
const FIGURE_PATTERN = /\d+(?:[.,]\d+)*/g;

const normalize = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

function figuresOf(text: string): string[] {
  return (text.match(FIGURE_PATTERN) ?? []).map((n) => n.replace(/[.,]/g, ''));
}

function sheetFigures(sheet: FactSheet): Set<string> {
  const figures = new Set<string>();
  for (const fact of sheet.facts) {
    for (const figure of figuresOf(String(fact.value))) figures.add(figure);
  }
  return figures;
}

function formatFindings(notes: Record<Language, string>): NoteFinding[] {
  // Reutiliza la validación de notas del motor editorial: la misma que exige la aprobación.
  const issues = noteIssues({ notes } as Entry);
  return issues.flatMap((issue): NoteFinding[] => {
    const language = LANGUAGES.find((l) => issue.startsWith(`nota ${l}:`));
    if (!language) return [];
    // Las comillas delatan una cita o un fragmento de letra (A-5).
    const kind = /quotation/.test(issue) ? 'lyrics' : 'format';
    return [{ kind, language, excerpt: excerptOf(issue), severity: 'block' }];
  });
}

const factByRef = (sheet: FactSheet) => new Map(sheet.facts.map((f) => [f.id, f]));

function claimFindings(
  claims: readonly Claim[],
  sheet: FactSheet,
  notes: Record<Language, string>,
): NoteFinding[] {
  const facts = factByRef(sheet);
  const findings: NoteFinding[] = [];
  for (const claim of claims) {
    if (claim.kind !== 'fact') continue;
    if (!claim.factRef) {
      findings.push({
        kind: 'unsupported-fact',
        language: claim.language,
        excerpt: excerptOf(claim.text),
        severity: 'block',
      });
    } else if (!facts.has(claim.factRef)) {
      findings.push({
        kind: 'unknown-fact-ref',
        language: claim.language,
        excerpt: excerptOf(`${claim.factRef}: ${claim.text}`),
        severity: 'block',
      });
    }
  }
  // Un hecho declarado que no está en la nota no respalda nada: la nota es lo que se publica.
  for (const claim of claims) {
    if (claim.kind !== 'fact' || !claim.factRef || !facts.has(claim.factRef)) continue;
    const note = normalize(notes[claim.language] ?? '');
    if (note && !note.includes(normalize(claim.text))) {
      findings.push({
        kind: 'format',
        language: claim.language,
        excerpt: excerptOf(`afirmación ausente de la nota: ${claim.text}`),
        severity: 'warn',
      });
    }
  }
  return findings;
}

/** Fragmentos respaldados: afirmaciones de hecho con `factRef` válido. */
function supportedClaims(claims: readonly Claim[], sheet: FactSheet, language: Language) {
  const facts = factByRef(sheet);
  return claims
    .filter(
      (c) => c.language === language && c.kind === 'fact' && c.factRef && facts.has(c.factRef),
    )
    .map((c) => normalize(c.text));
}

function patternFindings(
  notes: Record<Language, string>,
  claims: readonly Claim[],
  sheet: FactSheet,
): NoteFinding[] {
  const findings: NoteFinding[] = [];
  for (const language of LANGUAGES) {
    const note = notes[language] ?? '';
    const supported = supportedClaims(claims, sheet, language);
    for (const pattern of INTENT_PATTERNS[language]) {
      const match = note.match(pattern);
      if (!match) continue;
      const phrase = normalize(match[0]);
      if (supported.some((text) => text.includes(phrase))) continue;
      findings.push({
        kind: 'undocumented-intent',
        language,
        excerpt: excerptOf(sentenceAround(note, match.index ?? 0)),
        severity: 'block',
      });
    }
    for (const pattern of LISTENING_PATTERNS[language]) {
      const match = note.match(pattern);
      if (!match) continue;
      findings.push({
        kind: 'listening-claim',
        language,
        excerpt: excerptOf(sentenceAround(note, match.index ?? 0)),
        severity: 'block',
      });
    }
  }
  return dedupe(findings);
}

function sentenceAround(text: string, index: number): string {
  const start = Math.max(text.lastIndexOf('.', index - 1) + 1, 0);
  const end = text.indexOf('.', index);
  return text.slice(start, end === -1 ? undefined : end + 1);
}

/** Cifras de la nota que la ficha no tiene: aviso, no bloqueo (curador-editorial, «Validación»). */
function figureFindings(notes: Record<Language, string>, sheet: FactSheet): NoteFinding[] {
  const known = sheetFigures(sheet);
  const findings: NoteFinding[] = [];
  for (const language of LANGUAGES) {
    const loose = [...new Set(figuresOf(notes[language] ?? ''))].filter((f) => !known.has(f));
    if (loose.length > 0) {
      findings.push({
        kind: 'loose-figure',
        language,
        excerpt: excerptOf(loose.join(', ')),
        severity: 'warn',
      });
    }
  }
  return findings;
}

function dedupe(findings: NoteFinding[]): NoteFinding[] {
  const seen = new Set<string>();
  return findings.filter((f) => {
    const key = `${f.kind}|${f.language ?? ''}|${f.excerpt ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface CheckInput {
  notes: Partial<Record<Language, string>>;
  claims: readonly Claim[];
  sheet: FactSheet;
}

/** Hallazgos deterministas de la nota. Vacío no quiere decir aprobada: eso es de Mati (A-7). */
export function checkNotes({ notes, claims, sheet }: CheckInput): NoteFinding[] {
  const missing = LANGUAGES.filter((l) => !notes[l]?.trim());
  const findings: NoteFinding[] = missing.map((language) => ({
    kind: 'missing-language',
    language,
    severity: 'block',
  }));
  const present = { es: notes.es ?? '', en: notes.en ?? '' };
  findings.push(
    ...formatFindings(present).filter(
      (f) => !(f.language && missing.includes(f.language as Language)),
    ),
    ...claimFindings(claims, sheet, present),
    ...patternFindings(present, claims, sheet),
    ...figureFindings(present, sheet),
  );
  return dedupe(findings);
}

/** Hechos citados por afirmaciones válidas. */
export function citedFacts(claims: readonly Claim[], sheet: FactSheet): Fact[] {
  const facts = factByRef(sheet);
  const cited = new Map<string, Fact>();
  for (const claim of claims) {
    const fact = claim.kind === 'fact' && claim.factRef ? facts.get(claim.factRef) : undefined;
    if (fact) cited.set(fact.id, fact);
  }
  return [...cited.values()];
}
