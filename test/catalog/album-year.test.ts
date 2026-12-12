import { describe, expect, it } from 'vitest';
import { originalAlbumAndYear, recordingTypeOf } from '../../src/catalog/album-year.ts';
import { versionKindOfTitle } from '../../src/shared/text.ts';
import { recording, release } from '../support/catalog-fakes.ts';

const of = (...releases: ReturnType<typeof release>[]) => [recording('m1', 'Canción', releases)];

describe('álbum y año originales', () => {
  it('I-4: no toma la banda de sonido posterior', () => {
    const result = originalAlbumAndYear(
      of(
        release('Original', '1984-10-01'),
        release('Película', '2016-01-01', { secondaryTypes: ['Soundtrack'] }),
      ),
    );
    expect(result).toMatchObject({ album: 'Original', year: 1984, cases: [] });
  });

  it('I-5: una fecha de reedición en otra grabación no cambia el original', () => {
    const result = originalAlbumAndYear([
      recording('m1', 'Canción', [release('Reedición 1976', '1976-01-01')]),
      recording('m2', 'Canción', [release('Original 1975', '1975-11-01')]),
    ]);
    expect(result).toMatchObject({ album: 'Original 1975', year: 1975 });
  });

  it('I-6: la banda de sonido vale cuando es el lanzamiento original', () => {
    const result = originalAlbumAndYear(
      of(release('Música de la película', '2010-07-01', { secondaryTypes: ['Soundtrack'] })),
    );
    expect(result).toMatchObject({ album: 'Música de la película', year: 2010 });
  });

  it('I-7: descarta recopilatorios, aunque sean anteriores o de otros', () => {
    const result = originalAlbumAndYear(
      of(
        release('Grandes Éxitos', '1970-01-01', { secondaryTypes: ['Compilation'] }),
        release('Varios', '1960-01-01', { ownArtist: false }),
        release('Pirata', '1960-01-01', { official: false }),
        release('Disco', '1975-01-01'),
      ),
    );
    expect(result).toMatchObject({ album: 'Disco', year: 1975 });
  });

  it('I-10: sin lanzamiento válido queda vacío y pendiente', () => {
    const result = originalAlbumAndYear(
      of(release('Recopilación', '1999', { secondaryTypes: ['Compilation'] })),
    );
    expect(result.album).toBeUndefined();
    expect(result.year).toBeUndefined();
    expect(result.cases).toEqual([expect.objectContaining({ field: 'album', kind: 'missing' })]);
  });

  it('I-12: un vivo elegido como versión conserva el lanzamiento en vivo', () => {
    const live = recording(
      'm1',
      'Canción',
      [release('En Concierto', '1994', { secondaryTypes: ['Live'] })],
      { disambiguation: 'live, 1993' },
    );
    expect(recordingTypeOf(live)).toBe('live');
    expect(originalAlbumAndYear([live], 'live')).toMatchObject({
      album: 'En Concierto',
      year: 1994,
    });
    const studio = recording('m2', 'Canción', [release('Estudio', '1991')]);
    expect(originalAlbumAndYear([live, studio], 'live').album).toBe('En Concierto');
    expect(originalAlbumAndYear([live]).album).toBeUndefined();
  });

  it('el single cuenta para el año y el álbum se muestra si salió en 24 meses', () => {
    const single = release('Canción', '1984-12-01', { primaryType: 'Single' });
    expect(originalAlbumAndYear(of(single, release('Disco', '1985-06-01')))).toMatchObject({
      album: 'Disco',
      year: 1984,
    });
    expect(originalAlbumAndYear(of(single, release('Tardío', '1988-01-01')))).toMatchObject({
      album: 'Canción',
      year: 1984,
    });
  });

  it('empate o fecha incompleta que puede cambiar el resultado: revisión', () => {
    const tie = originalAlbumAndYear(of(release('Uno', '1980-03-01'), release('Dos', '1980')));
    expect(tie.album).toBeUndefined();
    expect(tie.year).toBe(1980);
    expect(tie.cases).toEqual([expect.objectContaining({ kind: 'ambiguous' })]);
  });

  it('las marcas de versión se miran en los sufijos, no en el título', () => {
    expect(versionKindOfTitle('Live and Let Die')).toBeUndefined();
    expect(versionKindOfTitle('Canción (Remastered 2011)')).toBeUndefined();
    expect(versionKindOfTitle('Canción (live at Wembley)')).toBe('live');
    expect(versionKindOfTitle('Canción - Club Mix')).toBe('remix');
    expect(versionKindOfTitle("Canción (Taylor's Version)")).toBe('alternate');
  });
});
