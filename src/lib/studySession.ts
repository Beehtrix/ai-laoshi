import type { ServerStatus } from './api.ts';
import type { Citation, Chunk, Doc, QaTurn, SearchHit, WorkspaceState } from './types.ts';
import type { QaOutgoingBase, QaOutgoingPlan } from './qaOutgoing.ts';
import type { QaPending } from '../state/XunyeContext';
import { uid } from './provenance.ts';

// 图片和带学与普通问答共用停止按钮、范围边界和确认窗。异步操作只写回发起时的本子。
export interface StudyServices {
  readonly book: string;
  readonly ws: WorkspaceState;
  readonly docs: Doc[];
  readonly chunks: Chunk[];
  readonly server: ServerStatus;
  readonly thinking?: boolean;
  followSection?:(node:import('./guide.ts').GuideNode)=>void;
  exhausted?: (draft?: string)=>void;
  stream: typeof import('./api.ts').requestChatStream;
  abort: {current: AbortController|null};
  consent: (base: QaOutgoingBase, force?: boolean)=>Promise<QaOutgoingPlan|null>;
  refresh: (afterSend?:boolean)=>Promise<void>;
  mutate: (fn:(ws:WorkspaceState)=>WorkspaceState)=>void;
  pending: (next: QaPending|null)=>void;
  notify: (message:string)=>void;
  cite: (hit:SearchHit, index:number, docs:Doc[], book:string, query?:string)=>Citation;
}

export function beginStudy(s: StudyServices, question:string) {
  if (s.abort.current) return;
  const book=s.book, controller=new AbortController(), requestId=uid('req');
  const {signal}=controller;
  s.abort.current=controller;
  const here=()=>s.book===book && s.abort.current===controller;
  const active=()=>here() && !signal.aborted;
  function stage(phase:QaPending['phase'], streamText='') {
    if (active()) s.pending({question,phase,requestId,mode:'brief',showStage:true,streamText});
  }
  function save(turn:QaTurn) {
    if (!here()) return;
    s.mutate(ws=>({...ws,qaTurns:ws.qaTurns.some(t=>t.id===turn.id)
      ? ws.qaTurns.map(t=>t.id===turn.id?turn:t) : [...ws.qaTurns,turn]}));
  }
  function finish() {
    if (s.abort.current!==controller) return;
    s.abort.current=null;
    if(s.book===book)s.pending(null);
  }
  stage('consent');
  return {book,here,active,signal,stage,requestId,save,finish};
}
