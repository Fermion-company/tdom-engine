import {generate as normal} from './gen3-normal.mjs';
import {generate as switching} from './gen3-switch.mjs';
import {generate as long} from './gen3-long.mjs';

const legacy={normal,switch:switching,long};
export const modes=[...Object.keys(legacy),'walk','mix','fault'];
export function generate(seed,index,mode='mix'){
  if(legacy[mode])return legacy[mode](seed,index);
  let x=(seed+Math.imul(index+1,0x9e3779b9))>>>0;
  function rng(n){
    x=(x+0x6d2b79f5)>>>0;
    let t=Math.imul(x^(x>>>15),x|1);
    t^=t+Math.imul(t^(t>>>7),t|61);
    return ((t^(t>>>14))>>>0)%n;
  }
  const pick=a=>a[rng(a.length)], chance=(p)=>rng(100)<p;
  if(mode==='mix'&&chance(36))return pick([normal,switching,long])(seed,index+32);
  // A stateful walk, not a list of regression scripts. Weights vary between
  // books. No decisions depend on which side of the comparison is running.
  const count=3+rng(6),ram=pick([2,8,16]),events=['pages:'+count,'ram:'+ram,'memory:'+ram];
  const letter=()=>pick(['T','V','X','M','Z','本','字','Y','Q']);
  const focus=pick(['paging','edit','edit','placement','placement','lines','lines','read','press','stress']);
  const heavy=focus==='stress',paging=focus==='paging'||heavy,far=focus==='press';
  const one=paging||far||chance(20);
  const height=one?pick([750,800]):pick([1530,1620,1900]);
  const policy=focus==='read'||chance(6)?pick(['canonical-anchor','shipping-exact','structured']):'structured';
  events.push('height:'+height,'policy:'+policy);
  if(heavy){
    // Vary outline complexity independently of the wire length. The same
    // outline can be referenced by many glyphs on each decoded surface.
    events.push('cost:'+(ram===2?205+rng(74):Math.floor((ram*2**22*(0.55+rng(41)/100)-2200000)/13500)));
  }
  if(chance(far?80:22))events.push('ids:miss');
  if(mode==='fault')events.push('fault:'+pick(['text','page','rev'])+':'+pick([1,count,1+rng(count)]));
  let here=1,anchor=one?1:pick([1,2]),slot=heavy?0:rng(2);
  const size=pick([880,1000,1080,1160,1200,1280]);
  const go=n=>{events.push(pick(['wheel','wheel','scroll'])+':'+n);here=n;};
  const write=(n,s)=>events.push('write:'+n+':'+s+':'+letter());
  const other=n=>1+(n+rng(count-1))%count;
  const tick=()=>events.push('tick:'+pick([40,120,620,850,1100,2300]));
  const decode=()=>events.push(chance(12)?'decode:last':'decode');
  const weights=options=>{
    let k=rng(options.reduce((sum,[weight])=>sum+weight,0));
    for(const [weight,name] of options)if((k-=weight)<0)return name;
  };
  let edits=[],lastUndo=false,busy=false,earlyWrap=false,waiting=false;
  if(!one&&chance(9)){write(anchor,slot);edits.push(anchor);}
  events.push('open');
  const depth=4+rng(10)+(paging?5:0);
  for(let j=0;j<depth;j++){
    const away=anchor!==here,edited=edits.includes(anchor);
    const cold=focus==='read',flow=focus==='lines';
    const pressure=heavy&&away&&lastUndo&&edits.includes(here);
    const op=weights([
      [pressure?55:0,'onward'],
      [j===0?65:15,'decode'],[6,'tick'],[heavy?0:3,'resize'],
      [cold?0:!edited&&!lastUndo?65:paging&&lastUndo&&!busy?38:far&&away?1:10,'write'],
      [!cold&&!heavy&&edited&&!away&&!far?11:0,'other-block'],
      [edited&&away&&paging?58:edits.length&&!far?4:0,'undo'],
      [edited&&one&&!away?57:one&&!busy&&away&&!lastUndo?7:2,'go'],
      [!heavy&&paging&&away&&lastUndo&&!busy?30:0,'hold'],
      [busy&&away?42:0,'back'],[busy?8:0,'resume'],
      [!waiting&&(cold||far||focus==='placement')?36:!waiting&&!flow?5:0,'wait'],
      [flow&&edited?30:0,'wrap'],
      [j<2?0:paging?2:12,'finish']
    ]);
    if(op==='finish')break;
    if(op==='decode')decode();
    if(op==='tick')tick();
    if(op==='resize')events.push('resize:'+pick([800,1350,1620]));
    if(op==='write'||op==='other-block'){
      const n=paging||far?here:anchor;
      if(heavy)events.push('dense:'+n+':0:'+size);
      else write(n,op==='write'?slot:1-slot);
      edits.push(n);
    }
    if(op==='undo'){events.push('undo');lastUndo=edits.pop()===anchor;}
    if(op==='go')go(far?count:other(here));
    if(op==='onward'){
      const next=1+((here-1+1)%(count-1));
      go(next===1?count:next);
    }
    if(op==='hold'){events.push('hold-worker');busy=true;}
    if(op==='resume'){events.push('resume-worker');busy=false;}
    if(op==='back')go(anchor);
    if(op==='wait'){events.push('wait:'+(cold||chance(20)?'all':anchor));waiting=true;}
    if(op==='wrap'){events.push('wrap:'+anchor+':'+slot+':'+pick([1,3,3]));earlyWrap=true;}
    if(events.at(-1)?.startsWith('wheel:')||events.at(-1)?.startsWith('scroll:')){
      if(chance(80))decode();
    }
    if(chance(op==='onward'?82:14))tick();
  }
  if(chance(58))decode();
  if(chance(22))events.push('decode');
  events.push('finish');
  let drained=false,canonical=false,moved=false;
  const late=3+rng(10);
  for(let j=0;j<late;j++){
    const op=weights([
      [!drained?65:1,'drain'],[!drained?8:0,'advance'],[6,'tick'],[3,'resize'],
      [waiting&&!moved&&!far&&policy==='structured'&&drained?34:0,'move'],
      [waiting&&!far?6:0,'paint'],[earlyWrap||focus==='lines'?34:1,'wrap'],
      [!far||!canonical&&here!==count?12:1,'go'],
      [!canonical&&drained?(far?60:9):0,'canon'],
      [canonical&&policy==='structured'?(far?55:12):0,'key']
    ]);
    if(op==='drain'){events.push('drain');drained=true;}
    if(op==='advance')events.push('advance');
    if(op==='tick')tick();
    if(op==='resize')events.push('resize:'+pick([800,1080,1620]));
    if(op==='go')go(far?count:other(here));
    if(op==='move'){
      const dest=anchor<=2&&chance(80)?3-anchor:other(anchor);
      events.push(pick(['move','dest'])+':'+anchor+':'+dest+':'+slot);moved=true;
    }
    if(op==='paint')events.push('paint:'+anchor);
    if(op==='wrap')events.push('wrap:'+anchor+':'+slot+':'+pick([1,2,2,2,3]));
    if(op==='canon'){events.push('canon:'+(chance(80)?'near':'all'));canonical=true;}
    if(op==='key'){write(here,heavy?0:rng(2));drained=false;}
  }
  return events;
}
