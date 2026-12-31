import { readFileSync } from 'node:fs';
import { runPcbPipeline } from '../../packages/pipeline/src/pcb';
import { performance } from 'node:perf_hooks';
const args=process.argv.slice(2);const [name,copper,edge,loops,...drills]=args;
const inputs={name:name!,copper:readFileSync(copper!,'utf8'),edge:readFileSync(edge!,'utf8'),drills:drills.map(file=>({name:file.split('/').pop()!,text:readFileSync(file,'utf8')}))};
for(let i=0;i<Number(loops);i++) {
 const start=performance.now();const job=runPcbPipeline(inputs);const ms=performance.now()-start;
 console.log(JSON.stringify({i,name,ms,camMs:job.camMs,simMs:job.sim.realMs,dfmMs:job.cam.dfm?.runtimeMs,polygons:job.cam.copper.length,lines:job.cam.gcode.length,check:job.checks,violations:job.cam.dfm?.violations,errors:job.sim.summary.errors,alarms:job.sim.summary.alarms}));
}
