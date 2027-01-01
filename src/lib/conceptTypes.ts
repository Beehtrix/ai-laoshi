export interface StudySketch {
  name: string;
  caption: string;
  height: number;
  blocks: [number,number,number,number,string,number][];
  edges: [string,boolean][];
  circles?: [number,number][];
}

export interface GlossaryEntry {
  term: string;
  plain: string;
  examDepth: string;
  miniExample: string;
}

export interface ConceptQuickCheck {
  type: 'single';
  stem: string;
  options: readonly string[];
  answerIndex: number;
  answer: string;
  whyRight: string;
  whyWrong: readonly { optionIndex: number; option: string; reason: string }[];
  quote: string;
}

export interface RecallPoint { cue:string; model:string }
export interface RecallTask { code:string; prompt:string; points:RecallPoint[] }
export interface LexicalCard { term:string; part:string; meaning:string; clue:string; example:string }
export interface FinalsQuestion {
  code:string;
  type:'single'|'multiple'|'judge';
  stem:string;
  options:{text:string; reason:string; right:boolean}[];
}
export interface FinalsUnit {
  questions:FinalsQuestion[];
  passage?:string;
  focus?:string[];
  words?:LexicalCard[];
  tasks?:RecallTask[];
}
export interface ConceptLesson {
  finals?: FinalsUnit;
  sketches?: StudySketch[];
  packId: string;
  nodeId: string;
  title: string;
  rewrittenText: string;
  masteryBoundary: string;
  glossary: readonly GlossaryEntry[];
  quickCheck: ConceptQuickCheck;
}
