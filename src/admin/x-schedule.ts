import type { EditorialService } from '../editorial/service.ts';
import type { XPostView } from '../editorial/x-note.ts';
import type { IsoDate } from '../shared/dates.ts';

/**
 * Estado de protección de una fecha frente al cierre semanal: `visible` ya no cambia de canción,
 * `protected` quedó cerrada en el último cierre (domingo incluido) y `provisional` todavía puede
 * cambiar en el próximo. `unknown` solo si no hay lectura del cierre.
 */
export type DateProtection = 'visible' | 'protected' | 'provisional';

export interface ProtectionView {
  /** Último domingo cubierto por un cierre semanal (nunca nulo cuando hay lectura). */
  protectedThrough: IsoDate;
  of(date: IsoDate): DateProtection;
}

export type ProtectionReader = () => Promise<ProtectionView>;

type XNext = Awaited<ReturnType<EditorialService['xNext']>>;

export interface ScheduledXPost extends XPostView {
  protection: DateProtection | 'unknown';
}

export interface XSchedule extends Omit<XNext, 'posts' | 'summary'> {
  protectedThrough: IsoDate | null;
  posts: ScheduledXPost[];
  summary: XNext['summary'] & Record<DateProtection | 'unknown', number>;
}

/**
 * Suma a cada publicación el estado de protección de su fecha. No fuerza un reparto (7 + 3 es
 * lo habitual después del cierre del sábado, pero depende del día en que se consulta).
 */
export function withProtection(result: XNext, view?: ProtectionView): XSchedule {
  const counts: Record<DateProtection | 'unknown', number> = {
    visible: 0,
    protected: 0,
    provisional: 0,
    unknown: 0,
  };
  const posts = result.posts.map((post): ScheduledXPost => {
    const protection: ScheduledXPost['protection'] = view ? view.of(post.date) : 'unknown';
    counts[protection] += 1;
    return { ...post, protection };
  });
  return {
    ...result,
    protectedThrough: view?.protectedThrough ?? null,
    posts,
    summary: { ...result.summary, ...counts },
  };
}
