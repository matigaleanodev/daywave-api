import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCatalogCli } from '../../src/catalog/cli.ts';
import { AdminRequestError } from '../../src/admin/signed-client.ts';
import { runEditorialCli } from '../../src/editorial/cli.ts';
import { BEFORE_LAUNCH, catalogSnapshot, NOTES, spotify, work } from '../support/editorial.ts';

let dir: string;
let lines: string[];

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'editorial-'));
  await writeFile(
    path.join(dir, 'catalog.json'),
    JSON.stringify(catalogSnapshot([work(1), work(2)])),
  );
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function run(...argv: string[]) {
  lines = [];
  return runEditorialCli([...argv, '--local', `--dir=${dir}`], {
    env: {},
    log: (line) => lines.push(line),
    now: () => BEFORE_LAUNCH,
  });
}
const output = () => lines.join('\n');
const projected = async () =>
  (JSON.parse((await saved()) || '[]') as { pk: string }[]).filter((i) => i.pk === 'TRACK').length;
const saved = () => readFile(path.join(dir, 'editorial.json'), 'utf8').catch(() => '');

async function propose(n: number) {
  expect(
    await run(
      'propose',
      `--work=wrk_${n}`,
      `--notes-es=${NOTES.es}`,
      `--notes-en=${NOTES.en}`,
      '--write',
      '--json',
    ),
  ).toBe(0);
  return (JSON.parse(output()) as { data: { id: string } }).data.id;
}

