import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
import {convert} from '../src/lib/ptpack.ts'
import {inspectCourse,readCoursePack} from '../src/lib/coursePack.ts'

export function ptpack2(input){
  const book=convert(input)
  const warnings=inspectCourse(book)
  const view=readCoursePack(book)
  if(warnings.length||view.warnings.length)throw Error([...warnings,...view.warnings].join('\n'))
  if(view.workspace.guide?.nodes.length!==book.route.length||view.workspace.guide.nodes.some(n=>!n.lesson?.drill))throw Error('章节或题目回读不一致')
  return book
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const [, , file,output]=process.argv
  if(!file||!output||!/(?:\.ai-laoshi|\.xunye)\.json$/.test(output))throw Error('node scripts/ptpack2.mjs <input.json> <output.ai-laoshi.json>')
  const book=ptpack2(JSON.parse(fs.readFileSync(file,'utf8')))
  fs.writeFileSync(output,JSON.stringify(book,null,2)+'\n',{flag:'wx'})
  console.log(book.id,book.route.length,'节，已回读')
}
