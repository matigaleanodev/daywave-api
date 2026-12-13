import { describe, expect, it } from 'vitest';
import { editorialRequest } from '../../src/admin/editorial-requests.ts';
import { eventsRequest, runEventsCli, type EventsCliValues } from '../../src/admin/events-cli.ts';
import { AdminRequestError } from '../../src/admin/signed-client.ts';
import type { AdminRequest } from '../../src/admin/editorial-requests.ts';

const ID = 'eph_aaaaaaaaaaaaaaaa';
const values = (extra: Partial<EventsCliValues> = {}): EventsCliValues => ({
  write: true,
  reason: 'Comunicado oficial',
  'request-id': 'cli-eph-0001',
  json: false,
  ...extra,
});

describe('CLI de efemérides: pedidos firmados', () => {
  it('list traduce los filtros y show/collection leen sin cuerpo', () => {
    expect(
      eventsRequest(
        ['list'],
        values({
          from: '2027-03-01',
          to: '2027-03-31',
          kind: 'death',
          priority: 'P1',
          status: 'pending',
          artist: 'art_aaaaaaaaaaaa',
          work: 'wrk_aaaaaaaaaaaa',
        }),
      ),
    ).toEqual({
      method: 'GET',
      path: '/events',
      query: {
        from: '2027-03-01',
        to: '2027-03-31',
        kind: 'death',
        priority: 'P1',
        status: 'pending',
        artistId: 'art_aaaaaaaaaaaa',
        workId: 'wrk_aaaaaaaaaaaa',
      },
    });
    expect(eventsRequest(['list'], values())).toEqual({
      method: 'GET',
      path: '/events',
      query: {},
    });
    expect(eventsRequest(['show', ID], values())).toEqual({
      method: 'GET',
      path: `/events/${ID}`,
      query: {},
    });
    expect(eventsRequest(['collection'], values())).toEqual({
      method: 'GET',
      path: '/events/collection',
      query: {},
    });
    expect(
      eventsRequest(['reservations'], values({ from: '2027-03-01', to: '2027-03-31' })),
    ).toEqual({
      method: 'GET',
      path: '/reservations',
      query: { from: '2027-03-01', to: '2027-03-31' },
    });
  });

  it('add arma el alta manual con sujeto, fecha, prioridad por año y fuentes', () => {
    expect(
      eventsRequest(
        ['add'],
        values({
          kind: 'death',
          label: 'Fallecimiento',
          artist: 'art_aaaaaaaaaaaa',
          month: '3',
          day: '10',
          year: '2027',
          priority: 'P0',
          'priority-year': '2027',
          artists: 'art_aaaaaaaaaaaa,art_bbbbbbbbbbbb',
          works: 'wrk_aaaaaaaaaaaa',
          source: [
            'official:https://example.org/comunicado;Sello',
            'press:https://diario.example/n',
          ],
          mourning: 'yes',
        }),
      ),
    ).toEqual({
      method: 'POST',
      path: '/events',
      body: {
        requestId: 'cli-eph-0001',
        dryRun: false,
        reason: 'Comunicado oficial',
        kind: 'death',
        label: 'Fallecimiento',
        artistId: 'art_aaaaaaaaaaaa',
        month: 3,
        day: 10,
        year: 2027,
        precision: 'day',
        recurrence: 'annual',
        priority: { level: 'P0', year: 2027 },
        artistIds: ['art_aaaaaaaaaaaa', 'art_bbbbbbbbbbbb'],
        workIds: ['wrk_aaaaaaaaaaaa'],
        sources: [
          { provider: 'official', reference: 'https://example.org/comunicado', publisher: 'Sello' },
          { provider: 'press', reference: 'https://diario.example/n' },
        ],
        mourning: true,
      },
    });
  });

  it('add deduce la precisión de lo que se indica y nunca inventa el día', () => {
    const base = values({
      kind: 'argentine-date',
      label: 'Día Nacional del Rock',
      slug: 'dia-nacional-del-rock',
      source: ['reference:https://example.org/ley'],
    });
    const month = eventsRequest(['add'], { ...base, month: '5' }).body;
    expect(month).toMatchObject({ month: 5, precision: 'month' });
    expect(month).not.toHaveProperty('day');
    expect(eventsRequest(['add'], { ...base, year: '1971' }).body).toMatchObject({
      year: 1971,
      precision: 'year',
    });
    expect(
      eventsRequest(['add'], { ...base, month: '5', day: '22', recurrence: 'once', year: '2027' })
        .body,
    ).toMatchObject({ slug: 'dia-nacional-del-rock', recurrence: 'once', precision: 'day' });
  });

  it('sin --write es ensayo; sin motivo, tipo, etiqueta o fuente no arma nada', () => {
    const add = values({
      kind: 'death',
      label: 'x',
      artist: 'art_aaaaaaaaaaaa',
      month: '3',
      day: '10',
      source: ['official:https://example.org/a'],
    });
    expect(eventsRequest(['add'], { ...add, write: false }).body).toMatchObject({ dryRun: true });
    const missing: [Partial<EventsCliValues>, RegExp][] = [
      [{ reason: undefined }, /--reason/],
      [{ kind: undefined }, /--kind/],
      [{ label: undefined }, /--label/],
      [{ source: undefined }, /--source/],
      [{ source: ['https://example.org/a'] }, /--source/],
      [{ month: undefined, day: undefined }, /--month|--year/],
      [{ day: 'diez' }, /--day/],
      [{ priority: 'P1' }, /--priority-year/],
      [{ mourning: 'quizás' }, /--mourning/],
    ];
    for (const [extra, message] of missing) {
      expect(() => eventsRequest(['add'], { ...add, ...extra }), String(message)).toThrow(message);
    }
  });

  it('edit manda solo lo que cambia, con versión esperada; las fuentes se agregan', () => {
    expect(
      eventsRequest(
        ['edit', ID],
        values({
          'expected-version': '4',
          label: 'Nuevo nombre',
          month: '3',
          day: '11',
          year: '1997',
          source: ['wikidata:Q123'],
          mourning: 'no',
        }),
      ),
    ).toEqual({
      method: 'PATCH',
      path: `/events/${ID}`,
      body: {
        requestId: 'cli-eph-0001',
        dryRun: false,
        reason: 'Comunicado oficial',
        expectedVersion: 4,
        label: 'Nuevo nombre',
        date: { month: 3, day: 11, year: 1997, precision: 'day' },
        addSources: [{ provider: 'wikidata', reference: 'Q123' }],
        mourning: false,
      },
    });
    expect(() => eventsRequest(['edit', ID], values({ label: 'x' }))).toThrow(/--expected-version/);
    expect(() => eventsRequest(['edit', ID], values({ 'expected-version': '4' }))).toThrow(
      /nada que cambiar/,
    );
    expect(
      eventsRequest(
        ['edit', ID],
        values({ 'expected-version': '4', priority: 'P1', 'priority-year': '2027' }),
      ).body,
    ).toMatchObject({ priority: { level: 'P1', year: 2027 } });
    expect(() =>
      eventsRequest(
        ['edit', ID],
        values({ 'expected-version': '4', priority: 'P1', 'priority-year': '2027', label: 'x' }),
      ),
    ).toThrow(/sola/);
  });

  it('verify, reject, reopen y reverify exigen motivo y versión', () => {
    const decided = values({ 'expected-version': '2' });
    expect(eventsRequest(['verify', ID], decided)).toEqual({
      method: 'POST',
      path: `/events/${ID}/verify`,
      body: {
        requestId: 'cli-eph-0001',
        dryRun: false,
        reason: 'Comunicado oficial',
        expectedVersion: 2,
      },
    });
    for (const action of ['verify', 'reject', 'reopen', 'reverify']) {
      expect(eventsRequest([action, ID], decided)).toMatchObject({
        method: 'POST',
        path: `/events/${ID}/${action}`,
        body: { expectedVersion: 2, reason: 'Comunicado oficial' },
      });
      expect(() => eventsRequest([action, ID], { ...decided, reason: undefined })).toThrow(
        /--reason/,
      );
    }
    expect(() => eventsRequest(['verify', 'eph_mal'], decided)).toThrow(/efeméride/);
    expect(() => eventsRequest(['verify'], decided)).toThrow(/efeméride/);
  });

  it('reserve y release reservan o liberan una fecha con la versión del día', () => {
    expect(
      eventsRequest(['reserve', '2027-03-10'], values({ ephemeris: ID, 'expected-version': '0' })),
    ).toEqual({
      method: 'PUT',
      path: '/days/2027-03-10/reservation',
      body: {
        requestId: 'cli-eph-0001',
        dryRun: false,
        reason: 'Comunicado oficial',
        ephemerisId: ID,
        expectedVersion: 0,
      },
    });
    expect(
      eventsRequest(['release', '2027-03-10'], values({ 'expected-version': '1', ephemeris: ID })),
    ).toEqual({
      method: 'DELETE',
      path: '/days/2027-03-10/reservation',
      body: {
        requestId: 'cli-eph-0001',
        dryRun: false,
        reason: 'Comunicado oficial',
        expectedVersion: 1,
        expectedEphemerisId: ID,
      },
    });
    expect(() =>
      eventsRequest(['reserve', '2027-03-10'], values({ 'expected-version': '0' })),
    ).toThrow(/--ephemeris/);
    expect(() =>
      eventsRequest(['reserve', '10/03/2027'], values({ ephemeris: ID, 'expected-version': '0' })),
    ).toThrow(/fecha/);
  });

  it('la asignación editorial pasa la efeméride de una excepción E-1/E-2', () => {
    const request = editorialRequest(['assign', '2027-03-10', 'ent_1'], {
      write: true,
      reason: 'Aniversario',
      'request-id': 'cli-asg-0001',
      'expected-version': '0',
      exception: 'E-1',
      'exception-reason': 'Aniversario redondo',
      ephemeris: ID,
    } as Parameters<typeof editorialRequest>[1]);
    expect(request.body?.exception).toEqual({
      kind: 'E-1',
      reason: 'Aniversario redondo',
      ephemerisId: ID,
    });
  });

  it('la asignación sin excepción envía la efeméride de la reserva', () => {
    const request = editorialRequest(['assign', '2027-03-10', 'ent_1'], {
      write: true,
      reason: 'Reserva',
      'request-id': 'cli-asg-0002',
      'expected-version': '0',
      ephemeris: ID,
    } as Parameters<typeof editorialRequest>[1]);
    expect(request.body?.ephemerisId).toBe(ID);
    expect(request.body?.exception).toBeUndefined();
  });
});