describe('órdenes editoriales', () => {
  it('recorre propuesta, aprobación, enlace, asignación, fijado, veto e historial', async () => {
    const id = await propose(1);
    expect(await run('approve', id, '--write')).toBe(0);
    expect(await run('link', 'rec_1', '--identification=verified', '--write')).toBe(0);
    expect(await run('assign', '2027-02-01', id, '--write')).toBe(0);
    expect(output()).toContain('en la proyección pública');
    expect(await run('pin', '2027-02-01', '--write')).toBe(0);
    expect(await run('postpone', '2027-02-01', '--reason=cambio', '--write')).toBe(2);
    expect(output()).toContain('PINNED');
    expect(await run('unpin', '2027-02-01', '--write')).toBe(0);
    expect(await run('veto', 'work', 'wrk_1', '--reason=no va', '--write')).toBe(0);
    expect(await run('assign', '2027-03-01', id, '--write')).toBe(2);
    expect(output()).toContain('bloqueo D-10 [veto-work]');
    expect(await run('unveto', 'work', 'wrk_1', '--reason=revisado', '--write')).toBe(0);
    expect(await run('show', id)).toBe(0);
    expect(await run('calendar', '--from=2027-02-01', '--to=2027-02-28')).toBe(0);
    expect(await run('why', '2027-02-01')).toBe(0);
    expect(await run('entries')).toBe(0);
    expect(await run('history', '--work=wrk_1')).toBe(0);
    expect(output()).toContain('veto-revoked');
  });

  it('link rechaza --spotify citando la política y registra tolerancias propias', async () => {
    for (const reference of [spotify(1), `https://open.spotify.com/track/${spotify(1)}`]) {
      expect(await run('link', 'rec_1', `--spotify=${reference}`, '--write')).not.toBe(0);
      expect(output()).toMatch(/cero persistencia/);
    }
    expect(await run('link', 'rec_1', '--identification=accepted', '--write')).not.toBe(0);
    expect(output()).toMatch(/al menos una tolerancia/);
    expect(
      await run(
        'link',
        'rec_1',
        '--identification=accepted',
        '--tolerate=other-version,title-mismatch',
        '--write',
      ),
    ).toBe(0);
    expect(await saved()).not.toContain(spotify(1));
    expect(await saved()).toContain('other-version');
  });

  it('sin --write no guarda nada', async () => {
    expect(await run('propose', '--work=wrk_1')).toBe(0);
    expect(output()).toContain('dry-run');
    expect(await saved()).toBe('');
  });

  it('muestra los conflictos de concurrencia y las excepciones usadas', async () => {
    const first = await propose(1);
    expect(await run('revise', first, '--rationale=otra', '--write')).toBe(0);
    expect(await run('approve', first, '--expected-revision=1', '--write')).toBe(3);
    expect(output()).toContain('VERSION_CONFLICT');
    expect(await run('approve', first, '--write')).toBe(0);
    await run(
      'assign',
      '2027-02-01',
      first,
      '--exception=E-3',
      '--exception-reason=decisión',
      '--write',
    );
    expect(output()).not.toContain('excepción D-2');
  });

  it.each([
    [['assign']],
    [['postpone', '2027-02-01']],
    [['veto', 'album', 'x']],
    [['nada']],
    [['show', 'no-existe']],
  ])('%j termina con error de uso', async (argv) => {
    expect(await run(...argv)).toBe(1);
  });

  it('fuera de --local exige un destino explícito', async () => {
    const log: string[] = [];
    expect(await runEditorialCli(['entries'], { env: {}, log: (l) => log.push(l) })).toBe(1);
    expect(log.join()).toContain('AWS_PROFILE');
    expect(await runEditorialCli([], { env: {}, log: (l) => log.push(l) })).toBe(0);
  });

  it('en GitHub Actions acepta las credenciales OIDC del entorno sin perfil', async () => {
    const log: string[] = [];
    const env = { GITHUB_ACTIONS: 'true', AWS_ACCESS_KEY_ID: 'x' };
    const backend = async () => {
      throw new Error('llegó al backend');
    };
    expect(await runEditorialCli(['entries'], { env, log: (l) => log.push(l), backend })).toBe(1);
    expect(log.join()).toContain('llegó al backend');
    expect(
      await runEditorialCli(['entries'], {
        env: { GITHUB_ACTIONS: 'true' },
        log: (l) => log.push(l),
      }),
    ).toBe(1);
  });

  describe('probe', () => {
    const report = (summary: Partial<Record<string, number>>) => ({
      version: 1 as const,
      table: 't',
      identity: 'i',
      results: [],
      notProbed: [] as never,
      summary: { authorized: 0, denied: 0, inconclusive: 0, 'unexpected-success': 0, ...summary },
    });
    const noRemote = async () => {
      throw new Error('la sonda no usa la API');
    };

    it('probe table exige un perfil o OIDC explícito', async () => {
      const log: string[] = [];
      const probeTable = async () => report({});
      expect(
        await runEditorialCli(['probe', 'table'], { env: {}, log: (l) => log.push(l), probeTable }),
      ).toBe(1);
      expect(log.join()).toContain('AWS_PROFILE');
      expect(
        await runEditorialCli(['probe', 'table'], {
          env: { AWS_PROFILE: 'p' },
          log: (l) => log.push(l),
          probeTable,
          remote: noRemote,
        }),
      ).toBe(0);
      expect(
        await runEditorialCli(['probe', 'table'], {
          env: { GITHUB_ACTIONS: 'true', AWS_ACCESS_KEY_ID: 'x' },
          log: (l) => log.push(l),
          probeTable,
        }),
      ).toBe(0);
    });

    it('autorizado y denegado son resultados válidos; lo inconcluso o una escritura real, no', async () => {
      const env = { AWS_PROFILE: 'p' };
      const code = (summary: Partial<Record<string, number>>) =>
        runEditorialCli(['probe', 'table'], {
          env,
          log: () => {},
          probeTable: async () => report(summary),
        });
      expect(await code({ authorized: 5, denied: 20 })).toBe(0);
      expect(await code({ denied: 20, inconclusive: 1 })).toBe(1);
      expect(await code({ authorized: 5, 'unexpected-success': 1 })).toBe(1);
    });

    it('probe no admite destinos locales', async () => {
      const probeTable = async () => report({});
      expect(
        await runEditorialCli(['probe', 'table', '--local'], {
          env: { AWS_PROFILE: 'p' },
          log: () => {},
          probeTable,
        }),
      ).toBe(1);
    });

    it('probe api compara la lectura firmada con la petición sin firmar', async () => {
      const env = {
        AWS_PROFILE: 'p',
        ADMIN_API_URL: 'https://abc.execute-api.us-east-1.amazonaws.com/',
      };
      const calls: string[] = [];
      const run = (signed: () => Promise<unknown>, unsigned: number) =>
        runEditorialCli(['probe', 'api'], {
          env,
          log: (l) => calls.push(l),
          remote: signed as never,
          unsigned: async (url) => {
            calls.push(url);
            return unsigned;
          },
        });
      expect(await run(async () => ({ data: [] }), 403)).toBe(0);
      expect(calls[0]).toBe('https://abc.execute-api.us-east-1.amazonaws.com/api/admin/works');
      expect(await run(async () => ({ data: [] }), 200)).toBe(1);
      expect(await run(async () => Promise.reject(new AdminRequestError(403, {})), 403)).toBe(1);
      expect(await runEditorialCli(['probe', 'api'], { env: {}, log: () => {} })).toBe(1);
      expect(await runEditorialCli(['probe', 'otra'], { env, log: () => {} })).toBe(1);
    });
  });

  it('corregir el catálogo local reproyecta lo programado', async () => {
    const id = await propose(1);
    await run('approve', id, '--write');
    await run('link', 'rec_1', '--identification=verified', '--write');
    await run('assign', '2027-02-01', id, '--write');
    expect(await projected()).toBe(1);
    const log: string[] = [];
    await runCatalogCli(
      [
        'correct',
        'wrk_1',
        '--field=genre',
        '--value=rejected',
        '--source=prueba',
        '--reason=corrección',
        '--write',
        `--dir=${dir}`,
      ],
      { env: {}, log: (l) => log.push(l) },
    );
    expect(log.join()).toContain('fuera de la proyección');
    expect(await projected()).toBe(0);
    expect(await run('revalidate', '--write')).toBe(0);
  });

  it('el catálogo local tampoco retira obras con referencias editoriales', async () => {
    await propose(1);
    await expect(
      runCatalogCli(
        ['correct', 'wrk_1', '--merge-into=wrk_2', '--reason=iguales', '--write', `--dir=${dir}`],
        { env: {}, log: () => {} },
      ),
    ).rejects.toThrow('referencias editoriales');
  });
});

