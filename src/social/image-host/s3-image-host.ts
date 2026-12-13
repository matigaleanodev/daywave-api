import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Instagram y Threads solo publican imágenes desde una URL pública que Meta descarga al crear el
 * contenedor. Las imágenes quedan en un bucket privado (bloqueo público, solo TLS, vencen a los
 * 30 días) y Meta recibe una URL firmada de corta duración: nada queda público de forma permanente.
 */
export interface SocialImageHost {
  publish(objectKey: string, bytes: Uint8Array, contentType: string): Promise<{ url: string }>;
}

/** Suficiente para crear el contenedor y publicar; el contenedor de Instagram dura 24 h. */
export const IMAGE_URL_TTL_SECONDS = 3600;
/** Límite de Instagram para imágenes publicadas por la API. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

// Sin `#`, espacios ni `%`: la clave viaja en la URL firmada y debe coincidir byte a byte.
const KEY_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*\.jpg$/;

type Presign = (
  client: S3Client,
  command: GetObjectCommand,
  options: { expiresIn: number },
) => Promise<string>;

export interface S3SocialImageHostOptions {
  client: S3Client;
  bucket: string;
  /** Prefijo del bucket donde el rol social puede escribir (`social/`). */
  prefix: string;
  /** Solo para tests. */
  presign?: Presign;
}

export class S3SocialImageHost implements SocialImageHost {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly presign: Presign;

  constructor(options: S3SocialImageHostOptions) {
    this.client = options.client;
    this.bucket = options.bucket;
    this.prefix = options.prefix.endsWith('/') ? options.prefix : `${options.prefix}/`;
    this.presign = options.presign ?? getSignedUrl;
  }

  async publish(objectKey: string, bytes: Uint8Array, contentType: string) {
    if (!KEY_PATTERN.test(objectKey) || objectKey.split('/').includes('..')) {
      throw new Error(`Invalid social image key "${objectKey}"`);
    }
    if (contentType !== 'image/jpeg' || !isJpeg(bytes)) {
      throw new Error('Social images must be JPEG');
    }
    if (bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error('Social images must be 8 MB or smaller');
    }
    const key = `${this.prefix}${objectKey}`;
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        ServerSideEncryption: 'AES256',
      }),
    );
    const url = await this.presign(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: IMAGE_URL_TTL_SECONDS },
    );
    if (!url.startsWith('https://')) {
      throw new Error('Signed social image URL must use https');
    }
    return { url };
  }
}

const isJpeg = (bytes: Uint8Array) =>
  bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
