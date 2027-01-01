import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { loadSocialArtRendererFromDisk } from '../../../src/social/art/resvg-renderer.ts';

const renderer = await loadSocialArtRendererFromDisk({
  wasmPath: 'node_modules/@resvg/resvg-wasm/index_bg.wasm',
  fontsDir: 'assets/social/fonts',
});

/** Ancho y alto del marco SOF de un JPEG. */
function jpegSize(bytes: Uint8Array) {
  for (let i = 2; i < bytes.length - 9;) {
    if (bytes[i] !== 0xff) throw new Error('JPEG mal formado');
    const marker = bytes[i + 1]!;
    const length = (bytes[i + 2]! << 8) | bytes[i + 3]!;
    if (marker >= 0xc0 && marker <= 0xc2) {
      return {
        height: (bytes[i + 5]! << 8) | bytes[i + 6]!,
        width: (bytes[i + 7]! << 8) | bytes[i + 8]!,
      };
    }
    i += 2 + length;
  }
  throw new Error('Sin marco SOF');
}

const song = {
  title: 'Under the Bridge',
  artist: 'Red Hot Chili Peppers',
  album: 'Blood Sugar Sex Magik',
  releaseYear: 1991,
};

describe('renderizador con resvg', () => {
  it('produce un JPEG de 1080 × 1350 que Instagram, Threads y Facebook aceptan', () => {
    const image = renderer.render({ kind: 'daily', date: '2027-01-01', ...song });
    expect(image.contentType).toBe('image/jpeg');
    expect([...image.bytes.slice(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect([...image.bytes.slice(-2)]).toEqual([0xff, 0xd9]);
    expect(jpegSize(image.bytes)).toEqual({ width: 1080, height: 1350 });
    expect(image).toMatchObject({ width: 1080, height: 1350 });
    expect(image.bytes.byteLength).toBeLessThan(8 * 1024 * 1024);
    expect(image.degraded).toBeUndefined();
  });

  it('conserva los nombres CJK en el JPEG', () => {
    const image = renderer.render({
      kind: 'extra',
      date: '2027-03-10',
      ...song,
      title: '真夜中のドア〜stay with me',
      artist: '王菲 · 松原みき · 김광석',
      album: '天空',
    });
    expect(image.degraded).toBeUndefined();
    expect(jpegSize(image.bytes)).toEqual({ width: 1080, height: 1350 });
  });

  it('mide con las fuentes reales: el griego y el cirílico entran en Source Sans', () => {
    const image = renderer.render({
      kind: 'daily',
      date: '2027-02-14',
      ...song,
      artist: 'Кино',
      album: 'Γράμμα',
    });
    expect(image.degraded).toBeUndefined();
  });

  it('pone la tapa del disco en la funda cuando la hay', () => {
    // Tapa sintética: un cuadrado rojo liso.
    const side = 64;
    const data = Buffer.alloc(side * side * 4);
    for (let i = 0; i < data.length; i += 4) data.set([220, 20, 30, 255], i);
    const cover = new Uint8Array(jpeg.encode({ data, width: side, height: side }, 95).data);
    const red = (bytes: Uint8Array) => {
      const { data: pixels } = jpeg.decode(bytes, { useTArray: true });
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i]! > 180 && pixels[i + 1]! < 70 && pixels[i + 2]! < 80) count += 1;
      }
      return count;
    };
    const plain = renderer.render({ kind: 'daily', date: '2027-01-01', ...song });
    const withCover = renderer.render({
      kind: 'daily',
      date: '2027-01-01',
      ...song,
      cover: { bytes: cover, contentType: 'image/jpeg' },
    });
    expect(jpegSize(withCover.bytes)).toEqual({ width: 1080, height: 1350 });
    expect(red(plain.bytes)).toBe(0);
    // La funda mide unos 450 px por lado en el arte final.
    expect(red(withCover.bytes)).toBeGreaterThan(300 * 300);
  });
});
