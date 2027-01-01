export interface NetNode { id: string; kind: 'doc' | 'section' | 'term'; label: string; docId?: string; chunkId?: string; degree: number; r: number; x: number; y: number }
export interface NetEdge { from: string; to: string }
export interface Network { nodes: NetNode[]; edges: NetEdge[] }
type ChunkLike = { id: string; docId: string; order: number; heading: string; text: string; terms: string[]; path?: string[] };
type DocLike = { id: string; title: string };

export const NET_LIMITS = { sectionsPerDoc: 14, terms: 60, nodes: 160 };

const GENERIC = new Set(['例题', '方法', '步骤', '公式', '概念', '定义', '本章', '记忆闪卡', '闪卡', '影响', '因素', '局限', '全览', '常见错误', '错误', '对照', '计算', '顺序', '过程', '问题', '资料', '名称', '类型', '说明', '备注', '区别', '关系', '范围', '正文', '第一轮', '第二轮', '轮次', '表头']);
const okTerm = (t: string) => /^[\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9-]{1,9}$/.test(t) && !GENERIC.has(t)
  && !/^(?:怎么|为什么|什么|哪|如何|算|前|后|按|从|对|把|被|让|以及|可以|不)|(?:怎么算|的|了|是|吗|怎么)$/.test(t);

/** 概念来源：已有关键词、章节名里的词组、表格首列。都是资料原文里的词，不用模型。 */
export function conceptTerms(chunks: ChunkLike[]): string[] {
  const out = new Set<string>();
  const push = (raw: string) => { const t = raw.replace(/\$[^$]*\$/g, '').replace(/[（(][^（）()]*[）)]/g, '').trim(); if (okTerm(t)) out.add(t); };
  for (const c of chunks) {
    (c.terms ?? []).forEach(push);
    c.heading.replace(/^(?:第?[\d一二三四五六七八九十.]+[、.章节]?\s*|例题[\d一二三四五六七八九十]*[：:]?)/, '').split(/[、，,：:；;与和及的在/／\s]|怎么|如何|分别|例题[一二三四五六七八九十\d]*|方法[一二三四五六七八九十\d]*/).forEach(push);
    for (const line of c.text.split('\n')) if (line.includes(' ｜ ')) push(line.split(' ｜ ')[0]);
  }
  return [...out];
}

/** 与原来的树不同：同一个关键词会连到每一个写到它的章节，跨资料也连。 */
export function buildNetwork(docs: DocLike[], chunks: ChunkLike[]): Network {
  const nodes = new Map<string, NetNode>(), edges = new Map<string, NetEdge>();
  const add = (n: Omit<NetNode, 'degree' | 'r' | 'x' | 'y'>) => { if (!nodes.has(n.id)) nodes.set(n.id, { ...n, degree: 0, r: 0, x: 0, y: 0 }); };
  const link = (from: string, to: string) => { const k = from + '\u0000' + to; if (!edges.has(k)) edges.set(k, { from, to }); };
  const sections: { id: string; docId: string; text: string; first: ChunkLike }[] = [];
  for (const doc of docs.slice(0, NET_LIMITS.nodes)) {
    if(nodes.size>=NET_LIMITS.nodes)break;
    add({ id: 'doc:' + doc.id, kind: 'doc', label: doc.title, docId: doc.id });
    const seen = new Map<string, (typeof sections)[number]>();
    for (const c of chunks.filter(c => c.docId === doc.id).sort((a, b) => a.order - b.order)) {
      const heading = c.heading || doc.title, id = 'sec:' + doc.id + ':' + [...(c.path ?? []),heading].join('/');
      const old = seen.get(id);
      if (old) { old.text += '\n' + c.text; continue; }
      if (heading === doc.title || seen.size >= NET_LIMITS.sectionsPerDoc || nodes.size >= NET_LIMITS.nodes) continue;
      const s = { id, docId: doc.id, text: heading + "\n" + c.text, first: c };
      seen.set(id, s); sections.push(s);
      add({ id, kind: 'section', label: heading, docId: doc.id, chunkId: c.id });
      link('doc:' + doc.id, id);
    }
  }
  // 关键词按“出现在多少个章节里”排序，跨章节的优先，这些才是真正连起知识的点。
  const terms = conceptTerms(chunks.filter(chunk=>nodes.has("doc:"+chunk.docId)))
    .map(t => ({ t, hit: sections.filter(s => s.text.includes(t)) }))
    .filter(x => x.hit.length > 1 && !docs.some(d => d.title === x.t))
    .sort((a, b) => b.hit.length - a.hit.length || a.t.localeCompare(b.t, 'zh-Hans-CN'))
    .slice(0, NET_LIMITS.terms);
  for (const { t, hit } of terms) {
    if (nodes.size >= NET_LIMITS.nodes) break;
    add({ id: 'term:' + t, kind: 'term', label: t, docId: hit[0].docId, chunkId: hit[0].first.id });
    for (const s of hit) link(s.id, 'term:' + t);
  }
  const list = [...edges.values()];
  for (const e of list) { nodes.get(e.from)!.degree++; nodes.get(e.to)!.degree++; }
  for (const n of nodes.values()) n.r = n.kind === 'doc' ? 11 + Math.min(5, Math.sqrt(n.degree)) : n.kind === 'section' ? 5.5 + Math.min(3, Math.sqrt(n.degree) * .7) : 3.5 + Math.min(4, Math.sqrt(n.degree));
  return { nodes: [...nodes.values()], edges: list };
}

