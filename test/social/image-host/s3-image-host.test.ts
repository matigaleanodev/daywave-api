import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import {
  IMAGE_URL_TTL_SECONDS,
  MAX_IMAGE_BYTES,
  S3SocialImageHost,
} from '../../../src/social/image-host/s3-image-host.ts';

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

function host(
  overrides: { send?: ReturnType<typeof vi.fn>; presign?: ReturnType<typeof vi.fn> } = {},
) {
  const send = overrides.send ?? vi.fn().mockResolvedValue({});
  const presign =
    overrides.presign ??
    vi
      .fn()
      .mockResolvedValue(
        'https://bucket.s3.us-east-1.amazonaws.com/social/x.jpg?X-Amz-Signature=abc',
      );
  return {
    send,
    presign,
    host: new S3SocialImageHost({
      client: { send } as never,
      bucket: 'tracks365-social-123-us-east-1',
      prefix: 'social/',
      presign: presign as never,
    }),
  };
}

describe('S3SocialImageHost (imágenes para Meta)', () => {
  it('sube el JPEG bajo el prefijo, privado y cifrado, y devuelve una URL firmada de una hora', async () => {
    const { send, presign, host: imageHost } = host();
    const result = await imageHost.publish('2027-01-01/instagram.jpg', jpeg, 'image/jpeg');

    expect(send).toHaveBeenCalledTimes(1);
    const put = send.mock.calls[0]![0] as PutObjectCommand;
    expect(put).toBeInstanceOf(PutObjectCommand);
    expect(put.input).toMatchObject({
      Bucket: 'tracks365-social-123-us-east-1',
      Key: 'social/2027-01-01/instagram.jpg',
      ContentType: 'image/jpeg',
      ServerSideEncryption: 'AES256',
    });
    expect(put.input.Body).toBe(jpeg);
    expect(put.input).not.toHaveProperty('ACL');

    const [, command, options] = presign.mock.calls[0]!;
    expect(command.input).toEqual({
      Bucket: 'tracks365-social-123-us-east-1',
      Key: 'social/2027-01-01/instagram.jpg',
    });
    expect(options).toEqual({ expiresIn: IMAGE_URL_TTL_SECONDS });
    expect(IMAGE_URL_TTL_SECONDS).toBe(3600);
    expect(result.url).toMatch(/^https:\/\//);
  });

  it('rechaza claves que salgan del prefijo o tengan caracteres que Meta podría codificar distinto', async () => {
    const { send, host: imageHost } = host();
    for (const key of [
      '../x.jpg',
      '/abs.jpg',
      'a//b.jpg',
      '2027-01-01#ext_a/instagram.jpg',
      'con espacio.jpg',
      'x.png',
      '',
    ]) {
      await expect(imageHost.publish(key, jpeg, 'image/jpeg')).rejects.toThrow(/key/);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('solo acepta JPEG (Instagram no publica otro formato) de hasta 8 MB', async () => {
    const { send, host: imageHost } = host();
    await expect(imageHost.publish('a.jpg', jpeg, 'image/png')).rejects.toThrow(/JPEG/);
    await expect(
      imageHost.publish('a.jpg', new Uint8Array([1, 2, 3]), 'image/jpeg'),
    ).rejects.toThrow(/JPEG/);
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set([0xff, 0xd8, 0xff]);
    await expect(imageHost.publish('a.jpg', big, 'image/jpeg')).rejects.toThrow(/8 MB/);
    expect(send).not.toHaveBeenCalled();
  });

  it('si la subida falla no firma ninguna URL', async () => {
    const { presign, host: imageHost } = host({
      send: vi.fn().mockRejectedValue(new Error('boom')),
    });
    await expect(imageHost.publish('a.jpg', jpeg, 'image/jpeg')).rejects.toThrow('boom');
    expect(presign).not.toHaveBeenCalled();
  });

  it('exige una URL https', async () => {
    const { host: imageHost } = host({
      presign: vi.fn().mockResolvedValue('http://insegura/x.jpg'),
    });
    await expect(imageHost.publish('a.jpg', jpeg, 'image/jpeg')).rejects.toThrow(/https/);
  });

  it('con el firmador real la URL es https, apunta a la clave y vence en una hora (sin red)', async () => {
    const client = new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'example' },
    });
    vi.spyOn(client, 'send').mockResolvedValue({} as never);
    const imageHost = new S3SocialImageHost({
      client,
      bucket: 'tracks365-social-1-us-east-1',
      prefix: 'social',
    });
    const { url } = await imageHost.publish('pre_01/threads.jpg', jpeg, 'image/jpeg');
    const parsed = new URL(url);
    expect(parsed.protocol).toBe('https:');
    expect(parsed.pathname).toContain('social/pre_01/threads.jpg');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('3600');
  });
});
