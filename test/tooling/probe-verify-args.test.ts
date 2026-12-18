import { describe, expect, it } from 'vitest';
import { simulateArgs } from '../../scripts/probe-verify-args.ts';

describe('simulateArgs', () => {
  const args = simulateArgs('arn:role', 'ALERT', 'arn:table', '/tmp/policy.json', [
    'dynamodb:PutItem',
  ]);

  it('pasa LeadingKeys y PrincipalArn tras una única opción --context-entries', () => {
    expect(args.filter((arg) => arg === '--context-entries')).toHaveLength(1);
    const at = args.indexOf('--context-entries');
    expect(args.slice(at + 1, at + 3)).toEqual([
      'ContextKeyName=dynamodb:LeadingKeys,ContextKeyValues=ALERT,ContextKeyType=stringList',
      'ContextKeyName=aws:PrincipalArn,ContextKeyValues=arn:role,ContextKeyType=string',
    ]);
  });

  it('conserva fuente, acciones, recurso y resource policy', () => {
    expect(args).toContain('arn:role');
    expect(args).toContain('dynamodb:PutItem');
    expect(args).toContain('arn:table');
    expect(args).toContain('file:///tmp/policy.json');
  });
});
