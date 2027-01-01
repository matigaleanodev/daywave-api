import { describe, expect, it, vi } from 'vitest';
import type { SocialArtInput, SocialArtRenderer } from '../../src/social/art/types.ts';
import { createSocialComposer, socialImageKey } from '../../src/social/composer.ts';
import { socialEdition } from '../support/social.ts';

function fakeRenderer() {
  const inputs: SocialArtInput[] = [];
  const renderer: SocialArtRenderer = {
    render(input) {
      inputs.push(input);
      return {
        bytes: new Uint8Array([0xff, 0xd8]),
        contentType: 'image/jpeg',
        width: 1080,
        height: 1350,
      };
    },
  };
  return { inputs, renderer };
}

function fakeHost() {
  const uploads: { key: string; contentType: string }[] = [];
  return {
    uploads,
    publish: vi.fn(async (key: string, _bytes: Uint8Array, contentType: string) => {
      uploads.push({ key, contentType });
      return { url: `https://images.test/${key}` };
    }),
  };
}

describe('socialImageKey', () => {
  it('arma una ruta por edición sin caracteres especiales', () => {
    expect(socialImageKey('2027-01-02')).toBe('2027-01-02.jpg');
    expect(socialImageKey('2027-01-05#ext_tribute')).toBe('2027-01-05/ext_tribute.jpg');
    expect(socialImageKey('pre_format-check')).toBe('pre_format-check.jpg');
  });
});

describe('createSocialComposer', () => {
  it('une el texto del canal, la imagen propia y el texto alternativo', async () => {
    const { renderer, inputs } = fakeRenderer();
    const host = fakeHost();
    const composer = createSocialComposer({ renderer: async () => renderer, host });
    const edition = socialEdition();

    const result = await composer.compose(edition, 'instagram');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.post.text).toContain(edition.permalink);
    expect(result.post.text).toContain('Daily edition 002');
    expect(result.post.image).toEqual({
      url: expect.stringMatching(/^https:\/\/images\.test\/2027-01-02-[a-f0-9]{64}\.jpg$/),
      alt: expect.stringContaining('Daywave daily edition 002'),
    });
    expect(inputs).toEqual([expect.objectContaining({ kind: 'daily', date: '2027-01-02' })]);
    expect(host.uploads).toEqual([
      { key: expect.stringMatching(/^2027-01-02-[a-f0-9]{64}\.jpg$/), contentType: 'image/jpeg' },
    ]);
  });

  it('renderiza y sube la imagen una sola vez para los tres canales de una edición', async () => {
    const { renderer, inputs } = fakeRenderer();
    const host = fakeHost();
    const load = vi.fn(async () => renderer);
    const composer = createSocialComposer({ renderer: load, host });
    const edition = socialEdition();

    await Promise.all([
      composer.compose(edition, 'instagram'),
      composer.compose(edition, 'threads'),
      composer.compose(edition, 'facebook'),
    ]);

    expect(load).toHaveBeenCalledTimes(1);
    expect(inputs).toHaveLength(1);
    expect(host.publish).toHaveBeenCalledTimes(1);
  });

  it('si el texto no se puede armar no renderiza ni sube nada', async () => {
    const { renderer, inputs } = fakeRenderer();
    const host = fakeHost();
    const composer = createSocialComposer({ renderer: async () => renderer, host });

    const result = await composer.compose(socialEdition({ note: ' ' }), 'threads');

    expect(result).toEqual({ ok: false, reason: 'INCOMPLETE_TRACK' });
    expect(inputs).toEqual([]);
    expect(host.publish).not.toHaveBeenCalled();
  });

  it('un enlace que no es de la web de Daywave se rechaza como problema de composición', async () => {
    const composer = createSocialComposer({
      renderer: async () => fakeRenderer().renderer,
      host: fakeHost(),
    });

    const result = await composer.compose(
      socialEdition({ permalink: 'https://example.com/x' }),
      'facebook',
    );

    expect(result).toEqual({ ok: false, reason: 'INVALID_PERMALINK' });
  });

  it('si la subida falla, el próximo intento la repite', async () => {
    const { renderer } = fakeRenderer();
    const host = fakeHost();
    host.publish.mockRejectedValueOnce(new Error('S3 down'));
    const composer = createSocialComposer({ renderer: async () => renderer, host });

    await expect(composer.compose(socialEdition(), 'instagram')).rejects.toThrow('S3 down');
    await expect(composer.compose(socialEdition(), 'instagram')).resolves.toMatchObject({
      ok: true,
    });
  });

  it('pasa la tapa del disco al arte y, si falla, compone con la funda propia', async () => {
    const cover = { bytes: new Uint8Array([0xff, 0xd8, 0xff]), contentType: 'image/jpeg' as const };
    const withCover = fakeRenderer();
    const composer = createSocialComposer({
      renderer: async () => withCover.renderer,
      host: fakeHost(),
      cover: async () => cover,
    });
    expect((await composer.compose(socialEdition(), 'instagram')).ok).toBe(true);
    expect(withCover.inputs).toEqual([expect.objectContaining({ kind: 'daily', cover })]);

    const failing = fakeRenderer();
    const fallback = createSocialComposer({
      renderer: async () => failing.renderer,
      host: fakeHost(),
      cover: () => Promise.reject(new Error('sin red')),
    });
    expect((await fallback.compose(socialEdition(), 'instagram')).ok).toBe(true);
    expect(failing.inputs).toHaveLength(1);
    expect(failing.inputs[0]).not.toHaveProperty('cover');
  });
});
