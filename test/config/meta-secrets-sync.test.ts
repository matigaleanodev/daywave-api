import { describe, expect, it, vi } from 'vitest';
import {
  META_SSM_PARAMETERS,
  SOCIAL_ROTATING_PARAMETERS,
  SSM_PREFIX,
} from '../../infra/delivery.ts';
import type { ParameterStore } from '../../src/config/parameters.ts';
import {
  InvalidSecretsError,
  META_GITHUB_INPUT_NAMES,
  metaParameterNames,
  syncMetaSecrets as syncMetaSecretsCore,
} from '../../src/config/meta-secrets-sync.ts';
import { seedFingerprint } from '../../src/config/spotify-secrets-sync.ts';

const PREFIX = '/tracks365';
const names = metaParameterNames(PREFIX);

function memoryStore(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  const store: ParameterStore = {
    getMany: (requested) =>
      Promise.resolve(
        new Map(requested.flatMap((n) => (values.has(n) ? [[n, values.get(n)!]] : []))),
      ),
    put: (name, value) => {
      writes.push(name);
      values.set(name, value);
      return Promise.resolve();
    },
  };
  return { store, values, writes };
}

function syncMetaSecrets(
  store: ParameterStore,
  prefix: string,
  raw: Parameters<typeof syncMetaSecretsCore>[2],
  options: Partial<Parameters<typeof syncMetaSecretsCore>[3]> = {},
) {
  return syncMetaSecretsCore(store, prefix, raw, {
    putAppId: store.put,
    ...options,
  });
}

const meta = {
  META_APP_ID: '12345',
  META_APP_SECRET: 'app-secret-1',
  META_PAGE_ID: '1234567890',
  META_PAGE_ACCESS_TOKEN: 'EAAG-page-token',
  META_INSTAGRAM_USER_ID: '17841400000000000',
};
const threads = { THREADS_USER_ID: '26000000000000000', THREADS_ACCESS_TOKEN: 'THAA-token-1' };

