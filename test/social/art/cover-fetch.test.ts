import { describe, expect, it, vi } from 'vitest';
import {
  createEditionCoverFetcher,
  editionArtUrl,
  MAX_COVER_BYTES,
} from '../../../src/social/art/cover-fetch.ts';
import { socialEdition } from '../../support/social.ts';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

function fetcherReturning(response: Response) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => response);
  return {
    fetch,
    cover: createEditionCoverFetcher({
      origin: 'https://daywave.test',
      fetch: fetch as unknown as typeof globalThis.fetch,
    }),
  };
}

describe('editionArtUrl', () => {
  it('arma la ruta de la tarjeta de la ordinaria y de la extraordinaria', () => {
    expect(editionArtUrl('https://daywave.test', '2027-01-02')).toBe(
      'https://daywave.test/art/2027-01-02',
    );
    expect(editionArtUrl('https://daywave.test', '2027-01-05#ext_aaaaaaaaaaaa')).toBe(
      'https://daywave.test/art/extras/2027-01-05/ext_aaaaaaaaaaaa',
    );
  });
});

describe('createEditionCoverFetcher', () => {
  it('devuelve la tapa JPEG o PNG que sirve el sitio, sin seguir redirecciones', async () => {
    const { fetch, cover } = fetcherReturning(
      new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } }),
    );
    await expect(cover(socialEdition())).resolves.toEqual({
      bytes: JPEG,
      contentType: 'image/jpeg',
    });
    expect(fetch.mock.calls[0]![0]).toBe('https://daywave.test/art/2027-01-02');
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
    const png = fetcherReturning(new Response(PNG, { headers: { 'content-type': 'image/png' } }));
    await expect(png.cover(socialEdition())).resolves.toEqual({
      bytes: PNG,
      contentType: 'image/png',
    });
  });

  it('la redirección a la tarjeta genérica, un error o un cuerpo raro dejan la funda propia', async () => {
    const cases = [
      new Response(null, { status: 302, headers: { location: 'https://daywave.test/x.png' } }),
      new Response('no', { status: 503 }),
      new Response(JPEG, { headers: { 'content-type': 'image/gif' } }),
      new Response(PNG, { headers: { 'content-type': 'image/jpeg' } }),
      new Response(new Uint8Array(0), { headers: { 'content-type': 'image/jpeg' } }),
      new Response(new Uint8Array(MAX_COVER_BYTES + 1).fill(0xff), {
        headers: { 'content-type': 'image/jpeg' },
      }),
    ];
    for (const response of cases) {
      await expect(fetcherReturning(response).cover(socialEdition())).resolves.toBeNull();
    }
    const failing = createEditionCoverFetcher({
      origin: 'https://daywave.test',
      fetch: (() => Promise.reject(new TypeError('red'))) as typeof globalThis.fetch,
    });
    await expect(failing(socialEdition())).resolves.toBeNull();
  });

  it('una prueba de prelanzamiento no pide tapa', async () => {
    const { fetch, cover } = fetcherReturning(new Response(JPEG));
    await expect(cover(socialEdition({ kind: 'prelaunch' }))).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
