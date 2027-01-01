import { downloadBlob } from '../lib/export';

// 取当前已展开的节点和主题，不依赖网络或外部字体。
export async function exportGraphImage(page:HTMLElement) {
  const plane=page.querySelector<HTMLElement>('.graph-world');
  if (!plane) throw new Error('图谱尚未打开');
  const els=[...plane.querySelectorAll<HTMLElement>('.map-item,.net-dot,.net-label')];
  if(!els.length)throw new Error('暂无内容');
  const style=getComputedStyle(document.documentElement);
  const color=(name:string)=>style.getPropertyValue('--'+name).trim();
  const boxes=els.map(el=>({el,x:el.offsetLeft,y:el.offsetTop,w:el.offsetWidth,h:el.offsetHeight}));
  const minX=Math.min(...boxes.map(b=>b.x))-24,minY=Math.min(...boxes.map(b=>b.y))-24;
  const width=Math.max(...boxes.map(b=>b.x+b.w))+24-minX;
  const height=Math.max(...boxes.map(b=>b.y+b.h))+24-minY;
  const scale=Math.min(2,8192/width,8192/height,Math.sqrt(24000000/width/height));
  const canvas=document.createElement('canvas');
  canvas.width=Math.ceil(width*scale); canvas.height=Math.ceil(height*scale);
  const g=canvas.getContext('2d');
  if(!g)throw new Error('画布不可用');
  g.scale(scale,scale);g.fillStyle=color('bg');g.fillRect(0,0,width,height);
  g.translate(-minX,-minY);
  plane.querySelectorAll<SVGPathElement>('path[data-link]').forEach(p=>{
    g.strokeStyle=getComputedStyle(p).stroke;g.stroke(new Path2D(p.getAttribute('d')!));
  });
  for (const {el,x,y,w,h} of boxes) {
    const cs=getComputedStyle(el);
    if(!el.matches('.net-label')){
      g.beginPath();g.roundRect(x,y,w,h,Math.min(16,h/2));g.fillStyle=cs.backgroundColor;g.fill();
      if(el.matches('.point')){g.strokeStyle=color('line-strong');g.stroke();}
      if(el.matches('.net-dot'))continue;
    }
    g.fillStyle=color('ink');g.font='14px '+style.getPropertyValue('--font-sans');
    const title=el.querySelector('.map-label')?.textContent??el.textContent??'';
    g.textBaseline='middle';
    g.fillText(title,x+(el.matches('.net-label')?0:10),y+Math.min(h/2,18),Math.max(1,w-12));
    const content=el.querySelector<HTMLElement>('.point-content > p')?.innerText;
    if(content) {
      let line='',top=y+50;
      for (const ch of content){
        if(ch==='\n'||g.measureText(line+ch).width>w-30){g.fillText(line,x+14,top);top+=20;line='';}
        if(ch!=='\n')line+=ch;
      }
      if(line)g.fillText(line,x+14,top);
    }
  }
  const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/png'));
  if(!blob)throw new Error('PNG 编码失败');
  downloadBlob('知识图谱.png',blob);
}