/** 确定性力导向：同样的资料每次得到同样的图。160 个节点以内一次算完，不需要常驻动画。 */
export function layoutNetwork(net: Network, ticks = 320): Network {
  const N = net.nodes.map(n=>({...n})), at = new Map(N.map((n, i) => [n.id, i]));
  const docs = N.filter(n => n.kind === 'doc');
  N.forEach((n, i) => {
    const d = Math.max(0, docs.findIndex(x => x.docId === n.docId)), base = (d / Math.max(1, docs.length)) * Math.PI * 2;
    const a = i * 2.399963, ring = n.kind === 'doc' ? 0 : n.kind === 'section' ? 110 : 190; // 黄金角铺开，避免重叠起步
    const R = docs.length > 1 ? 260 : 0;
    n.x = Math.cos(base) * R + Math.cos(a) * ring; n.y = Math.sin(base) * R + Math.sin(a) * ring;
  });
  const vx = new Float64Array(N.length), vy = new Float64Array(N.length);
  const E = net.edges.map(e => { const a = at.get(e.from)!, b = at.get(e.to)!; const own = N[a].kind === 'doc'; return { a, b, len: own ? 118 : 84, k: own ? .07 : .05 / Math.sqrt(Math.min(N[b].degree, 6)) }; });
  for (let t = 0; t < ticks; t++) {
    const heat = 1 - t / ticks;
    for (let i = 0; i < N.length; i++) for (let j = i + 1; j < N.length; j++) {
      let dx = N[i].x - N[j].x, dy = N[i].y - N[j].y; const d2 = Math.max(36, dx * dx + dy * dy), d = Math.sqrt(d2);
      const q = (N[i].kind === 'doc' && N[j].kind === 'doc' ? 16000 : 4200) / d2, near = N[i].r + N[j].r + 16 - d; // 排斥 + 防重叠
      const f = (Math.min(q, 9) + Math.max(0, near) * .25) / d; dx *= f; dy *= f;
      vx[i] += dx; vy[i] += dy; vx[j] -= dx; vy[j] -= dy;
    }
    for (const { a, b, len, k } of E) { const dx = N[b].x - N[a].x, dy = N[b].y - N[a].y, d = Math.hypot(dx, dy) || 1, f = (d - len) * k / d; vx[a] += dx * f; vy[a] += dy * f; vx[b] -= dx * f; vy[b] -= dy * f; }
    for (let i = 0; i < N.length; i++) { vx[i] -= N[i].x * .012; vy[i] -= N[i].y * .016; N[i].x += vx[i] * heat; N[i].y += vy[i] * heat; vx[i] *= .62; vy[i] *= .62; }
  }
  // 迭代结束后按确定顺序排除残余重叠，已放好的圆不再移动。
  for (let i=1;i<N.length;i++) {
    const n=N[i], x=n.x,y=n.y;
    for(let k=0;k<2048;k++) {
      let intersects=false;
      for(let j=0;j<i;j++) {
        const m=N[j],dx=n.x-m.x,dy=n.y-m.y;
        if(dx*dx+dy*dy<(n.r+m.r+3)**2){intersects=true;break;}
      }
      if(!intersects)break;
      n.x=x+Math.sqrt(k+1)*5*Math.cos(2.399963*k);
      n.y=y+Math.sqrt(k+1)*5*Math.sin(2.399963*k);
    }
  }
  return {nodes:N,edges:net.edges};
}

export interface LabelBox { id:string; text:string; x:number; y:number; w:number; h:number; above:boolean }
type Box = Pick<LabelBox,'x'|'y'|'w'|'h'>;
const overlaps=(a:Box,b:Box)=>a.x<b.x+b.w && a.x+a.w>b.x && a.y<b.y+b.h && a.y+a.h>b.y;

export function placeLabels(net:Network, zoom:number, focus?:Set<string>, selected?:string): LabelBox[] {
  const rank=(n:NetNode)=>(n.id===selected?10000:n.kind==='doc'?1000:n.kind==='section'?100:0)+n.degree*12;
  const busy:Box[]=net.nodes.map(n=>{
    const r=n.r*(selected===n.id?1.25:1);
    return {x:n.x-r,y:n.y-r,w:r*2,h:r*2};
  });
  const out:LabelBox[]=[];
  for(const n of net.nodes.filter(n=>!focus||focus.has(n.id)).sort((a,b)=>rank(b)-rank(a)||a.id.localeCompare(b.id))){
    const chars=Array.from(n.label);
    const text=chars.length>14?chars.slice(0,13).join('')+'…':n.label;
    const font=n.kind==='doc'?14:13;
    const w=(Array.from(text).length*font+8)/zoom,h=(font+6)/zoom,r=n.r*(n.id===selected?1.25:1);
    for(const above of [false,true]){
      const box={id:n.id,text,x:n.x-w/2,y:above?n.y-r-h-4/zoom:n.y+r+4/zoom,w,h,above};
      if(busy.some(other=>overlaps(box,other)))continue;
      busy.push(box);out.push(box);break;
    }
  }
  return out;
}
