import type { QaOutgoingPlan } from './qaOutgoing.ts';
import { GRANTS_KEY, SETTINGS_EVENT, readSettings, updateSettings, type Settings } from './settings.ts';

export interface Grants {
  lastModel?: string;
  books: string[];
  notes: string[];
  images: string[];
}
export function readGrants(): Grants {
  try {
    const saved = JSON.parse(localStorage.getItem(GRANTS_KEY) || '{}');
    const strings = (v: unknown) => Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
    return { lastModel: typeof saved?.lastModel === 'string' ? saved.lastModel : undefined,
      books: strings(saved?.books), notes: strings(saved?.notes), images: strings(saved?.images) };
  } catch { return { books: [], notes: [], images: [] }; }
}
export function bookKey(id: string, model: string) { return JSON.stringify([id,model]); }
export function includesNotes(plan:Pick<QaOutgoingPlan,'excerpts'|'withNotes'>){
  return !!plan.withNotes || plan.excerpts.some(e=>e.docId.startsWith('note-src-'));
}
export function consentDecision(
  plan: Pick<QaOutgoingPlan,'kind'|'model'|'includeWholeBook'|'tooLarge'|'excerpts'|'images'>,
  settings: Pick<Settings,'sendMode'>, grants: Grants,
  flags: { notebookId: string; force?: boolean; withNotes?: boolean; images?: boolean },
): 'ask' | 'send' {
  const id = flags.notebookId;
  const model = plan.model?.trim();
  if (flags.force || !id || !model || !grants.lastModel ||
      (settings.sendMode === 'direct' && grants.lastModel !== model) ||
      plan.includeWholeBook || plan.tooLarge || settings.sendMode === 'always') return 'ask';
  if ((flags.images || plan.images?.length) && !grants.images?.includes(bookKey(id,model))) return 'ask';
  if ((flags.withNotes || includesNotes(plan)) && !grants.notes.includes(id)) return 'ask';
  if (settings.sendMode === 'direct') return 'send';
  return settings.sendMode === 'book' && plan.kind === 'qa' && grants.books.includes(bookKey(id,model)) ? 'send' : 'ask';
}
export function recordConsent(id: string, plan: QaOutgoingPlan, remember: boolean) {
  const model = plan.model?.trim();
  if (!model || !id || plan.tooLarge) return false;
  const saved = readGrants();
  const key = bookKey(id,model);
  const grant = remember && plan.kind === 'qa' && !plan.includeWholeBook;
  if (plan.images?.length && !saved.images.includes(key)) saved.images.push(key);
  if (grant && !saved.books.includes(key)) saved.books.push(key);
  if (includesNotes(plan) && !saved.notes.includes(id)) saved.notes.push(id);
  try {
    localStorage.setItem(GRANTS_KEY, JSON.stringify({...saved,lastModel:model}));
    if (grant && readSettings().sendMode==='always') updateSettings({sendMode:'book'});
    else window.dispatchEvent(new Event(SETTINGS_EVENT));
    return true;
  } catch { return false; }
}
export function allowsDirect(id: string, model?: string) {
  return consentDecision({model,kind:'qa',includeWholeBook:false,tooLarge:false,excerpts:[]},
    readSettings(),readGrants(),{notebookId:id}) === 'send';
}
