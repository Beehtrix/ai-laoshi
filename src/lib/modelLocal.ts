// One local credential, bound to one fixed provider. Never export the token.
export const providers={
  deepseek:{host:'api.deepseek.com',path:'/chat/completions',model:'deepseek-v4-flash'},
  openai:{host:'api.openai.com',path:'/v1/chat/completions',model:'gpt-4.1-mini'}
} as const
export type ProviderId=keyof typeof providers
const storageKey='pagetrace:local-model:v1'
type Connection={provider:ProviderId;model:string;credential:string}
function valid(c:Connection){
  return c && Object.hasOwn(providers,c.provider) &&
    typeof c.model==='string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(c.model) &&
    typeof c.credential==='string' && /^[\x21-\x7e]{4,512}$/.test(c.credential) &&
    !c.model.includes(c.credential)&&!/^sk-/i.test(c.model)
}
function current():Connection|undefined{
  try{
    const v=JSON.parse(localStorage.getItem(storageKey)??'null')
    if(valid(v))return v
  }catch{/* no persistence available */}
}
export function containsCredential(text:string){
  const key=current()?.credential
  return !!key&&text.includes(key)
}
export function modelSelection(){
  const v=current()
  if(v)return {provider:v.provider,model:v.model,recipient:providers[v.provider].host+' · '+v.model}
}
export const credentialEvent='pagetrace-model-changed'
const cancel=new Set<AbortController>()
function changed(){
  for(const controller of cancel)controller.abort()
  window.dispatchEvent(new Event(credentialEvent))
}
if(typeof window!=='undefined')window.addEventListener('storage',e=>{
  if(e.key===storageKey||e.key===null)changed()
})
export function saveConnection(provider:ProviderId,model:string,credential:string){
  const next={provider,model:model.trim(),credential:credential.trim()}
  if(!valid(next))throw Error('请检查服务商、模型名称和密钥')
  if(!window.isSecureContext)throw Error('请在 HTTPS 或本机回环地址使用模型')
  localStorage.setItem(storageKey,JSON.stringify(next))
  changed()
}
export function clearConnection(){
  localStorage.removeItem(storageKey)
  changed()
}
export async function sendToModel(messages:readonly {role:string;content:string}[],expected:string|undefined,controller:AbortController){
  const c=current()
  if(!c||!window.isSecureContext)throw Error('模型未配置')
  const dest=providers[c.provider]
  if(expected!==dest.host+' · '+c.model)throw Error('接收方已变化，请重新确认')
  const body=JSON.stringify({model:c.model,messages:messages.map(({role,content})=>({role,content})),stream:false})
  if(body.includes(c.credential))throw Error('发送内容含密钥')
  cancel.add(controller)
  try {
    const response=await fetch('https://'+dest.host+dest.path,{
      method:'POST',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',redirect:'error',signal:controller.signal,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+c.credential},body
    })
    if(!response.ok)return {status:response.status}
    const choice=(await response.json())?.choices?.[0],answer=choice?.message?.content
    if(typeof answer!=='string'||!answer.trim()||answer.includes(c.credential))return {status:502}
    return {status:200,answer,model:c.model}
  } finally {cancel.delete(controller)}
}