describe('notas de X', () => {
  const X_NOTE = 'A song picked for this test, with a short note written only for X.';

  async function scheduled() {
    const id = await propose(1);
    expect(await run('approve', id, '--write')).toBe(0);
    expect(await run('link', 'rec_1', '--identification=verified', '--write')).toBe(0);
    expect(await run('assign', '2027-02-01', id, '--write')).toBe(0);
    return id;
  }

  it('escribe, aprueba y muestra el post completo de una fecha futura', async () => {
    const id = await scheduled();
    expect(await run('x-note', '2027-02-01', `--text=${X_NOTE}`)).toBe(0);
    expect(output()).toContain('dry-run');
    expect(await run('x-note', '2027-02-01', `--text=${X_NOTE}`, '--write')).toBe(0);
    expect(await run('x-text', '2027-02-01')).toBe(0);
    expect(output()).toContain('2027-02-01 · 032 · Tema 1 · Artista art_1');
    expect(output()).toContain('pendiente de aprobación');
    expect(output()).toContain(X_NOTE);
    expect(output()).toContain('https://daywave.matiasgaleano.dev/tracks/2027-02-01');
    expect(await run('x-note', id, '--approve', '--expected-x-revision=1', '--write')).toBe(0);
    expect(await run('x-text', '2027-02-01', '--json')).toBe(0);
    expect(JSON.parse(output())).toMatchObject({ status: 'approved', ready: true });
    expect(await projected()).toBe(1);
  });

  it('lista las próximas publicaciones en texto y en JSON', async () => {
    await scheduled();
    expect(await run('x-next', '--from=2027-01-31', '--count=3')).toBe(0);
    expect(output()).toContain('2027-01-31 → 2027-02-02');
    expect(output()).toContain('2027-01-31 · 031 · sin edición');
    expect(output()).toContain('NO programar');
    expect(output()).toContain('Protegidas hasta 2026-12-13 (último cierre semanal)');
    expect(output()).toContain('fecha provisoria');
    expect(await run('x-next', '--from=2027-01-31', '--count=3', '--json')).toBe(0);
    const json = JSON.parse(output()) as { posts: { date: string; status: string }[] };
    expect(json.posts.map((p) => [p.date, p.status])).toEqual([
      ['2027-01-31', 'incomplete'],
      ['2027-02-01', 'incomplete'],
      ['2027-02-02', 'incomplete'],
    ]);
  });

  it('por omisión arranca mañana en Buenos Aires con diez fechas', async () => {
    expect(await run('x-next', '--json')).toBe(0);
    const json = JSON.parse(output()) as { from: string; posts: unknown[] };
    expect(json.from).toBe('2026-12-13');
    expect(json.posts).toHaveLength(10);
  });

  it('valida los argumentos', async () => {
    expect(await run('x-note', '2027-02-01')).toBe(1);
    expect(await run('x-text')).toBe(1);
    expect(await run('x-next', '--count=diez')).toBe(1);
    expect(await run('x-next', '--count=0')).toBe(1);
  });
});

