import './ledgerStem.css';

// 长题保留原编号，可边看业务边登记。普通课包与短题继续使用原来的题干组件。
export default function LedgerStem({text}:{text:string}){
  const [opening,...groups]=text.split(/^【(.+)】$/m);
  const parts=[];
  for(let i=0;i<groups.length;i+=2){
    const lines=groups[i+1].trim().split('\n').filter(s=>/^\d{2}．/.test(s));
    parts.push({title:groups[i],lines});
  }
  return <section className="ledger-stem" data-drill-stem aria-label="综合练习业务清单">
    <h3>45 笔综合练习</h3>
    <p>{opening}</p>
    <p>先逐笔过入丁字账，再核对下方各格。可分段展开业务清单。</p>
    {parts.map(({title,lines},i)=>
      <details key={title} open={i===0}>
        <summary><span>{lines[0].slice(0,2)}–{lines.at(-1)!.slice(0,2)}</span>{title}</summary>
        <ol start={Number(lines[0].slice(0,2))}>
          {lines.map(line=><li key={line}><span aria-hidden="true">{line.slice(0,2)}</span><span>{line.slice(3)}</span></li>)}
        </ol>
      </details>)}
    <small>各项金额以元计，填精确数值，不写单位。</small>
  </section>;
}
