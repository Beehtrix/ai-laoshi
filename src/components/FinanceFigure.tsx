import {useState} from 'react';

type Line = [path:string, label:string, x:number, y:number];
type Diagram = {
  x:string; y:string; title:string; fixed?:Line; before:Line; after:Line;
  e?:[number,number,number,number]; caption:string; zero?:number;
};
const demand:Line=['M60 34 L248 154','D',254,159];
const diagrams:Record<string,Diagram>={
  bond:{
    x:'债券数量',y:'债价',title:'融资需求增加',fixed:demand,
    before:['M54 151 L234 31','S₀',238,31],after:['M118 151 L279 44','S₁',281,43],
    e:[146.6,89.3,179.3,110.2],caption:'供给右移，交点向右下方移动。债价下跌，交易量增加，固定现金流的收益率上升。',
  },
  term:{
    x:'剩余期限',y:'年收益率',title:'未来短率预期上调',
    before:['M46 134 Q144 113 279 106','原',283,112],after:['M46 134 Q149 84 279 46','新',283,51],
    caption:'短端锚定，长端抬升，曲线变陡。若溢价也变动，须先拆出补偿才能判断短率预期。',
  },
  fx:{
    x:'本币资产量',y:'外币每本币',title:'本地利率抬升',fixed:['M165 30 V163','S',174,38],
    before:['M60 63 L240 153','D₀',244,161],after:['M93 32 L273 122','D₁',276,127],
    e:[165,115.5,165,68],caption:'未来币值和风险给定，需求右移，短期资产数量固定。间接报价上升，本币升值。',
  },
  triangle:{
    x:'外汇量',y:'本币每外币',title:'资本外流与守价',fixed:['M60 157 L258 25','S',261,30],
    before:['M55 51 L247 147','D₀',249,154],after:['M121 27 L289 111','D₁',290,117],
    e:[148.7,97.9,197.6,65.3],caption:'外汇需求右移。新交点表示未干预的价格压力。若维持原价，央行须卖汇填补缺口并收回本币。',
  },
  sml:{
    x:'系统风险 β',y:'预期收益率',title:'市场风险补偿提高',
    before:['M40 141 L270 78','原',275,82],after:['M40 141 L270 32','新',275,36],
    caption:'无风险利率不动，证券市场线变陡。同一正贝塔对应更高的必要回报。用预测点到直线的纵向差判断价格偏离。',
  },
  option:{
    x:'到期现价',y:'买涨净盈亏',title:'看涨权利金提高',zero:100,
    before:['M40 122 H151 L245 28','原',249,32],after:['M40 144 H151 L263 32','新',268,37],
    caption:'执行价 K 固定，折点只往下移，保本点向右。买方最大损失随费用增加，卖方图沿零线镜像翻转。',
  },
  put:{
    x:'到期现价',y:'买跌净盈亏',title:'看跌权利金提高',zero:100,
    before:['M40 27 L151 126 H271','原',276,130],after:['M40 49 L151 148 H271','新',276,152],
    caption:'买方图下移，保本点向左。零价格处买方净收益最大，卖方恰好相反。再加一股现货，左侧会变成保底平台。',
  },
  trap:{
    x:'实际货币余额',y:'利率',title:'流动性陷阱中的投放',
    fixed:['M52 28 L172 136 H293','需求',267,127],
    before:['M102 42 V167','供给₀',84,33],after:['M228 42 V167','供给₁',210,33],
    e:[102,73,228,136],caption:'例题从下降段进入水平段。利率先从 5% 降至 2.4%，再投放只会使交点沿水平段右移。新增余额被持有，靠降息刺激投资的效果减弱。',
  },
  islm:{
    x:'实际产出',y:'利率',title:'物价给定，货币扩张',fixed:['M60 34 L248 154','IS',254,159],
    before:['M54 151 L234 31','LM₀',236,29],after:['M118 151 L279 44','LM₁',280,43],
    e:[146.6,89.3,179.3,110.2],caption:'LM 向右下移动，IS 保持不动。交点右移且下移，利率下降、产出增加。信用约束的变化需要另加条件。',
  },
};

