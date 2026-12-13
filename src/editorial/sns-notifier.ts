import { PublishCommand, type SNSClient } from '@aws-sdk/client-sns';
import type { AlertNotifier } from './alerts.ts';

/** Avisos por correo: el topic tiene una suscripción confirmada fuera de CloudFormation. */
export function createSnsNotifier(
  client: Pick<SNSClient, 'send'>,
  topicArn: string,
): AlertNotifier {
  if (!/^arn:aws:sns:[a-z0-9-]+:\d{12}:[A-Za-z0-9_-]{1,256}$/.test(topicArn)) {
    throw new Error('ARN de topic SNS inválido');
  }
  return {
    async publish({ subject, body }) {
      await client.send(
        new PublishCommand({ TopicArn: topicArn, Subject: subject, Message: body }),
      );
    },
  };
}
