import { describe, expect, it } from 'vitest';
import { ModelResponseError } from '../../../src/curator/model.ts';
import { checkNotes } from '../../../src/curator/notes/checks.ts';
import {
  createNoteStage,
  parseDraft,
  parseVerification,
} from '../../../src/curator/notes/stage.ts';
import { statusOf } from '../../../src/curator/run.ts';
import type { ShadowProposal } from '../../../src/curator/types.ts';
import { SpotifyLeakError } from '../../../src/curator/spotify-guard.ts';
import {
  appreciation,
  candidate,
  clean,
  DATE,
  draft,
  EN,
  env,
  ES,
  fact,
  sheet,
  versions,
} from './support.ts';

const stage = createNoteStage();
const input = (extra: Partial<Parameters<typeof stage.draft>[0]> = {}) => ({
  date: DATE,
  candidate: candidate(),
  factSheet: sheet(),
  ...extra,
});

const kinds = (findings: { kind: string }[]) => findings.map((f) => f.kind).sort();

describe('etapa de notas', () => {
  it('J-1 y A-4: una nota de pura apreciación, sin fuente, queda verificada sin hallazgos', async () => {
    const { env: e, scripted } = env({ draft: [draft()], verify: [clean] });
    const { notes, verification } = await stage.draft(input(), e);

    expect(notes).toMatchObject({ es: ES, en: EN, attempts: 1 });
    expect(notes.dateBound).toBeUndefined();
    expect(verification).toEqual({ findings: [], status: 'verified', confidence: 'high' });
    expect(scripted.calls.map((c) => c.purpose)).toEqual(['draft', 'verify']);
  });

  it('la verificación recibe solo la nota y la ficha, sin afirmaciones ni motivo', async () => {
    const { env: e, scripted } = env({ draft: [draft()], verify: [clean] });
    await stage.draft(input(), e);

    const verify = scripted.calls.find((c) => c.purpose === 'verify');
    expect(Object.keys(verify?.input as object).sort()).toEqual(['facts', 'notes']);
    expect(JSON.stringify(verify?.input)).not.toContain('Una melodía que crece');
    // La procedencia interna (fuente, referencia) no viaja al modelo.
    expect((verify?.input as { facts: object[] }).facts[0]).toEqual({
      id: 'title',
      field: 'title',
      value: 'Tema 1',
    });
  });

  it('A-2: sin nota en inglés se re-redacta una vez y, si persiste, queda marcada', async () => {
    const { env: e, scripted } = env({
      draft: [draft({ en: '' }), draft({ en: '' })],
      verify: [clean],
    });
    const { notes, verification } = await stage.draft(input(), e);

    expect(notes.attempts).toBe(2);
    expect(verification.status).toBe('flagged');
    expect(verification.confidence).toBe('low');
    expect(verification.findings).toContainEqual({
      kind: 'missing-language',
      language: 'en',
      severity: 'block',
    });
    expect(scripted.calls.filter((c) => c.purpose === 'draft')).toHaveLength(2);
  });

  it('A-3: un hecho sin respaldo vuelve a redacción una sola vez y la nueva nota queda limpia', async () => {
    const invented = 'Ganó un premio importante en su país.';
    const { env: e, scripted } = env({
      draft: [
        draft({
          es: `${ES} ${invented}`,
          claims: [appreciation('es', ES), fact('es', invented, 'award'), appreciation('en', EN)],
        }),
        draft(),
      ],
      verify: [{ unsupported: [{ language: 'es', excerpt: invented, kind: 'fact' }] }, clean],
    });
    const { notes, verification } = await stage.draft(input(), e);

    expect(notes.attempts).toBe(2);
    expect(verification.status).toBe('verified');
    const redraft = scripted.calls.filter((c) => c.purpose === 'draft')[1];
    const problems = (redraft?.input as { previous: { problems: { kind: string }[] } }).previous
      .problems;
    expect(kinds(problems)).toEqual(['unknown-fact-ref', 'unsupported-fact']);
  });

  it('A-3: si el hecho inventado persiste, no hay tercera redacción y queda para Mati', async () => {
    const invented = 'Ganó un premio importante en su país.';
    const bad = draft({
      es: `${ES} ${invented}`,
      claims: [appreciation('es', ES), fact('es', invented, null), appreciation('en', EN)],
    });
    const { env: e, scripted } = env({ draft: [bad, bad], verify: [clean] });
    const { notes, verification } = await stage.draft(input(), e);

    expect(notes.attempts).toBe(2);
    expect(verification.status).toBe('flagged');
    expect(kinds(verification.findings)).toEqual(['unsupported-fact']);
    expect(scripted.calls.filter((c) => c.purpose === 'draft')).toHaveLength(2);
    expect(scripted.calls.filter((c) => c.purpose === 'verify')).toHaveLength(2);
  });

  it('un hecho citado con su factRef válido no se marca', async () => {
    const sentence = 'Abre el disco Disco 1.';
    const { env: e } = env({
      draft: [
        draft({
          es: `${ES} ${sentence}`,
          claims: [appreciation('es', ES), fact('es', sentence, 'album'), appreciation('en', EN)],
        }),
      ],
      verify: [clean],
    });
    const { verification } = await stage.draft(input(), e);
    expect(verification).toEqual({ findings: [], status: 'verified', confidence: 'high' });
  });

  it('la confianza es la del hecho más débil que se cita', async () => {
    const sentence = 'Salió en 1991.';
    const { env: e } = env({
      draft: [
        draft({
          es: `${ES} ${sentence}`,
          claims: [appreciation('es', ES), fact('es', sentence, 'year'), appreciation('en', EN)],
        }),
      ],
      verify: [clean],
    });
    const { verification } = await stage.draft(input(), e);
    expect(verification).toMatchObject({ status: 'verified', confidence: 'medium' });
  });

  it('A-6: si la redacción no conoce bien la canción no se re-redacta: queda incierta', async () => {
    const { env: e, scripted } = env({ draft: [draft({ confident: false })], verify: [clean] });
    const { notes, verification } = await stage.draft(input(), e);

    expect(notes.attempts).toBe(1);
    expect(verification).toEqual({
      findings: [{ kind: 'uncertain-appreciation', severity: 'block' }],
      status: 'flagged',
      confidence: 'low',
    });
    expect(scripted.calls.filter((c) => c.purpose === 'draft')).toHaveLength(1);
  });

  it('A-6: una candidata que el modelo declaró desconocida también queda incierta', async () => {
    const { env: e, scripted } = env({ draft: [draft()], verify: [clean] });
    const { verification } = await stage.draft(
      input({ candidate: candidate({ unfamiliar: true }) }),
      e,
    );

    expect(verification.status).toBe('flagged');
    expect(kinds(verification.findings)).toEqual(['uncertain-appreciation']);
    expect((scripted.calls[0]?.input as { unfamiliar: boolean }).unfamiliar).toBe(true);
  });

  it('una nota que cita una efeméride queda ligada a su fecha', async () => {
    const sentence = 'Hoy se cumplen 30 años del disco.';
    const { env: e } = env({
      draft: [
        draft({
          es: `${ES} ${sentence}`,
          claims: [
            appreciation('es', ES),
            fact('es', sentence, 'eph.eph_aaaaaaaaaaaaaaaa.anniversary'),
            appreciation('en', EN),
          ],
        }),
      ],
      verify: [clean],
    });
    const factSheet = sheet([
      {
        id: 'eph.eph_aaaaaaaaaaaaaaaa.anniversary',
        field: 'ephemeris.anniversary',
        value: 30,
        source: 'ephemeris',
        reference: 'eph_aaaaaaaaaaaaaaaa',
        confidence: 'high',
      },
    ]);
    const { notes, verification } = await stage.draft(input({ factSheet }), e);
    expect(notes.dateBound).toBe(DATE);
    expect(verification.status).toBe('verified');
  });

  it('una cifra suelta que no está en la ficha es solo un aviso', async () => {
    const extra = 'Dura casi 7 minutos.';
    const { env: e } = env({
      draft: [
        draft({
          en: `${EN} ${extra}`,
          claims: [appreciation('es', ES), appreciation('en', `${EN} ${extra}`)],
        }),
      ],
      verify: [clean],
    });
    const { notes, verification } = await stage.draft(input(), e);

    expect(notes.attempts).toBe(1);
    expect(verification).toEqual({
      findings: [{ kind: 'loose-figure', language: 'en', excerpt: '7', severity: 'warn' }],
      status: 'verified',
      confidence: 'medium',
    });
  });

  it('S-1: si algo de Spotify llegara a la redacción, la llamada no sale', async () => {
    const { env: e, scripted } = env({ draft: [draft()], verify: [clean] });
    const leaky = candidate({ title: 'https://open.spotify.com/track/abc' });
    await expect(stage.draft(input({ candidate: leaky }), e)).rejects.toBeInstanceOf(
      SpotifyLeakError,
    );
    expect(scripted.calls).toHaveLength(0);
  });

  it('una respuesta del modelo con forma inválida falla la etapa sin inventar nada', async () => {
    const { env: e } = env({ draft: [{ es: ES }], verify: [clean] });
    await expect(stage.draft(input(), e)).rejects.toBeInstanceOf(ModelResponseError);
  });

  it('A-7: con la nota verificada la propuesta igual solo queda propuesta, nunca aprobada', async () => {
    const { env: e } = env({ draft: [draft()], verify: [clean] });
    const { notes, verification } = await stage.draft(input(), e);
    const base: Omit<ShadowProposal, 'status'> = {
      runId: 'r1',
      date: DATE,
      candidate: candidate(),
      factSheet: sheet(),
      notes,
      verification,
      validation: {
        rulesVersion: versions.rules,
        blocking: [],
        review: [],
        warnings: [],
        via: 'test',
      },
      alternatives: [],
      errors: [],
      versions,
    };
    expect(statusOf(base)).toBe('proposed');
    expect(statusOf({ ...base, verification: { ...verification, status: 'flagged' } })).toBe(
      'needs-review',
    );
  });
});