describe('CLI de efemérides: ejecución', () => {
  const run = async (argv: string[], respond: (request: AdminRequest) => Promise<unknown>) => {
    const lines: string[] = [];
    const requests: AdminRequest[] = [];
    const code = await runEventsCli(argv, {
      env: { AWS_PROFILE: 'mati' },
      log: (line) => lines.push(line),
      remote: (request) => {
        requests.push(request);
        return respond(request);
      },
    });
    return { code, lines, requests };
  };

  it('help muestra el uso; una orden desconocida o sin perfil falla sin llamar a la API', async () => {
    const help = await run(['help'], () => Promise.resolve({}));
    expect(help.code).toBe(0);
    expect(help.lines.join('\n')).toMatch(/node scripts\/events\.ts/);
    expect((await run(['collect'], () => Promise.resolve({}))).code).toBe(1);
    const lines: string[] = [];
    const code = await runEventsCli(['list'], {
      env: {},
      log: (line) => lines.push(line),
      remote: () => Promise.reject(new Error('no debería llamar')),
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/AWS_PROFILE/);
  });

  it('imprime la respuesta de la API y traduce los errores a códigos de salida', async () => {
    const ok = await run(['show', ID], () => Promise.resolve({ data: { id: ID } }));
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.lines.join('\n'))).toEqual({ data: { id: ID } });
    const fail = (status: number, code: string) => () =>
      Promise.reject(new AdminRequestError(status, { error: { code, message: 'x' } }));
    const decide = ['verify', ID, '--reason=x', '--expected-version=1'];
    expect((await run(decide, fail(409, 'VERSION_CONFLICT'))).code).toBe(3);
    expect((await run(decide, fail(422, 'RULE_VIOLATION'))).code).toBe(2);
    expect((await run(decide, fail(404, 'NOT_FOUND'))).code).toBe(1);
    expect((await run(['verify', ID, '--expected-version=1'], fail(500, 'X'))).requests).toEqual(
      [],
    );
  });
});
