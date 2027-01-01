import { accountKey } from './account.ts';
export type Strictness = 'strict' | 'assist' | 'free';
export type SendMode = 'always' | 'book' | 'direct';
export interface Settings {
  guideFirst?: true;
  studyNote?: string;
  lessonQuiz: 'off'|'on';
  strictness: Strictness;
  sendMode: SendMode;
  textDelta: number;
  selection: boolean;
  count: number;
  difficulty: 'easy' | 'medium' | 'hard';
}
export const SETTINGS_KEY = accountKey('xunye:settings:v1');
export const GRANTS_KEY = accountKey('xunye:send-grants:v1');
export const SETTINGS_EVENT = 'xunye:settings-change';
export function parseSettings(raw: string | null): Settings {
  let value;
  try { value = JSON.parse(raw ?? '{}'); } catch { value = {}; }
  const choice = <T,>(key: string, choices: T[]): T => choices.includes(value?.[key]) ? value[key] : choices[0];
  return {
    ...(value?.guideFirst===true?{guideFirst:true as const}:{}),
    ...(typeof value?.studyNote==='string'&&value.studyNote?{studyNote:value.studyNote.slice(0,300)}:{}),
    lessonQuiz: choice<'off'|'on'>('lessonQuiz',['off','on']),
    strictness: choice<Strictness>('strictness', ['strict','assist','free']),
    sendMode: choice<SendMode>('sendMode', ['book','always','direct']),
    selection: choice('selection',[true,false]), textDelta: choice('textDelta',[0,-1,2,4]),
    count: choice('count',[5,3,8,10]), difficulty: choice<Settings['difficulty']>('difficulty',['medium','easy','hard']),
  };
}
let temporary: Settings | undefined;
export function readSettings() {
  try { return temporary ?? parseSettings(localStorage.getItem(SETTINGS_KEY)); }
  catch { return temporary ?? parseSettings(null); }
}
export function updateSettings(patch: Partial<Settings>) {
  const next = { ...readSettings(), ...patch };
  try {
    if (patch.sendMode === 'always') localStorage.removeItem(GRANTS_KEY);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    temporary = undefined;
  } catch { temporary = next; }
  if (patch.sendMode==='always') window.dispatchEvent(new Event('xunye:send-revoked'));
  window.dispatchEvent(new Event(SETTINGS_EVENT));
}
export function openSettings(page?: string) {
  window.dispatchEvent(new CustomEvent('xunye:settings-open', { detail: page }));
}

export function studyRequirements(ws: Pick<import('./types').WorkspaceState,'study'>) {
  const global=readSettings().studyNote,local=ws.study?.note;
  const result:string[]=[];
  if(global?.trim())result.push('对 AI 的长期要求：'+global);
  if(local?.trim())result.push('这一本的要求'+(result.length?'（与前一条冲突时以这一条为准）':'')+'：'+local);
  return result;
}
