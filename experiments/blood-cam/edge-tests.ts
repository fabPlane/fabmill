import { checkClearances,type ClearanceOptions,type ClearanceReport } from '../../packages/cam/src/dfm';
import type { Polygon } from '../../packages/cam/src/geometry';
import { nativeClearance,encodeClearance } from './codec';
import { isDeepStrictEqual } from 'node:util';
const binary=process.argv[2]!;
const sq=(x:number,y:number,w=1,h=w):Polygon=>({outer:[{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}],holes:[]});
const stable=({runtimeMs,...r}:ClearanceReport)=>r;
let cases=0;
function verify(c:Polygon[],o:ClearanceOptions){
 const a=stable(checkClearances(c,o)),b=stable(nativeClearance(binary,c,o));
 if(!isDeepStrictEqual(a,b)){console.error('edge mismatch',cases,JSON.stringify({a,b}));throw Error('parity mismatch');}
 cases++;
}
for(const gap of [0,.04999999,.05,.09999999,.1,.14999999,.15,.19999999,.2,.20000001,.24999999,.25,.25000001,1]){
 verify([sq(-1,-1),sq(gap,-1)],{toolDiameter:.2});
 verify([sq(-1,-1),sq(gap,-1)],{toolDiameter:.1,warnFactor:1.5,maxFindings:1});
}
verify([],{toolDiameter:.2}); {
 const p=sq(-1,-1,5),hole=sq(0,0,2);p.holes=[hole.outer.toReversed()];
 verify([p,sq(.25,.25,1.5)],{toolDiameter:.3});
 verify([p,sq(.25,.25,1.5)],{toolDiameter:.3,board:[sq(-10,-10,1)]});
 const b=sq(-2,-2,6);b.holes=[sq(0,0,2).outer.toReversed()];
 verify([sq(.1,.1,.4),sq(.6,.1,.4),sq(-1,-1,.4),sq(-.5,-1,.4)],{toolDiameter:.2,board:[b]});
}
// 30 deterministic, disjoint rectangular islands in randomized grid layouts.
for(let seed=1;seed<=30;seed++){
 let z=seed;const rand=()=>((z=(Math.imul(z,1664525)+1013904223)>>>0)/2**32);
 const c:Polygon[]=[];for(let i=0;i<18;i++){const x=(i%6)*1.4-5+rand()*.2;const y=Math.floor(i/6)*1.4-2+rand()*.2;c.push(sq(x,y,.9+rand()*.25,.9+rand()*.25));}
 verify(c,{toolDiameter:.2+rand()*.4,maxFindings:seed%2===0?6:500,...(seed%3===0?{board:[sq(-10,-10,20)]}:{})});
}
const good=encodeClearance([sq(0,0),sq(1.1,0)],{toolDiameter:.2});
const bads=[Buffer.alloc(0),good.subarray(0,good.length-1),Buffer.concat([good,Buffer.alloc(1)]),Buffer.from(good),Buffer.from(good),Buffer.from(good),Buffer.from(good)];
bads[3]!.write('NOPE',0);bads[4]!.writeUInt32LE(2,4);bads[5]!.writeDoubleLE(NaN,16);bads[6]!.writeUInt32LE(0,12);
for(const b of bads){const p=Bun.spawnSync({cmd:[binary],stdin:b,stdout:'pipe',stderr:'pipe'});if(p.exitCode===0||p.stdout.length!==0)throw Error('malformed frame accepted');}
console.log(`strict DFM report parity ${cases} cases; ${bads.length} malformed frame rejections`);
