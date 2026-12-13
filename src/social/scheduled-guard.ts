/**
 * Canciones programadas que todavía no se ven en ninguna zona (ordinarias y extraordinarias). Las
 * pruebas de prelanzamiento no pueden usarlas: publicarlas antes de su día las adelantaría.
 */
import { isExtraVisible } from '../editorial/extra.ts';
import type { ExtraReader } from '../editorial/extra-reader.ts';
import { isPublicSomewhere, PUBLICATION_START_DATE } from '../tracks/publication.ts';
import type { TrackRepository } from '../tracks/repository.ts';
import type { ScheduledGuard } from './prelaunch.ts';

const PAGE = 50;

export function createScheduledGuard(sources: {
  repository: Pick<TrackRepository, 'list'>;
  extras: Pick<ExtraReader, 'listExtras'>;
}): ScheduledGuard {
  return {
    async upcoming(now) {
      const upcoming: { title: string; artist: string }[] = [];
      let before: string | undefined;
      // La lista viene de la más nueva a la más vieja: al llegar a una publicada o anterior al
      // lanzamiento, se corta.
      for (;;) {
        const page = await sources.repository.list({ limit: PAGE, ...(before && { before }) });
        // Antes del lanzamiento nada se publica: esas filas no son programación.
        const hidden = page.items.filter(
          (track) => track.date >= PUBLICATION_START_DATE && !isPublicSomewhere(track.date, now),
        );
        upcoming.push(...hidden.map(({ title, artist }) => ({ title, artist })));
        const last = page.items.at(-1);
        if (!page.hasMore || !last || hidden.length < page.items.length) break;
        before = last.date;
      }
      for (const extra of await sources.extras.listExtras()) {
        if (!isExtraVisible(extra, now))
          upcoming.push({ title: extra.title, artist: extra.artist });
      }
      return upcoming;
    },
  };
}
