import { generatePcbJob } from '../../packages/cam/src/pcb-job';
import { checkClearances, type ClearanceReport } from '../../packages/cam/src/dfm';
import { nativeClearance, encodeClearance } from './codec';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
const [binary,name,copper,edge,...drills] = process.argv.slice(2) as string[];
const job=generatePcbJob({copper:readFileSync(copper!,'utf8'),edge:readFileSync(edge!,'utf8'),drills:drills.map(file=>({name:file.split('/').pop()!,text:readFileSync(file,'utf8')})),options:{name:name!,atcSlots:10}});
const opts={toolDiameter:job.options.isolation.toolDiameter,board:job.board.outline};
const baseline=checkClearances(job.copper,opts);const native=nativeClearance(binary!,job.copper,opts);
const stable=({runtimeMs,...r}:ClearanceReport)=>r;
console.log(JSON.stringify({name,polygons:job.copper.length,matched:isDeepStrictEqual(stable(baseline),stable(native)),baseline:{runtimeMs:baseline.runtimeMs,violations:baseline.violations,marginal:baseline.marginal,findings:baseline.findings.length,minClearance:baseline.minClearance},native:{runtimeMs:native.runtimeMs,violations:native.violations,marginal:native.marginal,findings:native.findings.length,minClearance:native.minClearance}}));
if(process.env.FAB_SAVE){writeFileSync(`${process.env.FAB_SAVE}/${name}-baseline.json`,JSON.stringify(stable(baseline),null,2));writeFileSync(`${process.env.FAB_SAVE}/${name}-native.json`,JSON.stringify(stable(native),null,2));writeFileSync(`${process.env.FAB_SAVE}/${name}.fcam`,encodeClearance(job.copper,opts));}
if(!isDeepStrictEqual(stable(baseline),stable(native)))process.exitCode=1;
