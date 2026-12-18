import { describe, expect, it } from 'vitest';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createDynamoDistributionStore } from '../../src/social/dynamo-store.ts';

const ref = { scope: 'prelaunch', key: 'pre_abc', channel: 'facebook' } as const;

function recorder() {
  const inputs: Record<string, unknown>[] = [];
  const client = {
    send: async (command: { input: Record<string, unknown> }) => {
      inputs.push(command.input);
      return {};
    },
  } as unknown as DynamoDBDocumentClient;
  return { inputs, store: createDynamoDistributionStore(client, 'table') };
}

describe('registro DIST en DynamoDB: diagnóstico del proveedor', () => {
  it('guarda el diagnóstico al cerrar y lo borra al reservar un reintento', async () => {
    const { inputs, store } = recorder();
    const diagnostic = { code: 200, subcode: 1815, message: 'denied' };
    await store.finish(
      ref,
      { status: 'POSTING', attemptId: 'a', updatedAt: 't0' },
      { status: 'RETRYABLE', updatedAt: 't1', reason: 'AUTH', httpStatus: 403, diagnostic },
    );
    expect(inputs[0]).toMatchObject({
      UpdateExpression: expect.stringContaining('#diagnostic = :diagnostic'),
      ExpressionAttributeValues: expect.objectContaining({ ':diagnostic': diagnostic }),
    });

    await store.reserve(ref, 'b', 't2');
    expect(inputs[1]).toMatchObject({
      UpdateExpression: expect.stringMatching(/REMOVE [^A]*diagnostic/),
    });
  });

  it('un cierre sin diagnóstico lo elimina del ítem', async () => {
    const { inputs, store } = recorder();
    await store.finish(
      ref,
      { status: 'POSTING', attemptId: 'a', updatedAt: 't0' },
      { status: 'POSTED', updatedAt: 't1', postId: '1' },
    );
    expect(inputs[0]).toMatchObject({
      UpdateExpression: expect.stringMatching(/REMOVE .*#diagnostic/),
    });
  });
});