describe('comprobaciones deterministas', () => {
  const check = (es: string, en = EN, claims = [appreciation('es', es), appreciation('en', en)]) =>
    checkNotes({
      notes: { es, en },
      claims: parseDraft(draft({ es, en, claims })).claims,
      sheet: sheet(),
    });

  it('A-5: comillas (cita de letra) se marcan', () => {
    const findings = check(`${ES} Canta «quiero volver» como un ruego.`);
    expect(findings).toContainEqual(expect.objectContaining({ kind: 'lyrics', language: 'es' }));
  });

  it('A-5: una intención del artista no documentada se marca en ambos idiomas', () => {
    expect(kinds(check(`${ES} La escribió para su hija.`))).toEqual(['undocumented-intent']);
    expect(kinds(check(ES, `${EN} He wrote it about his daughter.`))).toEqual([
      'undocumented-intent',
    ]);
    expect(kinds(check(ES, `${EN} It was inspired by a long drive.`))).toEqual([
      'undocumented-intent',
    ]);
  });

  it('A-5: la misma frase respaldada por un hecho de la ficha no se marca', () => {
    const sentence = 'Se inspiró en el disco Disco 1.';
    const es = `${ES} ${sentence}`;
    expect(
      check(es, EN, [
        appreciation('es', ES),
        fact('es', sentence, 'album'),
        appreciation('en', EN),
      ]),
    ).toEqual([]);
  });

  it('afirmar haber escuchado la grabación se marca', () => {
    expect(kinds(check(`${ES} Cuando la escuché por primera vez me quedé quieto.`))).toEqual([
      'listening-claim',
    ]);
    expect(kinds(check(ES, `${EN} When I first heard it, the room went quiet.`))).toEqual([
      'listening-claim',
    ]);
  });

  it('un subjuntivo o una tercera persona no son afirmaciones de escucha', () => {
    expect(check(`${ES} Pide que se la escuche con calma, de noche.`)).toEqual([]);
  });

  it('formato: largo y un solo párrafo, con la validación del motor editorial', () => {
    expect(kinds(check('Corta.'))).toEqual(['format']);
    expect(kinds(check(`${ES}\n${ES}`))).toEqual(['format']);
  });

  it('una afirmación de hecho que no figura en la nota es un aviso', () => {
    const findings = check(ES, EN, [
      appreciation('es', ES),
      fact('es', 'Salió en el disco Disco 1.', 'album'),
      appreciation('en', EN),
    ]);
    expect(findings).toEqual([
      expect.objectContaining({ kind: 'format', language: 'es', severity: 'warn' }),
    ]);
  });
});

