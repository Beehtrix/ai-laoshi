import type {ReactNode} from 'react';
import type {AnswerClaim} from '../lib/types';
import { boardSections } from '../lib/board';

export function BoardAnswer({text,items,render}:{
  text:string;items:AnswerClaim[]; render:(item:AnswerClaim)=>ReactNode;
}) {
  const lines=text.split('\n');
  const byLine=new Map<number,AnswerClaim[]>();
  for(const item of items) {
    const n=item.block?.line??0;
    if(!byLine.has(n))byLine.set(n,[]);
    byLine.get(n)!.push(item);
  }
  return <div className="qa-board">
    {boardSections(text).map(section=>{
      const {start,end,step,kind}=section;
      const claims=lines.slice(start,end).map((_,i)=>byLine.get(start+i)??[]);
      const derived=claims.some(line=>line.some(item=>item.kind==='derived'));
      return <section className="qa-board-part" data-board-kind={kind} key={start}>
        {step && <button type="button" aria-label={'问第 '+step+' 步'} data-board-step={step}
          onClick={event=>{
            const element=event.currentTarget.nextElementSibling;
            const touch=matchMedia('(pointer:coarse)').matches || (event.nativeEvent as PointerEvent).pointerType==='touch';
            window.dispatchEvent(new CustomEvent('xunye:pick-step',{
              detail:{element,text:section.text.trim(),touch,keyboard:event.detail===0},
            }));
          }}>{step}</button>}
        <div className="qa-board-body">
          {claims.map((group,i)=>{
            if(!group.length)return null;
            const head=!!step && i===0;
            return <div className={head?'qa-board-title':lines[start+i].startsWith('依据：')?'qa-board-source':undefined} key={i}>
              {group.map((claim,j)=>{
                if(j!==0)return render(claim);
                const label=head?claim.text.replace(/^第 \d+ 步：/,''):
                  claim.text.replace(/^题眼：/,'从哪下手　').replace(/^易错：/,'最容易错　');
                return render({...claim,text:label});
              })}
              {head&&derived&&<span className="grounded-label qa-derived">AI 推导</span>}
            </div>;
          })}
        </div>
      </section>;
    })}
  </div>;
}
