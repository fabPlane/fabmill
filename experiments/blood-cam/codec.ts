// Offline experiment only; production sources have no dependency on this module.
import type { Polygon } from '../../packages/cam/src/geometry';
import type { ClearanceOptions, ClearanceReport } from '../../packages/cam/src/dfm';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
const finite=z.number().finite();const count=z.number().int().nonnegative();
const point=z.strictObject({x:finite,y:finite});
const reportSchema=z.strictObject({toolDiameter:finite.positive(),errorBelow:finite.positive(),warnBelow:finite.positive(),minClearance:finite.nonnegative().nullable(),violations:count,marginal:count,findings:z.array(z.strictObject({gap:finite.nonnegative(),at:point,a:point,b:point,islands:z.tuple([count,count]),severity:z.enum(['error','warning'])})).max(100000),histogram:z.array(z.strictObject({below:finite.positive(),count})).max(8),islands:count});
export function encodeClearance(copper: readonly Polygon[], opts: ClearanceOptions, repeats = 1): Buffer {
  const board=opts.board??[];
  const groups=[copper,board];
  const points=groups.reduce((sum,polys)=>sum+polys.reduce((a,p)=>a+p.outer.length+p.holes.reduce((s,h)=>s+h.length,0),0),0);
  const bytes=12+4+8+8+4+groups.reduce((n,polys)=>n+4+polys.reduce((s,p)=>s+4+16*p.outer.length+4+p.holes.reduce((j,h)=>j+4+16*h.length,0),0),0);
  if(!Number.isInteger(repeats)||repeats<1||repeats>1000||points>2e6||bytes>64*1024*1024)throw Error('FCAM input too large');
  const out=Buffer.allocUnsafe(bytes);let at=0;
  const u=(v:number)=>{if(!Number.isInteger(v)||v<0||v>0xffffffff)throw Error('invalid count');out.writeUInt32LE(v,at);at+=4;};
  const f=(v:number)=>{if(!Number.isFinite(v)||Math.abs(v)>10000)throw Error('non-finite/out-of-range FCAM value');out.writeDoubleLE(v,at);at+=8;};
  out.write('FCAM',at,4,'ascii');at+=4;u(1);u(bytes-12);u(repeats);f(opts.toolDiameter);f(opts.warnFactor??1.25);u(opts.maxFindings??500);
  for(const polys of groups){u(polys.length);for(const p of polys){u(p.outer.length);for(const q of p.outer){f(q.x);f(q.y);}u(p.holes.length);for(const h of p.holes){u(h.length);for(const q of h){f(q.x);f(q.y);}}}}
  if(at!==bytes)throw Error('size calculation mismatch');return out;
}
export function nativeClearance(binary:string,copper:readonly Polygon[],opts:ClearanceOptions,repeats=1):ClearanceReport {
  if(!binary.startsWith('/'))throw Error('explicit absolute experimental binary required');
  const start=performance.now();
  const input=encodeClearance(copper,opts,repeats);
  const p=Bun.spawnSync({cmd:[binary],stdin:input,stdout:'pipe',stderr:'pipe',timeout:30000});
  if(p.exitCode!==0||p.signalCode)throw Error(`native clearance failed: exit=${p.exitCode} signal=${p.signalCode}`);
  if(p.stdout.byteLength>64*1024*1024)throw Error('native clearance response exceeds bound');
  const output=reportSchema.parse(JSON.parse(p.stdout.toString()));
  if(output.toolDiameter!==opts.toolDiameter||output.errorBelow!==opts.toolDiameter||output.islands!==copper.length||output.findings.length>(opts.maxFindings??500)||output.findings.length>output.violations+output.marginal||output.findings.some(f=>f.islands[0]>=f.islands[1]||f.islands[1]>=output.islands))throw Error('native clearance response inconsistent with request');
  return {...output,runtimeMs:Math.round(performance.now()-start)};
}
