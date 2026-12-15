import {describe,expect,it,vi} from 'vitest';
import {ZoomConnector,ZoomObservedConflict,ZoomHttp,ZoomApiError,parseZoomJson,instancePath} from '../src/zoom.js';
import type {ZoomSettingsV1} from '../src/zoom.js';
const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main',actorId:'actor-a'};
const ref={connectionId:'connection-a',providerSessionId:'90071992547409931234'};
const meeting=(overrides:Record<string,unknown>={})=>({id:ref.providerSessionId,type:2,topic:'Global session',agenda:'Practice together',
  start_time:'2026-11-01T05:30:00Z',duration:60,timezone:'America/New_York',
  start_url:'https://private-host-link.example.test',join_url:'https://private-join.example.test',password:'not-public',
  settings:{approval_type:1,registration_type:1,waiting_room:true},...overrides});
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
function harness(handler:(url:URL,init:RequestInit)=>Promise<Response>|Response) {
  const fetcher=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>handler(new URL(String(input)),init!));
  const access={token:vi.fn(async()=>({accessToken:'synthetic-private-token',hostUserId:'host-a',accountId:'account-a'}))};
  const connector=new ZoomConnector(new ZoomHttp(access,fetcher as typeof fetch));
  return {connector,fetcher,access};
}
describe('Zoom provider transport',()=>{
  it('importExisting preserves exact IDs, paginates discovery and performs zero creates/sends',async()=>{
    const h=harness(url=>url.pathname.endsWith('/meetings')?json({meetings:[meeting()],...(url.searchParams.has('next_page_token')?{}:{next_page_token:'next-a'})}):json(meeting()));
    const first=await h.connector.listImportable(ctx,ref.connectionId);
    const second=await h.connector.listImportable(ctx,ref.connectionId,first.nextCursor);
    expect(first.items[0]?.ref.providerSessionId).toBe(ref.providerSessionId);
    expect(second.nextCursor).toBeUndefined();
    for(const call of h.fetcher.mock.calls)expect(call[1]?.method).toBe('GET');
    const snapshot=await h.connector.read(ctx,ref);
    expect(JSON.stringify(snapshot)).not.toMatch(/private-host|private-join|not-public|synthetic-private-token/);
  });
  it('idPrecision parses API int64 source exactly instead of stringifying an already-rounded number',()=>{
    expect(parseZoomJson('{"id":90071992547409931234,"count":42,"label":"90071992547409931234"}')).toEqual({id:ref.providerSessionId,count:42,label:ref.providerSessionId});
  });
  it('returned recurring occurrences retain provider IDs and UTC times across DST without expanding rules',async()=>{
    const h=harness(()=>json(meeting({type:8,occurrences:[
      {occurrence_id:'after-dst',start_time:'2026-11-08T06:30:00Z',duration:60,status:'available'},
      {occurrence_id:'before-dst',start_time:'2026-11-01T05:30:00Z',duration:60,status:'available'},
    ]})));
    const snapshot=await h.connector.read(ctx,ref);
    expect(snapshot.occurrences).toHaveLength(2);
    expect(snapshot.occurrences.find(o=>o.providerOccurrenceId==='after-dst')?.startUtc).toBe('2026-11-08T06:30:00.000Z');
  });
  it('concurrentEdit rejects stale observed revisions without a write and exposes an intervening read-back change',async()=>{
    let reads=0;
    const h=harness((_url,init)=>init.method==='PATCH'?new Response(null,{status:204}):json(meeting({topic:++reads<3?'Global session':'Changed by host'})));
    await expect(h.connector.update(ctx,ref,{scope:'series',expectedRevision:'old',common:{title:'New title'}})).rejects.toBeInstanceOf(ZoomObservedConflict);
    expect(h.fetcher.mock.calls.filter(c=>c[1]?.method==='PATCH')).toHaveLength(0);
    const current=await h.connector.read(ctx,ref);
    // Reset read fixture so the fresh preflight matches, then host edits before readback.
    reads=1;
    await expect(h.connector.update(ctx,ref,{scope:'series',expectedRevision:current.revision,common:{title:'New title'}})).rejects.toBeInstanceOf(ZoomObservedConflict);
    expect(h.fetcher.mock.calls.filter(c=>c[1]?.method==='PATCH')).toHaveLength(1);
  });
  it('successful occurrence edits use occurrence_id and do not modify the entire series',async()=>{
    let start='2026-11-01T05:30:00Z';
    const h=harness((url,init)=>{
      if(init.method==='PATCH'){
        expect(url.searchParams.get('occurrence_id')).toBe('occ-a');
        const body=JSON.parse(String(init.body));
        expect(body.start_time).toBe('2026-11-01T06:30:00Z');
        start=body.start_time;return new Response(null,{status:204});
      }
      return json(meeting({start_time:start}));
    });
    const target={...ref,providerOccurrenceId:'occ-a'};
    const before=await h.connector.read(ctx,target);
    const result=await h.connector.update(ctx,target,{scope:'occurrence',expectedRevision:before.revision,
      common:{startUtc:'2026-11-01T06:30:00.000Z',endUtc:'2026-11-01T07:30:00Z'}});
    expect(result).toMatchObject({state:'confirmed',value:{common:{startUtc:'2026-11-01T06:30:00.000Z',endUtc:'2026-11-01T07:30:00.000Z'}}});
  });
  it('matches the organizer revision against the series and writes only the selected occurrence',async()=>{
    const a={occurrence_id:'occ-a',start_time:'2026-11-01T05:30:00Z',duration:60,status:'available'};
    const b={occurrence_id:'occ-b',start_time:'2026-11-08T06:30:00Z',duration:60,status:'available'};
    const moved='2026-11-02T06:30:00Z';
    let occurrences=[a,b];
    const h=harness((url,init)=>{
      const selected=url.searchParams.get('occurrence_id');
      if(init.method==='PATCH'){
        expect(selected).toBe(a.occurrence_id);
        const {start_time}=JSON.parse(String(init.body));
        expect([a.start_time,moved]).toContain(start_time);
        occurrences=[{...a,start_time},b];
        return new Response(null,{status:204});
      }
      const target=occurrences.find(row=>row.occurrence_id===selected);
      return json(meeting({type:8,occurrences,...(target?{start_time:target.start_time}:{})}));
    });
    const revision=(await h.connector.read(ctx,ref)).revision;
    const target={...ref,providerOccurrenceId:a.occurrence_id};
    const edit={scope:'occurrence',expectedRevisionScope:'series',expectedRevision:revision,common:{startUtc:moved}} as const;

    // Even a current revision is insufficient if the target is not in the scoped series.
    await expect(h.connector.update(ctx,{...target,providerOccurrenceId:'other-series'},edit)).rejects.toBeInstanceOf(ZoomObservedConflict);
    occurrences=[{...a,status:'deleted'},b];
    const cancelledRevision=(await h.connector.read(ctx,ref)).revision;
    await expect(h.connector.update(ctx,target,{...edit,expectedRevision:cancelledRevision})).rejects.toBeInstanceOf(ZoomObservedConflict);
    await expect(h.connector.update(ctx,target,edit)).rejects.toBeInstanceOf(ZoomObservedConflict);
    expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(0);

    occurrences=[a,b];
    const changed=await h.connector.update(ctx,target,edit);
    expect(changed).toMatchObject({state:'confirmed',value:{common:{startUtc:'2026-11-02T06:30:00.000Z'}}});
    expect(occurrences[1]).toEqual(b);
    await expect(h.connector.update(ctx,target,edit)).rejects.toBeInstanceOf(ZoomObservedConflict);
    expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(1);
    const current=(await h.connector.read(ctx,ref)).revision;
    const movedEarlier=await h.connector.update(ctx,target,{...edit,expectedRevision:current,common:{startUtc:a.start_time}});
    expect(movedEarlier).toMatchObject({state:'confirmed',value:{common:{startUtc:'2026-11-01T05:30:00.000Z'}}});
    expect(occurrences).toEqual([a,b]);
    expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(2);
  });
  it('normalizes the projected single ID only for a current one-off',async()=>{
    let zoom=meeting();
    const h=harness((url,init)=>{
      expect(url.searchParams.has('occurrence_id')).toBe(false);
      if(init.method==='PATCH'){
        zoom={...zoom,...JSON.parse(String(init.body))};
        return new Response(null,{status:204});
      }
      return json(zoom);
    });
    const localOccurrence={...ref,providerOccurrenceId:'single'};
    const edit={scope:'occurrence',expectedRevisionScope:'series',common:{title:'Renamed'}} as const;
    for(const restricted of [meeting({type:8,occurrences:[]}),meeting({type:2,status:'deleted'})]){
      zoom=restricted;
      const current=await h.connector.read(ctx,ref);
      await expect(h.connector.update(ctx,localOccurrence,{...edit,expectedRevision:current.revision})).rejects.toBeInstanceOf(ZoomObservedConflict);
    }
    expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(0);
    zoom=meeting();
    const current=await h.connector.read(ctx,ref);
    expect(await h.connector.update(ctx,localOccurrence,{...edit,expectedRevision:current.revision})).toMatchObject({
      state:'confirmed',value:{common:{title:'Renamed'}},
    });
    expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(1);
  });
  it.each(['correct','wrong-meeting','wrong-occurrence','duplicate-occurrence','deleted-occurrence',
    'deleted-parent','wrong-reported-occurrence'] as const)
  ('checks a targeted update readback against the exact meeting and date (%s)',async variant=>{
    const previous='2026-11-01T05:30:00Z';
    const moved='2026-11-02T05:30:00Z';
    const a={occurrence_id:'occ-a',start_time:previous,duration:60,status:'available'};
    const b={occurrence_id:'occ-b',start_time:'2026-11-08T06:30:00Z',duration:60,status:'available'};
    let written=false;
    const h=harness((url,init)=>{
      if(init.method==='PATCH'){
        expect(url.searchParams.get('occurrence_id')).toBe(a.occurrence_id);
        written=true;
        return new Response(null,{status:204});
      }
      if(!written)return json(meeting({type:8,occurrences:[a,b]}));
      expect(url.searchParams.get('occurrence_id')).toBe(a.occurrence_id);
      const updated={...a,start_time:moved,status:variant==='deleted-occurrence'?'deleted':'available'};
      const occurrences=variant==='wrong-occurrence'?[a,{...b,start_time:moved}]:
        variant==='duplicate-occurrence'?[updated,{...b,occurrence_id:a.occurrence_id}]:[updated,b];
      return json(meeting({type:8,start_time:moved,occurrences,
        ...(variant==='wrong-meeting'?{id:'12345678901'}:{}),
        ...(variant==='deleted-parent'?{status:'deleted'}:{}),
        ...(variant==='wrong-reported-occurrence'?{occurrences:[],occurrence_id:'occ-b'}:{})}));
    });
    const before=await h.connector.read(ctx,ref);
    const result=await h.connector.update(ctx,{...ref,providerOccurrenceId:a.occurrence_id},{
      scope:'occurrence',expectedRevisionScope:'series',expectedRevision:before.revision,common:{startUtc:moved},
    });
    expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(1);
    if(variant==='correct'){
      expect(result).toMatchObject({state:'confirmed',value:{ref,
        occurrences:[expect.objectContaining({startUtc:'2026-11-02T05:30:00.000Z'}),
          expect.objectContaining({providerOccurrenceId:b.occurrence_id,startUtc:'2026-11-08T06:30:00.000Z'})]}});
    }else expect(result).toMatchObject({state:'uncertain',operationId:expect.any(String)});
  });
  it.each(['correct','anchor-only','partial','duplicate-id','deleted-duplicate','missing-plan'] as const)
  ('only confirms a fixed-time series move after verifying all planned dates (%s)',async variant=>{
    const original=['2026-11-01T05:30:00Z','2026-11-08T05:30:00Z'];
    const expected=['2026-11-01T06:30:00Z','2026-11-08T06:30:00Z'];
    const row=(starts:string[],prefix:string)=>starts.map((start_time,index)=>({
      occurrence_id:prefix+index,start_time,duration:60,status:'available',
    }));
    const recurrence={type:2,repeat_interval:1,weekly_days:'1',end_times:2} as const;
    let written=false;
    const h=harness((url,init)=>{
      expect(url.searchParams.has('occurrence_id')).toBe(false);
      if(init.method==='PATCH'){
        expect(JSON.parse(String(init.body))).toEqual({start_time:expected[0],duration:60,recurrence});
        written=true;return new Response(null,{status:204});
      }
      const scheduled=variant==='anchor-only'?row(original,'old'):
        variant==='partial'?row([expected[0]!,original[1]!],'partial'):row(expected,'new');
      if(variant==='duplicate-id')scheduled[1]!.occurrence_id=scheduled[0]!.occurrence_id;
      if(variant==='deleted-duplicate')scheduled.push({...scheduled[0]!,status:'deleted'});
      return json(meeting({type:8,timezone:'UTC',recurrence,
        start_time:written?expected[0]:original[0],occurrences:written?scheduled:row(original,'old')}));
    });
    const before=await h.connector.read(ctx,ref);
    const result=h.connector.update(ctx,ref,{scope:'series',expectedRevision:before.revision,
      common:{startUtc:expected[0]!,endUtc:'2026-11-01T07:30:00Z'},providerSettings:{recurrence},
      ...(variant==='missing-plan'?{}:{expectedOccurrences:expected.map(startUtc=>({
        startUtc,endUtc:new Date(Date.parse(startUtc)+3600000).toISOString(),
      }))})});
    if(variant==='missing-plan'){
      await expect(result).rejects.toThrow('requires all expected occurrence windows');
      expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(0);
    }else{
      expect(await result).toMatchObject({state:variant==='correct'?'confirmed':'uncertain'});
      expect(h.fetcher.mock.calls.filter(call=>call[1]?.method==='PATCH')).toHaveLength(1);
    }
  });
  it('lostCreate is uncertain with one POST and never automatically retries',async()=>{
    const h=harness(()=>{throw new Error('synthetic response lost after commit');});
    const result=await h.connector.create(ctx,{connectionId:ref.connectionId,
      common:{title:'One call',kind:'meeting',startUtc:'2026-11-01T05:30:00Z',endUtc:'2026-11-01T06:30:00Z',timezone:'UTC'},
      providerSettings:{version:1,hostUserId:'host-a'}});
    expect(result.state).toBe('uncertain');expect(h.fetcher).toHaveBeenCalledTimes(1);
  });
  it('outage reports errors instead of synthesizing empty sessions and redacts response bodies',async()=>{
    const h=harness(()=>json({error:'synthetic-private-token',url:'https://private-host-link.example.test'},401));
    await expect(h.connector.read(ctx,ref)).rejects.toMatchObject({status:401,code:'grant-disconnected'});
    try{await h.connector.read(ctx,ref);}catch(error){expect(String(error)).not.toMatch(/synthetic-private-token|private-host/);}
  });
  it.each([
    ['GET','headers',{code:'network-unavailable'}],
    ['GET','body',{code:'invalid-response'}],
    ['POST','headers',{name:'ZoomTransportUncertain'}],
    ['PATCH','body',{name:'ZoomTransportUncertain'}],
    ['DELETE','headers',{name:'ZoomTransportUncertain'}],
  ] as const)('stops a stalled %s while waiting for %s without retrying',async(method,stage,outcome)=>{
    const deadline=new AbortController();
    const timeout=vi.spyOn(AbortSignal,'timeout').mockReturnValue(deadline.signal);
    let captureSignal!:(signal:AbortSignal|null|undefined)=>void;
    const started=new Promise<AbortSignal|null|undefined>(resolve=>{captureSignal=resolve;});
    const grant={accessToken:'synthetic-token',hostUserId:'host-a',accountId:'account-a'};
    const refreshRejectedAccessToken=vi.fn(async()=>grant);
    const fetcher=vi.fn<typeof fetch>(async(_url,init)=>{
      const signal=init?.signal;
      captureSignal(signal);
      if(stage==='headers')return new Promise<Response>((_resolve,reject)=>{
        signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
      return new Response(new ReadableStream({
        start(stream){signal?.addEventListener('abort',()=>stream.error(signal.reason),{once:true});},
      }));
    });
    const http=new ZoomHttp({token:async()=>grant,refreshRejectedAccessToken},fetcher);
    try{
      const pending=expect(http.request(ctx,ref.connectionId,'/meetings/'+ref.providerSessionId,method))
        .rejects.toMatchObject(outcome);
      expect(await started).toBe(deadline.signal);
      deadline.abort(new DOMException('Synthetic timeout','TimeoutError'));
      await pending;
      expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(refreshRejectedAccessToken).not.toHaveBeenCalled();
    }finally{timeout.mockRestore();}
  });
  it('retries a read once when Zoom rejects the access token and never loops on a rejected replacement',async()=>{
    const token={accessToken:'original',hostUserId:'host-a',accountId:'account-a'};
    const refreshRejectedAccessToken=vi.fn(async()=>({...token,accessToken:'replacement'}));
    const fetcher=vi.fn<typeof fetch>(async()=>json({code:124},401));
    const http=new ZoomHttp({token:async()=>token,refreshRejectedAccessToken},fetcher);
    await expect(http.request(ctx,ref.connectionId,'/meetings/'+ref.providerSessionId)).rejects.toMatchObject({status:401,code:'grant-disconnected'});
    expect(refreshRejectedAccessToken).toHaveBeenCalledExactlyOnceWith(ctx,ref.connectionId,token);
    expect(fetcher.mock.calls.map(([,init])=>new Headers(init?.headers).get('Authorization')))
      .toEqual(['Bearer original','Bearer replacement']);
  });
  it.each(['accountId','hostUserId'] as const)('does not retry with a replacement Zoom %s',async(field)=>{
    const token={accessToken:'original',hostUserId:'host-a',accountId:'account-a'};
    const refreshRejectedAccessToken=vi.fn(async()=>({...token,[field]:'replacement-binding',accessToken:'replacement'}));
    const fetcher=vi.fn<typeof fetch>(async()=>json({code:124},401));
    const http=new ZoomHttp({token:async()=>token,refreshRejectedAccessToken},fetcher);
    await expect(http.request(ctx,ref.connectionId,'/meetings/'+ref.providerSessionId)).rejects.toMatchObject({code:'grant-disconnected'});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([['PATCH',401,124],['GET',401,4700],['GET',403,124]] as const)('does not refresh or replay %s for HTTP %s and code %s',async(method,status,code)=>{
    const token={accessToken:'original',hostUserId:'host-a',accountId:'account-a'};
    const refreshRejectedAccessToken=vi.fn(async()=>({...token,accessToken:'replacement'}));
    const fetcher=vi.fn<typeof fetch>(async()=>json({code},status));
    const http=new ZoomHttp({token:async()=>token,refreshRejectedAccessToken},fetcher);
    await expect(http.request(ctx,ref.connectionId,'/meetings/'+ref.providerSessionId,method)).rejects.toMatchObject({status});
    expect(refreshRejectedAccessToken).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('registration reads actual pending/approval state and preserves selected provider email',async()=>{
    const h=harness((_url,init)=>init.method==='POST'?json({registrant_id:'reg-a',join_url:'https://private-link.example.test'},201):json({id:'reg-a',email:'selected@example.test',status:'pending',join_url:'https://private-link.example.test'}));
    const result=await h.connector.register(ctx,{ref,personId:'person-a',email:'selected@example.test',displayName:'First Last',scope:'series',idempotencyKey:'request-a'});
    expect(result).toMatchObject({state:'confirmed',value:{state:'pending',email:'selected@example.test',ref:{providerRegistrantId:'reg-a'}}});
  });
  it('confirms a later-occurrence registration from its scoped roster, preserving the personal link', async () => {
    const occurrence = { ...ref, providerOccurrenceId: 'later-date' };
    const email = 'selected@example.test';
    const link = 'https://zoom.example.test/j/synthetic?tk=personal&pwd=embedded';
    const h = harness((url, init) => {
      expect(url.pathname).toBe('/v2/meetings/' + ref.providerSessionId + '/registrants');
      if (init.method === 'POST') {
        expect(url.searchParams.get('occurrence_ids')).toBe('later-date');
        return json({ registrant_id: 'reg-a', join_url: link }, 201);
      }
      expect(url.searchParams.get('occurrence_id')).toBe('later-date');
      expect(url.searchParams.get('status')).toBe('approved');
      return url.searchParams.has('next_page_token')
        ? json({ registrants: [{ id: 'reg-a', email, status: 'approved', join_url: link }] })
        : json({ registrants: [{ id: 'reg-sibling', email, status: 'approved' }], next_page_token: 'page-two' });
    });
    await expect(h.connector.register(ctx, {
      ref: occurrence, personId: 'person-a', email, displayName: 'First Last',
      scope: 'occurrence', idempotencyKey: 'request-a',
    })).resolves.toEqual({
      state: 'confirmed',
      value: { ref: { ...occurrence, providerRegistrantId: 'reg-a' }, email, state: 'approved', joinUrl: link },
    });
    expect(h.fetcher.mock.calls.map(call => call[1]?.method)).toEqual(['POST', 'GET', 'GET']);
  });

  it('leaves the write uncertain when the scoped roster binds the returned ID to a different email', async () => {
    const occurrence = { ...ref, providerOccurrenceId: 'later-date' };
    const h = harness((_url, init) => init.method === 'POST'
      ? json({ registrant_id: 'reg-a', join_url: 'https://zoom.example.test/j/private' }, 201)
      : json({ registrants: [{ id: 'reg-a', email: 'other@example.test', status: 'approved' }] }));
    await expect(h.connector.register(ctx, {
      ref: occurrence, personId: 'person-a', email: 'selected@example.test',
      displayName: 'First Last', scope: 'occurrence', idempotencyKey: 'request-a',
    })).resolves.toMatchObject({ state: 'uncertain' });
    expect(h.fetcher.mock.calls.map(call => call[1]?.method)).toEqual(['POST', 'GET']);
  });

  it('registrant import paginates approved, pending and denied states without creating registrants',async()=>{
    const statuses:string[]=[];const h=harness((url,init)=>{
      expect(init.method).toBe('GET');const status=url.searchParams.get('status')!;statuses.push(status);
      return json({registrants:[{id:'reg-'+status,email:'recipient@example.test',status}]});
    });
    let page=await h.connector.listRegistrants(ctx,ref);
    expect(page.items[0]?.state).toBe('approved');
    page=await h.connector.listRegistrants(ctx,ref,page.nextCursor);
    expect(page.items[0]?.state).toBe('pending');
    page=await h.connector.listRegistrants(ctx,ref,page.nextCursor);
    expect(page.items[0]?.state).toBe('rejected');expect(page.nextCursor).toBeUndefined();
    expect(statuses).toEqual(['approved','pending','denied']);
  });
  it('actual-instance endpoints use the UUID, double-encode required UUIDs and preserve unknown participants',async()=>{
    const paths:string[]=[];const h=harness(url=>{paths.push(url.pathname);return json({participants:[{id:'',name:'Guest',join_time:'2026-11-01T05:30:00Z'}]});});
    const page=await h.connector.attendance(ctx,{...ref,providerInstanceId:'/uuid//one=='});
    expect(instancePath('/uuid//one==')).toBe('%252Fuuid%252F%252Fone%253D%253D');
    expect(paths[0]).toContain(instancePath('/uuid//one=='));
    expect(page.items[0]?.providerParticipantId).toMatch(/^observation:/);
  });
  it('rejects a host outside the connection grant before creating a call',async()=>{
    const h=harness(()=>json(meeting()));
    await expect(h.connector.create(ctx,{connectionId:ref.connectionId,
      common:{title:'Call',kind:'meeting',startUtc:'2026-11-01T05:30:00Z',endUtc:'2026-11-01T06:30:00Z',timezone:'UTC'},
      providerSettings:{version:1,hostUserId:'other-host'} satisfies ZoomSettingsV1})).rejects.toThrow('outside');
    expect(h.fetcher).not.toHaveBeenCalled();
  });
});

it('creates a scheduled test meeting with a bound host and returns a credential-free snapshot',async()=>{
  const h=harness((url,init)=>{
    expect(url.pathname).toBe('/v2/users/host-a/meetings');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toMatchObject({type:2,topic:'Global session',duration:60,start_time:'2026-11-01T05:30:00Z',timezone:'America/New_York'});
    return json(meeting(),201);
  });
  const result=await h.connector.create(ctx,{connectionId:ref.connectionId,
    common:{title:'Global session',kind:'meeting',startUtc:'2026-11-01T05:30:00Z',endUtc:'2026-11-01T06:30:00Z',timezone:'America/New_York'},
    providerSettings:{version:1,hostUserId:'host-a'}});
  expect(result).toMatchObject({state:'confirmed',value:{ref,common:{title:'Global session',startUtc:'2026-11-01T05:30:00.000Z'}}});
  expect(JSON.stringify(result)).not.toMatch(/private-host|private-join|not-public/);
});

it.each(['001','0000001'])('rejects nonzero fractional seconds .%s before sending a mutating request',async(fraction)=>{
  const h=harness(()=>json(meeting(),201));
  await expect(h.connector.create(ctx,{connectionId:ref.connectionId,
    common:{title:'Global session',kind:'meeting',startUtc:'2026-11-01T05:30:00.'+fraction+'Z',endUtc:'2026-11-01T06:30:00.'+fraction+'Z',timezone:'America/New_York'},
    providerSettings:{version:1,hostUserId:'host-a'}})).rejects.toThrow('Zoom start_time requires whole UTC seconds');
  expect(h.fetcher).not.toHaveBeenCalled();
});

it('cancels the selected occurrence and registrant without removing the series or sending provider reminders',async()=>{
  const deleted:URL[]=[];
  const h=harness((url,init)=>{
    if(init.method==='GET')return json(meeting());
    expect(init.method).toBe('DELETE');
    deleted.push(url);
    return new Response(null,{status:204});
  });
  const exact={...ref,providerOccurrenceId:'occurrence-a'};
  await expect(h.connector.cancel(ctx,exact,'occurrence')).resolves.toMatchObject({state:'confirmed',value:{ref:exact,cancelled:true}});
  await expect(h.connector.cancelRegistration(ctx,{...exact,providerRegistrantId:'registrant-a'})).resolves.toMatchObject({state:'confirmed'});
  expect(deleted.map(url=>[url.pathname,url.searchParams.get('occurrence_id')])).toEqual([
    ['/v2/meetings/'+ref.providerSessionId,'occurrence-a'],
    ['/v2/meetings/'+ref.providerSessionId+'/registrants/registrant-a','occurrence-a'],
  ]);
  expect(deleted[0]!.searchParams.get('cancel_meeting_reminder')).toBe('false');
  expect(deleted[0]!.searchParams.get('schedule_for_reminder')).toBe('false');
});

it('paginates actual attendance by meeting UUID and preserves individual join and leave times',async()=>{
  const instance={connectionId:ref.connectionId,providerSessionId:ref.providerSessionId,providerInstanceId:'/actual//instance=='};
  const h=harness((url,init)=>{
    expect(init.method).toBe('GET');
    expect(url.pathname).toBe('/v2/past_meetings/'+instancePath(instance.providerInstanceId)+'/participants');
    const later=url.searchParams.get('next_page_token')==='page-2';
    return json({participants:[{id:later?'participant-2':'participant-1',user_email:'guest@example.test',
      join_time:'2026-11-01T05:43:00Z',leave_time:'2026-11-01T06:09:00Z'}],
      ...(later?{}:{next_page_token:'page-2'})});
  });
  const first=await h.connector.attendance(ctx,instance);
  expect(first.items[0]).toMatchObject({providerParticipantId:'participant-1',joinedAt:'2026-11-01T05:43:00Z',leftAt:'2026-11-01T06:09:00Z'});
  const next=await h.connector.attendance(ctx,instance,first.nextCursor);
  expect(next.items[0]?.providerParticipantId).toBe('participant-2');
  expect(next.nextCursor).toBeUndefined();
});

it('double-encodes any slash in a past-meeting participant UUID and single-encodes an internal slash for recordings',async()=>{
  const uuid='uuid/one==';
  const paths:string[]=[];
  const h=harness(url=>{paths.push(url.pathname);return json({participants:[],recording_files:[]});});
  const instance={...ref,providerInstanceId:uuid};
  await h.connector.attendance(ctx,instance);
  await h.connector.recordings(ctx,instance);
  expect(instancePath(uuid)).toBe(encodeURIComponent(uuid));
  expect(paths).toEqual([
    '/v2/past_meetings/'+encodeURIComponent(encodeURIComponent(uuid))+'/participants',
    '/v2/meetings/'+encodeURIComponent(uuid)+'/recordings',
  ]);
});

it('keeps playable recording metadata when Zoom includes caption or timeline files without IDs',async()=>{
  const instance={connectionId:ref.connectionId,providerSessionId:ref.providerSessionId,providerInstanceId:'/actual//instance=='};
  const h=harness((url,init)=>{
    expect(init.method).toBe('GET');
    expect(url.pathname).toBe('/v2/meetings/'+instancePath(instance.providerInstanceId)+'/recordings');
    return json({recording_play_passcode:'example-private-passcode',download_access_token:'example-private-token',
      recording_files:[
        {id:'recording-a',file_type:'MP4',status:'completed',play_url:'https://private.example.test/video'},
        {file_type:'CC',download_url:'https://private.example.test/captions'},
        {file_type:'TIMELINE',download_url:'https://private.example.test/timeline'},
      ]});
  });
  const result=await h.connector.recordings(ctx,instance);
  expect(result).toEqual({items:[{id:'recording-a',providerInstanceId:instance.providerInstanceId,state:'available'}]});
  expect(JSON.stringify(result)).not.toContain('private');
});

it('still rejects a playable recording missing its ID so malformed records cannot overwrite metadata',async()=>{
  const h=harness(()=>json({recording_files:[{file_type:'MP4',status:'completed'}]}));
  await expect(h.connector.recordings(ctx,{...ref,providerInstanceId:'instance-a'})).rejects.toThrow('Zoom identifier');
});
