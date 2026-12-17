/**
 * Investigación y selección del curador en sombra. La etapa (`createSelector`) arma las
 * candidatas, pide la selección al modelo, resuelve contra el catálogo y elige por fecha con el
 * motor de reglas existente; `blockReport` señala concentraciones del bloque (J-4).
 * `validateProposals` (cadena completa con aprobación ensayada en memoria) queda disponible y
 * probado, pero la corrida no lo usa: la validación registrada es la de `assessCandidate`.
 */
export { catalogOptions } from './catalog-options.ts';
export { blockReport, EXPLORATION_SHARE, type BlockReport } from './concentrations.ts';
export { recognitionOf } from './recognition.ts';
export { createRehearsal, type Rehearsal } from './rehearsal.ts';
export { selectDate, selectDates, type AssessCandidate, type SelectDeps } from './select.ts';
export { createSelector, validationOf, type SelectorOptions } from './stage.ts';
export { validateProposals, type ProposalToValidate, type ProposalValidation } from './validate.ts';
export type * from './types.ts';
