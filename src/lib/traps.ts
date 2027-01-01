import type { Trap as SlotTrap } from './answerSlots.ts';
import type {TrapKind} from './learn.ts';
export interface Trap {
  value:string;
  kind:TrapKind;
  why:[string]|[string,string];
  kinds?:[TrapKind,TrapKind];
  prereqNode?:string;
  convention?:true;
}
export type TrapTable=Readonly<Record<string,Readonly<Record<string,{answer:string;traps:Trap[]}>>>>;

