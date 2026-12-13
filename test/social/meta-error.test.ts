import { describe, expect, it } from 'vitest';
import { classifyMetaError, parseMetaError } from '../../src/social/meta-error.ts';

const body = (error: Record<string, unknown>) => JSON.stringify({ error });

describe('parseMetaError', () => {
  it('lee el formato de error de Graph y de Threads', () => {
    expect(
      parseMetaError(
        body({
          message: 'Invalid OAuth access token',
          type: 'OAuthException',
          code: 190,
          error_subcode: 463,
          is_transient: false,
          fbtrace_id: 'Abc',
        }),
      ),
    ).toEqual({
      code: 190,
      subcode: 463,
      type: 'OAuthException',
      transient: false,
      message: 'Invalid OAuth access token',
    });
  });

  it('devuelve undefined si el cuerpo no es un error de Meta', () => {
    expect(parseMetaError('<html>Bad gateway</html>')).toBeUndefined();
    expect(parseMetaError(JSON.stringify({ ok: true }))).toBeUndefined();
    expect(parseMetaError('')).toBeUndefined();
  });

  it('acota el mensaje para que no crezca en los logs', () => {
    const parsed = parseMetaError(body({ code: 100, message: 'x'.repeat(5_000) }));
    expect(parsed?.message?.length).toBeLessThanOrEqual(200);
  });
});

describe('classifyMetaError', () => {
  it.each([
    [400, 190, undefined, 'AUTH'],
    [400, 102, undefined, 'AUTH'],
    [403, 10, undefined, 'AUTH'],
    [403, 200, undefined, 'AUTH'],
    [403, 299, undefined, 'AUTH'],
    [400, 100, 463, 'AUTH'],
    [400, 4, undefined, 'RATE_LIMIT'],
    [400, 17, undefined, 'RATE_LIMIT'],
    [400, 32, undefined, 'RATE_LIMIT'],
    [400, 341, undefined, 'RATE_LIMIT'],
    [400, 613, undefined, 'RATE_LIMIT'],
    [400, 368, undefined, 'RATE_LIMIT'],
    [500, 1, undefined, 'TRANSIENT'],
    [503, 2, undefined, 'TRANSIENT'],
    [400, 506, undefined, 'DUPLICATE'],
    [400, 100, undefined, 'REJECTED'],
    [400, 24, 4279009, 'REJECTED'],
  ] as const)('HTTP %i, código %i, subcódigo %s → %s', (status, code, subcode, expected) => {
    expect(classifyMetaError(status, { code, ...(subcode !== undefined && { subcode }) })).toBe(
      expected,
    );
  });

  it('respeta is_transient aunque el código no lo sea', () => {
    expect(classifyMetaError(400, { code: 100, transient: true })).toBe('TRANSIENT');
  });

  it('sin cuerpo de Meta decide por el estado HTTP', () => {
    expect(classifyMetaError(429, undefined)).toBe('RATE_LIMIT');
    expect(classifyMetaError(401, undefined)).toBe('AUTH');
    expect(classifyMetaError(502, undefined)).toBe('TRANSIENT');
    expect(classifyMetaError(404, undefined)).toBe('REJECTED');
  });
});
