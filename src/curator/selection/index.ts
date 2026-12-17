/**
 * Investigación y selección del curador en sombra. La etapa (`createSelector`) arma las
 * candidatas, pide la selección al modelo, resuelve contra el catálogo y elige por fecha con el
 * motor de reglas existente; `validateProposals` repite la validación con los casos de uso
 * completos cuando ya hay notas; `blockReport` señala concentraciones del bloque (J-4).
 */
export { catalogOptions } from './catalog-options.ts';
export { blockReport, EXPLORATION_SHARE, type BlockReport } from './concentrations.ts';
export { recognitionOf } from './recognition.ts';
export { createRehearsal, type Rehearsal } from './rehearsal.ts';
export { selectDate, selectDates, type AssessCandidate, type SelectDeps } from './select.ts';
export { createSelector, validationOf, type SelectorOptions } from './stage.ts';
export { validateProposals, type ProposalToValidate, type ProposalValidation } from './validate.ts';
export type * from './types.ts';
