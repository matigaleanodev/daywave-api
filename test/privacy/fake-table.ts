import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

type Item = Record<string, unknown>;
type Names = Record<string, string> | undefined;
type Values = Record<string, unknown> | undefined;
type WriteCommand = PutCommand | UpdateCommand | DeleteCommand;

const keyOf = (item: { pk?: unknown; date?: unknown }) =>
  `${String(item.pk)}\u0000${String(item.date)}`;
const resolve = (token: string, names: Names) => (token.startsWith('#') ? names![token]! : token);

/** Solo las condiciones que genera la limpieza: conjunciones de existencia e igualdad. */
function evaluate(
  expression: string | undefined,
  item: Item | undefined,
  names: Names,
  values: Values,
) {
  if (!expression) return true;
  return expression.split(' AND ').every((term) => {
    const exists = /^attribute_(not_)?exists\((#?\w+)\)$/.exec(term.trim());
    if (exists) {
      const present = item !== undefined && resolve(exists[2]!, names) in item;
      return exists[1] ? !present : present;
    }
    const equals = /^(#?\w+) = (:\w+)$/.exec(term.trim());
    if (equals)
      return item !== undefined && item[resolve(equals[1]!, names)] === values![equals[2]!];
    throw new Error(`unsupported condition: ${term}`);
  });
}

function applyUpdate(item: Item, expression: string, names: Names, values: Values) {
  for (const [, action, body] of expression.matchAll(
    /(SET|REMOVE)\s+(.*?)(?=\s+(?:SET|REMOVE)\s|$)/g,
  )) {
    for (const part of body!.split(',').map((p) => p.trim())) {
      if (action === 'REMOVE') {
        delete item[resolve(part, names)];
      } else {
        const [name, value] = part.split('=').map((p) => p.trim());
        item[resolve(name!, names)] = values![value!];
      }
    }
  }
}

export interface FakeTableOptions {
  pageSize?: number;
  /**
   * Se llama antes de cada escritura con los ítems: puede cambiarlos (escritor concurrente) o
   * lanzar (error del servicio).
   */
  beforeWrite?: (command: WriteCommand, items: Map<string, Item>) => void;
}

/** DynamoDB falso en memoria con Scan paginado, Get, Put, Update (SET/REMOVE) y Delete. */
export function fakeTable(seed: readonly Item[], options: FakeTableOptions = {}) {
  const items = new Map<string, Item>(seed.map((item) => [keyOf(item), structuredClone(item)]));
  const commands: string[] = [];
  const fail = () =>
    new ConditionalCheckFailedException({
      message: 'The conditional request failed',
      $metadata: {},
    });

  const client = {
    send(command: unknown): Promise<unknown> {
      commands.push((command as object).constructor.name);
      if (command instanceof ScanCommand) {
        const sorted = [...items.entries()].sort(([a], [b]) => a.localeCompare(b));
        const start = command.input.ExclusiveStartKey;
        const from = start ? sorted.findIndex(([key]) => key === keyOf(start)) + 1 : 0;
        const size = Math.min(command.input.Limit ?? Infinity, options.pageSize ?? Infinity);
        const page = sorted.slice(from, from + size);
        const last = page.at(-1)?.[1];
        return Promise.resolve({
          Items: page.map(([, item]) => structuredClone(item)),
          ...(last &&
            from + size < sorted.length && { LastEvaluatedKey: { pk: last.pk, date: last.date } }),
        });
      }
      if (command instanceof GetCommand) {
        const item = items.get(keyOf(command.input.Key!));
        return Promise.resolve(item ? { Item: structuredClone(item) } : {});
      }
      if (
        command instanceof PutCommand ||
        command instanceof UpdateCommand ||
        command instanceof DeleteCommand
      ) {
        try {
          options.beforeWrite?.(command, items);
        } catch (error) {
          return Promise.reject(error as Error);
        }
        const input = command.input;
        const key = keyOf(
          command instanceof PutCommand ? command.input.Item! : (input as { Key: Item }).Key,
        );
        const current = items.get(key);
        const names = input.ExpressionAttributeNames;
        const values = input.ExpressionAttributeValues;
        if (!evaluate(input.ConditionExpression, current, names, values))
          return Promise.reject(fail());
        if (command instanceof PutCommand) items.set(key, structuredClone(command.input.Item!));
        else if (command instanceof DeleteCommand) items.delete(key);
        else {
          const next = structuredClone(current ?? { ...command.input.Key });
          applyUpdate(next, command.input.UpdateExpression!, names, values);
          items.set(key, next);
        }
        return Promise.resolve({});
      }
      return Promise.reject(new Error('unexpected command'));
    },
  };
  return {
    client: client as unknown as DynamoDBDocumentClient,
    items,
    commands,
    get: (pk: string, date: string) => items.get(keyOf({ pk, date })),
    all: () => [...items.values()],
    writes: () => commands.filter((name) => name !== 'ScanCommand' && name !== 'GetCommand'),
  };
}
