// 只接受单个明确的十进制数、百分数或整分数。按十进制整数计算，避免 0.625 的舍入误差。
export function numberValue(raw:string|undefined){
  if(!raw || typeof raw!=='string'||raw.length>90)return;
  const s=raw.normalize('NFKC').trim().replace(/^−/,'-');
  const fraction=s.match(/^([+-]?\d+)\s*\/\s*(\d+)$/);
  if(fraction){
    const denominator=BigInt(fraction[2]);
    if(denominator)return {n:BigInt(fraction[1]),d:denominator,round:false};
    return;
  }
  const value=s.match(/^([+-]?)(\d*)(?:\.(\d+))?\s*(%)?$/);
  if(!value||(!value[2]&&!value[3]))return;
  const digits=value[2]+(value[3]??'');
  const scale=(value[3]?.length??0)+(value[4]?2:0);
  return {n:BigInt(digits)*(value[1]==='-'?-1n:1n),d:10n**BigInt(scale),round:scale>0&&digits.replace(/^0+|0+$/g,'').length>=2};
}

export function gradeNumber(input:string,answer?:string):boolean|null {
  const a=numberValue(input),b=numberValue(answer);
  if(!a||!b)return null;
  if(a.n*b.d===b.n*a.d)return true;
  if(!a.round)return false;
  const n=b.n*a.d;
  const absolute=n<0n?-n:n;
  const rounded=(2n*absolute+b.d)/(2n*b.d);
  return (n<0n?-rounded:rounded)===a.n;
}

export function gradeVariantNumber(raw:string,key?:string):boolean|null {
  const a=numberValue(raw),b=numberValue(key);
  return a&&b?a.n*b.d===b.n*a.d:null;
}
