/**
 * Análisis estático simple: ningún `console.*` ni logger de `src/` imprime variables o campos
 * con nombre de ID o URL de Spotify. Los textos fijos (p. ej. un mensaje que nombra el campo) no
 * cuentan: solo lo que se evalúa (identificadores y expresiones `${…}`).
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

/** Llamadas que escriben en logs: consola, `log`, `ctx.log`, `logger.warn`, etc. */
const LOG_CALL =
  /(?:\bconsole\.(?:log|info|warn|error|debug|trace)|(?<![\w.])(?:(?!Math\b)\w+\.)?log|\blogger\.\w+)\s*\(/g;
/** Identificadores que nombran un dato de Spotify. */
const SPOTIFY_NAME =
  /\b(?:spotify(?:Track|Artist|Album)?(?:Id|Ids|Url|Uri)|trackIds?|trackUri|trackUrl|coverUrl|spotifyTrackUrl|playbackUrl|externalUrls?|external_urls)\b|\blinks?\??\.url\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** Argumentos de la llamada que abre en `start` (paréntesis balanceados, respetando textos). */
function callArguments(source: string, start: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i]!;
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')' && --depth === 0) return source.slice(start + 1, i);
  }
  return source.slice(start + 1);
}

/** Lo que se evalúa: sin el texto fijo de los literales, con las expresiones `${…}`. */
function evaluated(code: string): string {
  const expressions: string[] = [];
  const withoutTemplates = code.replace(/`(?:\\.|[^`\\])*`/g, (literal) => {
    for (const match of literal.matchAll(/\$\{([^}]*)\}/g)) expressions.push(match[1]!);
    return '``';
  });
  const withoutStrings = withoutTemplates.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "''");
  return [withoutStrings, ...expressions].join(' ');
}

export function findSpotifyLogs(files: string[]): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(LOG_CALL)) {
      const open = match.index + match[0].length - 1;
      const args = callArguments(source, open);
      const name = SPOTIFY_NAME.exec(evaluated(args))?.[0];
      if (!name) continue;
      const line = source.slice(0, match.index).split('\n').length;
      hits.push(`${path.relative(SRC, file)}:${line} (${name})`);
    }
  }
  return hits;
}

describe('logs sin datos de Spotify', () => {
  it('el detector reconoce los casos y respeta los textos fijos', () => {
    const fixtures = [
      "console.log('spotifyTrackId missing')",
      'console.log(`linked ${track.spotifyTrackId}`)',
      'log(`url: ${link.url}`, coverUrl)',
      'ctx.log({ trackId })',
      'logger.warn("x", spotifyUrl)',
      'Math.log(trackId)',
      'console.info(`${recordingId} ok`)',
      'log(JSON.stringify({ at: link?.url }))',
    ];
    const results = fixtures.map((code) => {
      const match = [...code.matchAll(LOG_CALL)][0];
      return match
        ? SPOTIFY_NAME.exec(evaluated(callArguments(code, match.index + match[0].length - 1)))?.[0]
        : undefined;
    });
    expect(results).toEqual([
      undefined,
      'spotifyTrackId',
      'coverUrl',
      'trackId',
      'spotifyUrl',
      undefined,
      undefined,
      'link?.url',
    ]);
  });

  it('ningún log de src/ imprime IDs ni URL de Spotify', () => {
    expect(findSpotifyLogs(sourceFiles(SRC))).toEqual([]);
  });
});
