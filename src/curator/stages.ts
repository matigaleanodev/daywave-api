/**
 * Etapas que usa el comando. El hilo de selección reemplaza `selector` y el de notas `notes`;
 * mientras falten, la corrida registra cada fecha como `failed` con el motivo.
 */
import { createNoteStage } from './notes/stage.ts';
import { StageNotAvailableError, type NoteStage, type Selector } from './run.ts';
import { createSelector } from './selection/stage.ts';

export const unavailableSelector: Selector = {
  select: () => Promise.reject(new StageNotAvailableError('selection')),
};

export const unavailableNotes: NoteStage = {
  draft: () => Promise.reject(new StageNotAvailableError('notes')),
};

export function defaultStages(): { selector: Selector; notes: NoteStage } {
  return { selector: createSelector(), notes: createNoteStage() };
}
