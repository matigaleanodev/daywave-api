import { describe, expect, it } from 'vitest';
import {
  MAX_DIAGNOSTIC_MESSAGE,
  sanitizeProviderText,
  toProviderDiagnostic,
} from '../../src/social/provider-diagnostic.ts';

const TOKEN = `EAAB${'x1Y2z3'.repeat(12)}`;
const SIGNED =
  'https://tracks365-social.s3.amazonaws.com/social/pre_a.jpg?X-Amz-Signature=abcdef0123456789&X-Amz-Credential=AKIAXYZ';

describe('diagnóstico del proveedor', () => {
  it.each([
    [`Invalid OAuth access token ${TOKEN}`, TOKEN],
    [`Could not fetch ${SIGNED}`, 'X-Amz-Signature'],
    ['Bearer abc.def-ghi failed', 'abc.def-ghi'],
    ['bad access_token=SECRETVALUE1 here', 'SECRETVALUE1'],
    ['Object with ID 1234567890123 does not exist', '1234567890123'],
    [`opaque ${'a1'.repeat(20)} string`, 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'],
  ])('sanitiza %s', (input, leaked) => {
    const output = sanitizeProviderText(input);
    expect(output).not.toContain(leaked);
    expect(output.length).toBeGreaterThan(0);
  });

  it('conserva el mensaje útil, acota y quita caracteres de control', () => {
    expect(sanitizeProviderText('(#200) Requires pages_manage_posts permission\n')).toBe(
      '(#200) Requires pages_manage_posts permission',
    );
    expect(sanitizeProviderText('x '.repeat(400))).toHaveLength(MAX_DIAGNOSTIC_MESSAGE);
  });

  it('arma el diagnóstico con código, subcódigo, tipo y mensaje, y omite lo inválido', () => {
    expect(
      toProviderDiagnostic({
        operation: 'POST {id}/photos',
        code: 200,
        subcode: 1815,
        type: 'OAuthException',
        message: `(#200) denied ${TOKEN}`,
        fbtraceId: 'AbCdEf123456',
      }),
    ).toEqual({
      operation: 'POST {id}/photos',
      code: 200,
      subcode: 1815,
      type: 'OAuthException',
      message: '(#200) denied [redacted]',
      fbtraceId: 'AbCdEf123456',
    });
    expect(toProviderDiagnostic({ code: 'x', fbtraceId: TOKEN, message: '  ' })).toBeUndefined();
  });
});