describe('syncMetaSecrets', () => {
  it('usa exactamente los parámetros que la infraestructura le permite al rol social', () => {
    expect(SSM_PREFIX).toBe(PREFIX);
    const { threadsAccessTokenSeed, metaAppId, ...readByLambda } = names;
    expect(metaAppId).toBe('/tracks365/meta/app-id');
    expect(Object.values(readByLambda).sort()).toEqual([...META_SSM_PARAMETERS].sort());
    expect(SOCIAL_ROTATING_PARAMETERS).toEqual([names.threadsAccessToken]);
    expect(threadsAccessTokenSeed).toBe(`${names.threadsAccessToken}-seed-sha256`);
  });

  it('la primera siembra crea los siete parámetros y la huella del token de Threads', async () => {
    const { store, values } = memoryStore();
    const putAppId = vi.fn(store.put);
    const results = await syncMetaSecrets(store, PREFIX, { ...meta, ...threads }, { putAppId });
    expect(putAppId).toHaveBeenCalledExactlyOnceWith(names.metaAppId, meta.META_APP_ID);
    expect(results.every(({ action }) => action === 'created')).toBe(true);
    expect(results).toHaveLength(7);
    expect(values.get(names.metaPageAccessToken)).toBe(meta.META_PAGE_ACCESS_TOKEN);
    expect(values.get(names.threadsAccessToken)).toBe(threads.THREADS_ACCESS_TOKEN);
    expect(values.get(names.threadsAccessTokenSeed)).toBe(
      seedFingerprint(threads.THREADS_ACCESS_TOKEN),
    );
  });

  it('es idempotente', async () => {
    const { store, writes } = memoryStore();
    await syncMetaSecrets(store, PREFIX, { ...meta, ...threads });
    writes.length = 0;
    const results = await syncMetaSecrets(store, PREFIX, { ...meta, ...threads });
    expect(writes).toEqual([]);
    expect(results.every(({ action }) => action === 'unchanged')).toBe(true);
  });

  it('respeta un token de Threads que la Lambda ya renovó', async () => {
    const { store, values } = memoryStore();
    await syncMetaSecrets(store, PREFIX, { ...meta, ...threads });
    values.set(names.threadsAccessToken, 'THAA-renewed');
    const results = await syncMetaSecrets(store, PREFIX, { ...meta, ...threads });
    expect(values.get(names.threadsAccessToken)).toBe('THAA-renewed');
    expect(results).toContainEqual({ name: names.threadsAccessToken, action: 'kept-rotated' });
  });

  it('aunque se hayan perdido la huella y el historial, la sincronización ordinaria jamás pisa otro token', async () => {
    const { store, values, writes } = memoryStore({
      [names.threadsUserId]: threads.THREADS_USER_ID,
      [names.threadsAccessToken]: 'THAA-renewed',
    });
    const history = vi.fn(async () => []);
    const result = await syncMetaSecrets(store, PREFIX, threads, { tokenHistory: history });
    expect(result).toContainEqual({ name: names.threadsAccessToken, action: 'kept-rotated' });
    expect(values.get(names.threadsAccessToken)).toBe('THAA-renewed');
    expect(writes).toEqual([]);
    expect(history).not.toHaveBeenCalled();
  });

  it('un token nuevo en GitHub (reautorización) reemplaza el renovado', async () => {
    const { store, values } = memoryStore();
    await syncMetaSecrets(store, PREFIX, { ...meta, ...threads });
    values.set(names.threadsAccessToken, 'THAA-renewed');
    await syncMetaSecrets(
      store,
      PREFIX,
      { ...meta, ...threads, THREADS_ACCESS_TOKEN: 'THAA-2' },
      { replaceThreadsAuthorization: true },
    );
    expect(values.get(names.threadsAccessToken)).toBe('THAA-2');
  });

  it('no restaura un token de Threads que ya estuvo guardado', async () => {
    const { store, values } = memoryStore({
      [names.threadsUserId]: threads.THREADS_USER_ID,
      [names.threadsAccessToken]: 'THAA-renewed',
    });
    const results = await syncMetaSecrets(store, PREFIX, threads, {
      replaceThreadsAuthorization: true,
      tokenHistory: () => Promise.resolve([threads.THREADS_ACCESS_TOKEN, 'THAA-renewed']),
    });
    expect(values.get(names.threadsAccessToken)).toBe('THAA-renewed');
    expect(results).toContainEqual({ name: names.threadsAccessToken, action: 'kept-rotated' });
  });

  it('cada grupo es independiente: Meta sin Threads (o al revés) sincroniza solo lo configurado', async () => {
    const onlyMeta = memoryStore();
    const results = await syncMetaSecrets(onlyMeta.store, PREFIX, meta);
    expect(results).toContainEqual({ name: 'threads', action: 'skipped' });
    expect(onlyMeta.writes).not.toContain(names.threadsAccessToken);
    expect(onlyMeta.values.get(names.metaPageId)).toBe(meta.META_PAGE_ID);

    const onlyThreads = memoryStore();
    const other = await syncMetaSecrets(onlyThreads.store, PREFIX, threads);
    expect(other).toContainEqual({ name: 'meta', action: 'skipped' });
    expect(onlyThreads.writes).not.toContain(names.metaPageAccessToken);
  });

  it('un grupo incompleto no escribe nada de ningún grupo y nombra solo los secretos', async () => {
    const { store, writes } = memoryStore();
    const promise = syncMetaSecrets(store, PREFIX, {
      ...threads,
      META_APP_ID: '42',
      META_APP_SECRET: 'x',
      META_PAGE_ID: '1',
      META_PAGE_ACCESS_TOKEN: '  ',
    });
    await expect(promise).rejects.toBeInstanceOf(InvalidSecretsError);
    await expect(promise).rejects.toThrow(/missing: META_INSTAGRAM_USER_ID/);
    await expect(promise).rejects.toThrow(/empty: META_PAGE_ACCESS_TOKEN/);
    await expect(promise).rejects.not.toThrow(/THAA|x'/);
    expect(writes).toEqual([]);
  });

  it('rechaza ids no numéricos y tokens con espacios sin mostrar el valor', async () => {
    const { store, writes } = memoryStore();
    await expect(
      syncMetaSecrets(store, PREFIX, { ...meta, META_PAGE_ID: '@daywave365' }),
    ).rejects.toThrow(/META_PAGE_ID/);
    const bad = syncMetaSecrets(store, PREFIX, { ...threads, THREADS_ACCESS_TOKEN: 'THAA one' });
    await expect(bad).rejects.toThrow(/THREADS_ACCESS_TOKEN/);
    await expect(bad).rejects.not.toThrow(/THAA one/);
    expect(writes).toEqual([]);
  });

  it('distingue sin definir, vacío y formato inválido sin citar valores', async () => {
    const { store, writes } = memoryStore();
    const promise = syncMetaSecrets(store, PREFIX, {
      META_APP_ID: '42',
      META_APP_SECRET: 'sec ret',
      META_PAGE_ID: '@page',
      META_PAGE_ACCESS_TOKEN: '',
      ...threads,
    });
    await expect(promise).rejects.toThrow(
      'Invalid secrets. missing: META_INSTAGRAM_USER_ID. empty: META_PAGE_ACCESS_TOKEN. malformed: META_APP_SECRET (contains whitespace), META_PAGE_ID (not numeric). Nothing was written.',
    );
    expect(writes).toEqual([]);
  });

  it('recorta espacios y saltos de línea pegados con el secreto', async () => {
    const { store, values } = memoryStore();
    await syncMetaSecrets(store, PREFIX, { ...threads, THREADS_ACCESS_TOKEN: ' THAA-token-1\n' });
    expect(values.get(names.threadsAccessToken)).toBe('THAA-token-1');
  });

  it('los nombres de los secretos de GitHub son los documentados', () => {
    expect(Object.values(META_GITHUB_INPUT_NAMES).flat()).toEqual([
      'META_APP_ID',
      'META_APP_SECRET',
      'META_PAGE_ID',
      'META_PAGE_ACCESS_TOKEN',
      'META_INSTAGRAM_USER_ID',
      'THREADS_USER_ID',
      'THREADS_ACCESS_TOKEN',
    ]);
  });
});
