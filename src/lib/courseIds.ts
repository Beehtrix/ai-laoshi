// Static catalogs come from the local manifest. No built-in ID grants privileges.
export type PackSlug='prob'|'ds';
export const SERIES={} as Partial<Record<PackSlug,string>>;
export const slugFor=(_id?:string):PackSlug|undefined=>undefined;
export const trialSlug=slugFor;
export const finalsSubject=(_id?:string,_rev?:number):'english3'|'marxism'|'natsec'|undefined=>undefined;
export const officialCourse=(_id?:string)=>false;
