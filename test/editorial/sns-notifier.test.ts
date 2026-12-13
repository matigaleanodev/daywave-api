import { PublishCommand } from '@aws-sdk/client-sns';
import { describe, expect, it } from 'vitest';
import { createSnsNotifier } from '../../src/editorial/sns-notifier.ts';

const ARN = 'arn:aws:sns:us-east-1:123456789012:tracks365-editorial-alerts';

describe('notificador SNS', () => {
  it('publica asunto y cuerpo en el topic configurado', async () => {
    const sent: unknown[] = [];
    const notifier = createSnsNotifier(
      { send: (command: unknown) => (sent.push(command), Promise.resolve({})) } as never,
      ARN,
    );
    await notifier.publish({ subject: 'Daywave: 1 aviso (crítico)', body: 'cuerpo' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(PublishCommand);
    expect((sent[0] as PublishCommand).input).toEqual({
      TopicArn: ARN,
      Subject: 'Daywave: 1 aviso (crítico)',
      Message: 'cuerpo',
    });
  });

  it('propaga el error de SNS para que el aviso quede pendiente', async () => {
    const notifier = createSnsNotifier(
      { send: () => Promise.reject(new Error('throttled')) } as never,
      ARN,
    );
    await expect(notifier.publish({ subject: 's', body: 'b' })).rejects.toThrow('throttled');
  });

  it('rechaza un ARN mal formado', () => {
    expect(() => createSnsNotifier({ send: () => Promise.resolve({}) } as never, 'topic')).toThrow(
      /ARN/,
    );
  });
});
