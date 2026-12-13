import type {
  PublishedSocialPost,
  SocialChannel,
  SocialChannelClient,
  SocialComposer,
  SocialEdition,
  SocialPost,
} from '../../src/social/types.ts';

export const NOTE_EN = 'We picked this song for its patient, unhurried rhythm and warm guitars.';

export function socialEdition(overrides: Partial<SocialEdition> = {}): SocialEdition {
  return {
    key: '2027-01-02',
    kind: 'daily',
    editionDate: '2027-01-02',
    folio: '002',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    releaseYear: 1995,
    note: NOTE_EN,
    permalink: 'https://daywave.matiasgaleano.dev/en/tracks/2027-01-02',
    ...overrides,
  };
}

/** Compositor de prueba: el texto lleva el enlace permanente, como exige el contrato. */
export function fakeComposer(): SocialComposer & { calls: [SocialEdition, SocialChannel][] } {
  const calls: [SocialEdition, SocialChannel][] = [];
  return {
    calls,
    compose(edition, channel) {
      calls.push([edition, channel]);
      return Promise.resolve({
        ok: true,
        post: {
          text: `${edition.prelaunch ? `${edition.prelaunch.label}\n` : ''}${edition.title} · ${edition.artist}\n${edition.permalink}`,
          image: { url: `https://img.test/${channel}/${edition.key}.png`, alt: edition.title },
        },
      });
    },
  };
}

type Step = (post: SocialPost) => Promise<PublishedSocialPost>;

/**
 * Cliente simulado por canal: guarda lo que "quedó publicado" (también cuando el paso falla de
 * forma ambigua después de escribir) para que la reconciliación lo encuentre.
 */
export class FakeSocialClient implements SocialChannelClient {
  readonly channel: SocialChannel;
  readonly published: { postId: string; text: string }[] = [];
  publishCalls = 0;
  findCalls = 0;
  findImpl: ((permalink: string) => Promise<PublishedSocialPost | null>) | undefined;
  readonly #queue: Step[] = [];

  constructor(channel: SocialChannel) {
    this.channel = channel;
  }

  check() {
    return Promise.resolve({ accountId: `${this.channel}-account`, username: 'daywave365' });
  }

  /** Próximas respuestas de `publish`, en orden; sin pasos pendientes publica bien. */
  next(...steps: Step[]): this {
    this.#queue.push(...steps);
    return this;
  }

  /** Simula una publicación que sí quedó visible (para fallos ambiguos). */
  land(post: SocialPost): PublishedSocialPost {
    const postId = `${this.channel}-${this.published.length + 1}`;
    this.published.push({ postId, text: post.text });
    return { postId, permalink: `https://${this.channel}.test/p/${postId}` };
  }

  publish(post: SocialPost, _options: { deadline: number }): Promise<PublishedSocialPost> {
    this.publishCalls += 1;
    const step = this.#queue.shift();
    return step ? step(post) : Promise.resolve(this.land(post));
  }

  findPublished(permalink: string, _since: string): Promise<PublishedSocialPost | null> {
    this.findCalls += 1;
    if (this.findImpl) return this.findImpl(permalink);
    const match = this.published.find((entry) => entry.text.includes(permalink));
    return Promise.resolve(
      match
        ? { postId: match.postId, permalink: `https://${this.channel}.test/p/${match.postId}` }
        : null,
    );
  }
}

export const fakeClient = (channel: SocialChannel) => new FakeSocialClient(channel);
