// A stay at a single bowl may contain several feeding bouts separated by
// head lifts. Never pool different visits, stations or recordings.
export const headDownRule=Object.freeze({seconds:20,windowSeconds:60});

// Spans are ordered, disjoint, and half-open. The maximum overlap of a
// rolling window with their union occurs at a span end or the cutoff.
export function bestHeadDownSeconds(spans=[],opens=-Infinity,cutoff=Infinity) {
  const windowMs=headDownRule.windowSeconds*1000;
  let best=0,total=0,left=0;
  const ranges=spans.map(({start,end})=>[Math.max(opens,Date.parse(start)),
    Math.min(cutoff,Date.parse(end))]).filter(([from,to])=>to>from);
  for(const [from,to] of ranges) {
    total+=to-from;
    const edge=to-windowMs;
    while(ranges[left][1]<=edge) {
      total-=ranges[left][1]-ranges[left][0];
      left++;
    }
    const outside=Math.max(0,edge-ranges[left][0]);
    best=Math.max(best,total-outside);
  }
  return Math.floor(best/1000);
}

export function feedingEvidence(visit,opens,monitoringEnds,now) {
  if(visit.activity!=='EATING_DRY') return null;
  const bites=visit.intake.map(Date.parse).filter(t=>t>=opens && t<=now && t<monitoringEnds);
  if(new Set(bites).size>=2) return 'bites';
  return bestHeadDownSeconds(visit.headDown,opens,Math.min(now,monitoringEnds))>=headDownRule.seconds?'headDown':null;
}
