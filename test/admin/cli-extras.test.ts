import { describe, expect, it, vi } from 'vitest';
import { editorialRequest } from '../../src/admin/editorial-requests.ts';
import { runEditorialCli } from '../../src/editorial/cli.ts';

const values = (extra: Record<string, unknown>) =>
  ({ write: true, reason: 'Aniversario', 'request-id': 'cli-extra-0001', ...extra }) as Parameters<
    typeof editorialRequest
  >[1];

const ADD = {
  work: 'wrk_1',
  'publish-at': '2027-03-10T15:00:00Z',
  'notes-es': 'Nota en español',
  'notes-en': 'Note in English',
};

describe('CLI protegida: extraordinarias', () => {
  it('extra-add arma el pedido firmado con motivo, idempotencia y notas ES/EN', () => {
    expect(
      editorialRequest(
        ['extra-add', '2027-03-10', undefined],
        values({
          ...ADD,
          recording: 'rec_1',
          ephemeris: 'eph_1',
          exception: 'E-3',
          'exception-reason': 'Decisión de Mati',
          evidence: 'nota',
          accept: 'D-3-review,LOW-CONFIDENCE',
        }),
      ),
    ).toEqual({
      method: 'POST',
      path: '/extras',
      body: {
        requestId: 'cli-extra-0001',
        dryRun: false,
        reason: 'Aniversario',
        date: '2027-03-10',
        publishAt: '2027-03-10T15:00:00Z',
        workId: 'wrk_1',
        recordingId: 'rec_1',
        notes: { es: 'Nota en español', en: 'Note in English' },
        ephemerisId: 'eph_1',
        exception: { kind: 'E-3', reason: 'Decisión de Mati', evidence: 'nota' },
        accept: ['D-3-review', 'LOW-CONFIDENCE'],
      },
    });
  });

  it('sin --write es dry-run; sin motivo, fecha, obra, instante o notas no arma nada', () => {
    expect(
      editorialRequest(['extra-add', '2027-03-10', undefined], values({ ...ADD, write: false }))
        .body,
    ).toMatchObject({ dryRun: true });
    const missing: [Record<string, unknown>, RegExp][] = [
      [{ ...ADD, reason: undefined }, /--reason/],
      [{ ...ADD, work: undefined }, /--work/],
      [{ ...ADD, 'publish-at': undefined }, /--publish-at/],
      [{ ...ADD, 'notes-es': undefined }, /--notes-es/],
      [{ ...ADD, 'notes-en': undefined }, /--notes-en/],
    ];
    for (const [input, message] of missing) {
      expect(() => editorialRequest(['extra-add', '2027-03-10', undefined], values(input))).toThrow(
        message,
      );
    }
    expect(() => editorialRequest(['extra-add', undefined, undefined], values(ADD))).toThrow(
      /fecha/,
    );
  });

  it('extras y extra leen la vista protegida', () => {
    expect(editorialRequest(['extras', undefined, undefined], values({ year: '2027' }))).toEqual({
      method: 'GET',
      path: '/extras',
      query: { year: '2027' },
    });
    expect(
      editorialRequest(
        ['extras', undefined, undefined],
        values({ from: '2027-03-01', to: '2027-03-31' }),
      ),
    ).toEqual({ method: 'GET', path: '/extras', query: { from: '2027-03-01', to: '2027-03-31' } });
    expect(editorialRequest(['extra', '2027-03-10', 'ext_aaaaaaaaaaaa'], values({}))).toEqual({
      method: 'GET',
      path: '/extras/2027-03-10/ext_aaaaaaaaaaaa',
      query: {},
    });
    expect(() => editorialRequest(['extra', '2027-03-10', 'a/b'], values({}))).toThrow();
  });

  it('extra-add va siempre por la API firmada', async () => {
    const remote = vi.fn(async () => ({
      data: { id: 'ext_aaaaaaaaaaaa' },
      evaluation: null,
      eventId: 'e',
    }));
    const backend = vi.fn();
    const status = await runEditorialCli(
      [
        'extra-add',
        '2027-03-10',
        '--work=wrk_1',
        '--publish-at=2027-03-10T15:00:00Z',
        '--notes-es=Nota',
        '--notes-en=Note',
        '--ephemeris=eph_1',
        '--reason=Aniversario',
        '--request-id=cli-extra-0002',
        '--json',
      ],
      { env: { AWS_PROFILE: 'operator' }, log: vi.fn(), backend, remote } as Parameters<
        typeof runEditorialCli
      >[1],
    );
    expect(status).toBe(0);
    expect(backend).not.toHaveBeenCalled();
    expect(remote).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: '/extras',
        body: expect.objectContaining({ dryRun: true, ephemerisId: 'eph_1' }),
      }),
    );
  });
});
