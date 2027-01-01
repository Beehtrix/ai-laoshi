// 板书在存储中仍是普通 Markdown。保留换行，逐句核验、选区和公式共用同一组行号。
export function boardPrompt(limit:5|7) {
  return [
    '按板书写。不要开场白、客套和总结，不扮演老师或同学。',
    '第一行以【题眼】开头：一句话说清考什么、从哪里下手，不超过 40 字。',
    '每一步另起一行，以【步】开头，后面是不超过 14 字的标题；下面写这一步的式子或推导，最多 3 行。一共 2–'+limit+' 步。',
    '某一步用到资料摘录时，在这一步最后另起一行，以【依据】开头，句末写 [编号|原句片段]，片段从该编号的原文逐字复制 6–40 字。推导和依据不要写在同一行。资料里没有的就不写【依据】。',
    '公式写成 $…$。纯数字计算单独占一行，写成 1000 - 60 = 940，不放进公式里。',
    '有常见错误时写一行【易错】，只写这道题具体会错在哪。',
    '最后一行以【答案】开头。',
  ].join('\n');
}
export function normalizeBoard(text:string) {
  let step=0;
  return text.split(/\r?\n/).map(line=>{
    const match=line.match(/^\s*(?:\*\*)?【(题眼|步|依据|批改|易错|答案)】[\s*：:]*(.*)$/u);
    if (!match) return line;
    const [,kind,tail]=match;
    const body=tail.replace(/\*\*[：:]?\s*$/,'').trim();
    return (kind==='步' ? '### 第 '+(++step)+' 步' : kind)+'：'+body;
  }).join('\n');
}
export function hasBoard(text:string) { return /^### 第 \d+ 步：/m.test(text); }
export type BoardPart = {kind:string; start:number; end:number; text:string; step?: number};
export function boardSections(text:string) {
  const result:BoardPart[]=[];
  for (const [i,line] of text.split(/\r?\n/).entries()) {
    const m=line.match(/^### 第 (\d+) 步：/);
    const kind=line.match(/^(题眼|易错|批改|答案)：/)?.[1];
    const prev=result.at(-1);
    if (!m && !kind && prev) {
      prev.text+='\n'+line;
      prev.end=i+1;
    } else {
      result.push({start:i,end:i+1,text:line,kind:m?'步':kind??'',...(m?{step:Number(m[1])}:{})});
    }
  }
  return result;
}

// 仅将简单四则形式交给现有算术检查器。未知运算符原样保留，避免把子表达式当成整个算式。
export function flattenMath(prose:string) {
  return prose.replace(/\$/g,'').replace(/\\frac\{([0-9. +*/-]+)\}\{([0-9. +*/-]+)\}/g,'($1)/($2)')
    .replace(/\\times\b/g,'×').replace(/\\div\b/g,'÷').replace(/\\%/g,'%').replace(/\\approx\b/g,'≈');
}

export function cutSafe(text:string,max=150):string {
  if (text.length<=max) return text;
  let sentence=0, open=-1, depth=0, delimiter='';
  for(let i=0;i<max;i++){
    const ch=text[i];
    if (depth) {
      if (ch==='[') depth++;
      if (ch===']' && --depth===0) open=-1;
    } else if (delimiter) {
      if (text.startsWith(delimiter,i) && i+delimiter.length<=max) {
        i+=delimiter.length-1;
        delimiter=''; open=-1;
      } else if(ch==='\\') i++;
    } else if(ch==='[' && /^\[\s*\d/.test(text.slice(i,i+16))) {
      open=i; depth=1;
    } else if(ch==='$' || text.startsWith('\\(',i) || text.startsWith('\\[',i)) {
      open=i;
      delimiter=ch==='$' ? (text[i+1]==='$'?'$$':'$') : text[i+1]==='('? '\\)' : '\\]';
      i+=delimiter.length-1;
    } else if(ch==='\\') i++;
    else if(/[。！？!?]/u.test(ch) || (ch==='.' && !/\d/.test(text[i+1]??''))) sentence=i+1;
  }
  const end=sentence || (open===-1?max:open);
  return text.slice(0,end).replace(/[\uD800-\uDBFF]$/u,'').trimEnd();
}

// 逐字展示时不要露出 Markdown 标题前缀。最终答案、行号和存储格式保持不变。
export function streamBoardText(raw: string): string {
  return raw.replace(/^#{3}[ \t]+(?=第\s*\d+\s*步[：:])/gm, '')
    .replace(/(^|\n)#{1,3}(?:[ \t]*第?(?:[ \t]*\d+(?:[ \t]*步?)?)?)?[ \t]*$/, '$1');
}
