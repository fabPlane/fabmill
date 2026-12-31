// Unchanged TS checkClearances fed the same FCAM frame as native, including
// a single binary decode before repetitions. Run only with validated fixtures.
import { readFileSync } from 'node:fs';
import { checkClearances,type ClearanceReport } from '../../packages/cam/src/dfm';
import type { Polygon } from '../../packages/cam/src/geometry';
const b=readFileSync(0);let at=0;
const u=()=>{const v=b.readUInt32LE(at);at+=4;return v;};const f=()=>{const v=b.readDoubleLE(at);at+=8;return v;};
if(b.toString('ascii',0,4)!=='FCAM')throw Error('invalid magic');at=4;
if(u()!==1||u()!==b.length-12)throw Error('invalid frame');const reps=u(),toolDiameter=f(),warnFactor=f(),maxFindings=u();
const ring=()=>{const n=u();return Array.from({length:n},()=>({x:f(),y:f()}));};
const polys=():Polygon[]=>Array.from({length:u()},()=>({outer:ring(),holes:Array.from({length:u()},ring)}));
const copper=polys(),board=polys();if(at!==b.length||reps<1||reps>1000)throw Error('invalid frame');
let report:ClearanceReport|undefined;
for(let i=0;i<reps;i++)report=checkClearances(copper,{toolDiameter,warnFactor,maxFindings,board});
const {runtimeMs,...stable}=report!;console.log(JSON.stringify(stable));