const muted={color:'var(--ink-2)',fontSize:13,lineHeight:1.65};
export default function FinanceFigure({chart,table}:{chart?:string;table?:string[][]}){
  const [show,setShow]=useState(true);
  if(table)return <table data-finance-table style={{borderCollapse:'collapse',tableLayout:'fixed',width:'100%',maxWidth:420,margin:'12px auto',fontSize:14}}>
    <tbody>{table.map(([name,value],i)=><tr key={name} style={{background:i===0?'var(--surface-sunken)':undefined,borderBottom:'1px solid var(--line)'}}>
      <th scope="row" style={{textAlign:'left',padding:'6px 10px',fontWeight:550}}>{name}</th>
      <td style={{textAlign:'right',fontVariantNumeric:'tabular-nums',padding:'6px 10px',overflowWrap:'anywhere'}}>{value}</td>
    </tr>)}</tbody>
  </table>;
  const g=chart&&diagrams[chart];
  if(!g)return null;
  const z=g.zero??167;
  const line=([d,label,x,y]:Line,color:string,dash?:string)=><g fill={color}>
    <path d={d} fill="none" stroke={color} strokeWidth="2.2" strokeDasharray={dash}/>
    <text x={x} y={y}>{label}</text>
  </g>;
  const point=(x:number,y:number,label:string,color:string)=><g fill={color}>
    <path d={'M40 '+y+'H'+x+'V167'} stroke={color} opacity=".46" strokeDasharray="2 3" fill="none"/>
    <circle cx={x} cy={y} r="4" stroke="var(--surface)" strokeWidth="1.5"/>
    <text x={x+7} y={y-9} stroke="var(--surface)" strokeWidth="3" paintOrder="stroke">{label}</text>
  </g>;
  return <figure data-finance-chart={chart} style={{maxWidth:430,margin:'16px auto',padding:12,borderRadius:14,border:'1px solid var(--line-strong)',background:'var(--surface)'}}>
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8,flexWrap:'wrap'}}>
      <strong style={{fontSize:15}}>{g.title}</strong>
      <button type="button" className="btn-link" aria-pressed={show} onClick={()=>setShow(s=>!s)}>{show?'只看初态':'叠加冲击'}</button>
    </div>
    <svg viewBox="0 0 324 204" role="img" aria-label={g.title+'。纵轴为'+g.y+'，横轴为'+g.x} style={{width:'100%',display:'block',fontSize:13,fill:'var(--ink)'}}>
      <path d={'M40 175V21m-4 6 4-6 4 6M37 '+z+'H310l-6 -4m6 4-6 4'} stroke="var(--ink-2)" fill="none" strokeWidth="1.3"/>
      <text x="6" y="15">{g.y}</text><text x="309" y={chart==='trap'?197:190} textAnchor="end">{g.x}</text>
      <text x="24" y={z+4}>0</text>
      {g.fixed&&line(g.fixed,'var(--ink)')}
      {line(g.before,'var(--ink-2)','5 3')}
      {show&&line(g.after,'var(--accent)')}
      {g.e&&point(g.e[0],g.e[1],'E₀','var(--ink-2)')}
      {show&&g.e&&point(g.e[2],g.e[3],'E₁','var(--accent)')}
      {chart==='trap'&&<g fontSize="12">
        <text x="5" y="77">5%</text><text x="90" y="181">272</text>
        {show&&<><text x="4" y="140">2.4%</text><text x="216" y="181">333</text></>}
      </g>}
      {g.zero&&<><path d="M151 100V158" stroke="var(--ink-2)" strokeDasharray="2 3"/><text x="146" y="174">K</text></>}
    </svg>
    <figcaption style={muted}>{show?'虚线为初态，彩色实线为变化后。'+g.caption:'先标出初态，再试画变化后的位置。图为方向示意。'}</figcaption>
  </figure>;
}