describe('respuestas del modelo', () => {
  it('parseDraft valida tipos y normaliza factRef vacío', () => {
    const parsed = parseDraft(draft({ claims: [fact('es', ES, '  ')] }));
    expect(parsed.claims[0]).toEqual({ language: 'es', text: ES, kind: 'fact' });
    expect(() => parseDraft(draft({ confident: 'sí' }))).toThrow(ModelResponseError);
    expect(() =>
      parseDraft(draft({ claims: [{ language: 'fr', text: ES, kind: 'fact' }] })),
    ).toThrow(ModelResponseError);
  });

  it('parseVerification traduce cada tipo a un hallazgo que bloquea', () => {
    const findings = parseVerification({
      unsupported: [
        { language: 'es', excerpt: 'a', kind: 'fact' },
        { language: 'en', excerpt: 'b', kind: 'intent' },
        { language: 'en', excerpt: 'c', kind: 'lyrics' },
        { language: 'es', excerpt: 'd', kind: 'listening' },
      ],
    });
    expect(kinds(findings)).toEqual([
      'listening-claim',
      'lyrics',
      'undocumented-intent',
      'unsupported-fact',
    ]);
    expect(findings.every((f) => f.severity === 'block')).toBe(true);
    expect(() =>
      parseVerification({ unsupported: [{ language: 'es', excerpt: 'x', kind: 'otro' }] }),
    ).toThrow(ModelResponseError);
  });
});
