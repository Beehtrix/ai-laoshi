export const LIBRARY_KEY='pagetrace:offline'
export interface LibraryMark {uid:string;first:string;scopedPrefs?:true}
export function readMark():LibraryMark|null{return null}
export const account=readMark()
export const accountKey=(key:string)=>key
export const accountStore=()=>({name:'pagetrace-public-v2',first:'nb-default'})
