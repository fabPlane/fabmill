import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runPcbPipeline,type PcbPipelineResult } from '../../packages/pipeline/src/pcb';
import { runFastPipeline } from "./full-pipeline";
import type { FastResult } from "./fast-sim";
import {decodeNative, verifyDecoded} from './codec';
const [mode,binary,name,copper,edge,reps,...drills]=process.argv.slice(2);
const input={name:name!,copper:readFileSync(copper!,'utf8'),edge:readFileSync(edge!,'utf8'),drills:drills.map(file=>({name:file.split('/').pop()!,text:readFileSync(file,'utf8')}))};
function canonical(value:unknown):string{return JSON.stringify(value,(_k,v)=>v && typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);}
function digest(v:string):string{return createHash('sha256').update(v).digest('hex');}
function checks(r:PcbPipelineResult){
  const summary=structuredClone(r.summary);delete (summary.cam as Partial<typeof summary.cam>).runtimeMs;if(summary.dfm)delete (summary.dfm as Partial<typeof summary.dfm>).runtimeMs;
  return {gcode:digest(r.cam.gcode.join('\n')),job:digest(canonical(r.cam.job)),summary:digest(canonical(summary)),svg:digest(r.sim.svg),segments:digest(JSON.stringify(r.sim.machine.recorder.segments)),lines:r.cam.gcode.length,findings:r.cam.dfm?.findings.length,errors:r.sim.summary.errors,alarms:r.sim.summary.alarms};
}
const count=Number(reps??1);if(!Number.isInteger(count)||count<1||count>100)throw Error('invalid reps');
let last:PcbPipelineResult|undefined;
const times=[];
for(let i=0;i<count;i++){
  const start=performance.now();
  // Keep only the current result to minimize unrelated retention.
  last=mode==='fast-ts'||mode==='fast-blood'?runFastPipeline(input,mode,binary!):runPcbPipeline(input);
  times.push({wallMs:performance.now()-start,camMs:last.camMs,simMs:last.sim.realMs,dfmMs:last.cam.dfm?.runtimeMs,decodeMs:(last.sim as FastResult).decodeMs,eligible:(last.sim as FastResult).eligible,fastExecuted:(last.sim as FastResult).fastExecuted});
}
const verifiedEligible=process.env.VERIFY_DECODE==="1"?verifyDecoded(last!.cam.gcode,decodeNative(last!.cam.gcode,binary!)):undefined;
console.log(JSON.stringify({name,mode,reps:count,times,check:checks(last!),verifiedEligible}));
