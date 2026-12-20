import { describe, expect, it } from 'vitest';
import { checkPlaybackReadiness } from '../../src/editorial/playback-readiness.ts';
import { work, world } from '../support/editorial.ts';
import {
  ambiguous,
  available,
  expectNoSpotify,
  fakeResolver,
  notFound,
} from './support/playback.ts';

describe('verify-playback: preparación de la reproducción sin IDs', () => {
  it('informa un veredicto propio por fecha y por respaldo, sin datos del proveedor', async () => {
    const w = world([work(1), work(2), work(3)]);
    const first = await w.approved(1);
    const second = await w.approved(2);
    const reserve = await w.approved(3);
    await w.service.assign('2027-01-01', first);
    await w.service.assign('2027-01-02', second);
    await w.store.transact([
      {
        type: 'put',
        item: { pk: 'BANK', date: 'current', version: 1, data: { entryIds: [reserve] } },
      },
    ]);
    const resolver = fakeResolver({
      byTitle: { 'Tema 1': available(1), 'Tema 2': ambiguous, 'Tema 3': notFound },
    });
    const rows = await checkPlaybackReadiness({
      store: w.store,
      catalog: w.catalog,
      resolver,
      from: '2027-01-01',
      days: 3,
    });
    expect(rows).toEqual([
      { key: '2027-01-01', verdict: 'available', recordingId: 'rec_1' },
      {
        key: '2027-01-02',
        verdict: 'ambiguous',
        recordingId: 'rec_2',
        reasons: ['title-mismatch'],
      },
      { key: '2027-01-03', verdict: 'sin-edicion' },
      { key: 'respaldo 1', verdict: 'unavailable', recordingId: 'rec_3' },
    ]);
    expectNoSpotify(rows);
  });

  it('una grabación sin identificación propia no se consulta', async () => {
    const w = world([work(1)]);
    const id = await w.approved(1, { link: false });
    await w.service.assign('2027-01-01', id).catch(() => undefined);
    const resolver = fakeResolver();
    const rows = await checkPlaybackReadiness({
      store: w.store,
      catalog: w.catalog,
      resolver,
      from: '2027-01-01',
      days: 1,
    });
    expect(rows[0]?.verdict).toMatch(/sin-identificacion|sin-edicion/);
    expect(resolver.calls).toHaveLength(0);
  });
});
