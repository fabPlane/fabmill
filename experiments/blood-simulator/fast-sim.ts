/** Experiment only. Instance-level override of one private simulator interpreter
 * in an offline invocation. Existing tick, probe, compensation, limit checks,
 * ATC, errors, trace and fallback interpreter all remain authoritative. */
import { VirtualMachine } from '../../packages/simulator/src/machine';
import { makeMove,type AxisLimits,type Block } from '../../packages/simulator/src/motion';
import { GcodeError } from '../../packages/simulator/src/errors';
import { getPreset,type Preset } from '../../packages/simulator/src/presets';
import { buildSummary } from '../../packages/simulator/src/summary';
import { renderTraceSvg } from '../../packages/simulator/src/svg';
import type { RunGcodeOptions,RunResult } from '../../packages/simulator/src/run';
import type { Vec3 } from '../../packages/protocol/src';
import { decodeNative,decodeTS } from './codec';
interface InternalMachine {
  execLine(text:string):Generator<void,void,unknown>;
  plan:Vec3;feed:number;motionMode:number;absolute:boolean;limits:AxisLimits;queue:Block[];
  scale():number;checkSoftLimits(target:Vec3):void;replanQueue():void;
}
export type FastMode='fast-ts'|'fast-blood';
export interface FastResult extends RunResult { decodeMs:number; eligible:number; fastExecuted:number }
export function runFastGcode(lines:string[],opts:RunGcodeOptions,mode:FastMode,binary:string):FastResult {
  const decodeStart=performance.now();const table=mode==='fast-blood'?decodeNative(lines,binary):decodeTS(lines);const decodeMs=performance.now()-decodeStart;
  const preset:Preset=typeof opts.preset==='object'?opts.preset:getPreset(opts.preset??'fabmill-v1');
  const m=new VirtualMachine(preset,{autoResume:true});const im=m as unknown as InternalMachine;
  const original=im.execLine.bind(im);let fastExecuted=0,eligible=0;
  for(let i=0;i<lines.length;i++)if(table.readUInt32LE(16+i*40))eligible++;
  im.execLine=function*(text:string):Generator<void,void,unknown>{
    const idx=m.recorder.linesProcessed-1;const at=16+idx*40;
    if(idx<0||idx>=lines.length||lines[idx]!==text)throw Error('offline batch line alignment lost');
    const kind=table.readUInt32LE(at);
    if(kind===0){yield* original(text);return;}
    fastExecuted++;
    // Exactly the plain explicit G0/G1 branch of the existing interpreter.
    // Alarm and limits use the unchanged implementation; unsupported input
    // stays entirely on the original generator path.
    if(m.alarm)throw new GcodeError(9);
    const flags=table.readUInt32LE(at+4);const scale=im.scale();
    if(flags&8)im.feed=table.readDoubleLE(at+32)*scale;
    im.motionMode=kind-1;
    const wco=m.wco(),target={...im.plan};
    for(const [k,axis] of (['x','y','z'] as const).entries())if(flags&(1<<k)){
      const mm=table.readDoubleLE(at+8+k*8)*scale;
      target[axis]=im.absolute?mm+wco[axis]:im.plan[axis]+mm;
    }
    im.checkSoftLimits(target);
    const rapid=kind===1;if(!rapid&&im.feed<=0)throw new GcodeError(22);
    const horizontal=Math.abs(target.x-im.plan.x)+Math.abs(target.y-im.plan.y)>1e-9;
    const b=makeMove(im.plan,target,{feedMmMin:im.feed,rapid,category:rapid?'rapid':horizontal?'cut':'plunge'},im.limits);
    if(!b)return;
    while(im.queue.length>=m.preset.plannerBlocks)yield;
    b.line=m.recorder.linesProcessed;im.queue.push(b);im.replanQueue();im.plan={...b.end};
  };
  const t0=performance.now();for(const l of lines)m.submit(l);m.runUntilIdle(opts.maxVirtualMs);const realMs=performance.now()-t0;
  const summary=buildSummary(m,{totalLines:lines.length,...(opts.source?{source:opts.source}:{})});
  const svg=renderTraceSvg(m.recorder,{summary,...opts.svg});return {machine:m,summary,svg,realMs,decodeMs,eligible,fastExecuted};
}
