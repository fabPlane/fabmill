import { parseGcodeLine } from '../../packages/core/src/gcode';
export interface SimpleMotion { kind:0|1|2; flags:number; values:[number,number,number,number] }
const fallback=():SimpleMotion=>({kind:0,flags:0,values:[0,0,0,0]});
const token=/^([XYZF])([-+]?(?:\d+\.?\d*|\.\d+))$/;
export function decodeSimple(line:string):SimpleMotion {
  if(!line.startsWith('G0 ')&&!line.startsWith('G1 '))return fallback();
  const kind=line[1]==='0'?1:2;let flags=0;const values:[number,number,number,number]=[0,0,0,0];
  for(const word of line.slice(3).split(' ')){
    const m=token.exec(word);if(!m)return fallback();const i='XYZF'.indexOf(m[1]!);if(flags&(1<<i))return fallback();
    const v=Number(m[2]);if(!Number.isFinite(v)||Math.abs(v)>10_000_000)return fallback();flags|=1<<i;values[i]=v;
  }
  return flags&7?{kind,flags,values}:fallback();
}
export function inputFrame(lines:readonly string[]):Buffer {
  const lengths=lines.map(l=>Buffer.byteLength(l,'utf8'));const bytes=16+lengths.reduce((a,b)=>a+4+b,0);
  if(lines.length>1_000_000||lengths.some(n=>n>100000)||bytes>64*1024*1024)throw Error('FSIM input bound');
  const b=Buffer.allocUnsafe(bytes);b.write('FSIM',0);b.writeUInt32LE(1,4);b.writeUInt32LE(bytes-12,8);b.writeUInt32LE(lines.length,12);let at=16;
  for(let i=0;i<lines.length;i++){const n=lengths[i]!;b.writeUInt32LE(n,at);at+=4;b.write(lines[i]!,at,n,'utf8');at+=n;}
  return b;
}
export function decodeNative(lines:readonly string[],binary:string):Buffer {
  if(!binary.startsWith('/'))throw Error('explicit absolute experimental binary required');
  const p=Bun.spawnSync({cmd:[binary],stdin:inputFrame(lines),stdout:'pipe',stderr:'pipe',timeout:30000});
  if(p.exitCode!==0||p.signalCode)throw Error(`FSIM worker failed exit ${p.exitCode} ${p.signalCode}`);
  const b=p.stdout;if(b.length!==16+lines.length*40||b.toString('ascii',0,4)!=='FSIM'||b.readUInt32LE(4)!==1||b.readUInt32LE(8)!==b.length-12||b.readUInt32LE(12)!==lines.length)throw Error('invalid FSIM output frame');
  for(let i=0;i<lines.length;i++){
    const at=16+i*40;const kind=b.readUInt32LE(at),flags=b.readUInt32LE(at+4);
    if(kind>2||flags>15||(kind===0&&flags!==0)||(kind!==0&&!(flags&7))||(kind===1&&!lines[i]!.startsWith('G0 '))||(kind===2&&!lines[i]!.startsWith('G1 ')))throw Error('invalid FSIM record');
    for(let k=0;k<4;k++){const v=b.readDoubleLE(at+8+k*8);if(!Number.isFinite(v)||Math.abs(v)>10_000_000||(!(flags&(1<<k))&&v!==0))throw Error('invalid FSIM number');}
  }
  return b;
}
export function decodeTS(lines:readonly string[]):Buffer {
  const b=Buffer.alloc(16+lines.length*40);b.write('FSIM',0);b.writeUInt32LE(1,4);b.writeUInt32LE(b.length-12,8);b.writeUInt32LE(lines.length,12);
  for(let n=0;n<lines.length;n++){const rec=decodeSimple(lines[n]!);const at=16+n*40;b.writeUInt32LE(rec.kind,at);b.writeUInt32LE(rec.flags,at+4);for(let k=0;k<4;k++)b.writeDoubleLE(rec.values[k]!,at+8+k*8);}
  return b;
}
export function verifyDecoded(lines:readonly string[],native:Buffer):number {
  if(!native.equals(decodeTS(lines)))throw Error('native/TS batch records differ');let eligible=0;
  for(let i=0;i<lines.length;i++){const at=16+i*40;const kind=native.readUInt32LE(at);if(!kind)continue;eligible++;
    const p=parseGcodeLine(lines[i]!);const g=p.words.find(w=>w.letter==='G');if(p.comments.length||p.system!==undefined||g?.value!==kind-1)throw Error('native classification inconsistent with original parser');
    const flags=native.readUInt32LE(at+4);for(let k=0;k<4;k++){const word=p.words.find(w=>w.letter==='XYZF'[k]);if(!!word!==!!(flags&(1<<k))||(word&&!Object.is(word.value,native.readDoubleLE(at+8+k*8))))throw Error('numeric parser mismatch');}
  }
  return eligible;
}