describe('carga de la programación desde la CLI', () => {
  const schedule = {
    period: { from: '2027-01-01', to: '2027-01-02' },
    editions: [1, 2].map((n) => ({
      date: `2027-01-0${n}`,
      title: `Tema ${n}`,
      artist: `Artista art_${n}`,
      dateLink: 'libre',
      pinned: n === 1,
      reason: { es: 'Motivo de prueba.', en: 'Test reason.' },
      notes: NOTES,
    })),
  };
  const linkOf = (n: number, verdict = 'verified') => ({
    recordingId: `rec_${n}`,
    verdict,
    trackId: spotify(n),
    url: `https://open.spotify.com/track/${spotify(n)}`,
    reasons: [],
    checkedAt: '2026-12-01T00:00:00.000Z',
  });
  async function files(links = { rec_1: linkOf(1), rec_2: linkOf(2) }) {
    await writeFile(path.join(dir, 'enero-2027.json'), JSON.stringify(schedule));
    await writeFile(
      path.join(dir, 'import-run.json'),
      JSON.stringify({
        runs: [],
        rows: [1, 2].map((n) => ({
          key: `2027-01-0${n}`,
          title: `Tema ${n}`,
          artist: `Artista art_${n}`,
          workId: `wrk_${n}`,
          recordingId: `rec_${n}`,
          outcome: 'created',
          failures: [],
        })),
      }),
    );
    await writeFile(path.join(dir, 'spotify-links.json'), JSON.stringify(links));
  }
  const file = () => `--file=${path.join(dir, 'enero-2027.json')}`;

  it('ensaya sin escribir, carga con --write y revierte', async () => {
    await files();
    expect(await run('load', file())).toBe(0);
    expect(output()).toContain('dry-run');
    expect(await saved()).toBe('');
    expect(await run('load', file(), '--write')).toBe(0);
    expect(output()).toContain('Carga completa');
    expect(await projected()).toBe(2);
    expect(await run('rollback', file(), '--reason=ensayo', '--write')).toBe(0);
    expect(output()).toContain('revertida');
    expect(await projected()).toBe(0);
  });

  it('una carga incompleta termina con error y lo dice', async () => {
    await files({ rec_1: linkOf(1), rec_2: linkOf(2, 'review') });
    expect(await run('load', file(), '--write')).toBe(2);
    expect(output()).toContain('incompleta');
    expect(output()).toContain('sin enlace (review)');
  });

  it('rechaza un archivo de aceptaciones mal formado y opciones que la carga no usa', async () => {
    await files();
    const accept = path.join(dir, 'aceptaciones.json');
    await writeFile(accept, JSON.stringify({ '2027-01-02': 'confidence' }));
    expect(await run('load', file(), `--accept-file=${accept}`)).toBe(1);
    expect(output()).toMatch(/aceptaciones/);
    expect(await run('load', file(), '--accept=confidence')).toBe(1);
    expect(await run('load', file(), '--request-id=otro')).toBe(1);
    expect(await saved()).toBe('');
  });

  it('una reversión que conserva fechas termina con error y lo dice', async () => {
    await files();
    expect(await run('load', file(), '--write')).toBe(0);
    expect(await run('postpone', '2027-01-02', '--reason=la muevo', '--write')).toBe(0);
    expect(await run('rollback', file(), '--reason=ensayo', '--write')).toBe(2);
    expect(output()).toContain('se conserva');
  });

  it('carga las notas de X de un archivo aparte, sin aprobarlas', async () => {
    await files();
    const notes = path.join(dir, 'textos-x.json');
    const text = 'A song picked for this test, with a short note written only for X.';
    await writeFile(notes, JSON.stringify({ notes: { '2027-01-02': { text } } }));
    expect(await run('load', file(), `--x-notes=${notes}`, '--write')).toBe(0);
    expect(output()).toContain('nota de X guardada sin aprobar');
    expect(await run('x-text', '2027-01-02')).toBe(0);
    expect(output()).toContain('pendiente de aprobación');
    expect(output()).toContain(text);
  });

  it('pide el archivo de la programación y el motivo de la reversión', async () => {
    await files();
    expect(await run('load')).toBe(1);
    expect(await run('rollback', file())).toBe(1);
  });
});
