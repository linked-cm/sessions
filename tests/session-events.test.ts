import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {SessionEvents} from '../src/backend/live/SessionEvents.js';
import {consumeSessionEventStream, createSessionDtoRefresher, createSessionEventClient} from '../src/client/sessionEvents.js';
import type {SessionScopedRefresher} from '../src/client/sessionEvents.js';
const context={organizationId:'org',applicationId:'app',environmentId:'test',actorId:'actor',branchId:'main' as const};
const clock={now:()=>Date.now(),setTimer:(fn:()=>void,ms:number)=>setTimeout(fn,ms),clearTimer:(id:unknown)=>clearTimeout(id as ReturnType<typeof setTimeout>)};
const change={type:'session-updated' as const,id:'session',revision:'r1'};
const encoder=new TextEncoder();
const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(yes=>{resolve=yes;});return {promise,resolve};}
function hub(){return new SessionEvents({clock,maxStreamDurationMs:1000,authorizationIntervalMs:100});}
function subscription(overrides:Record<string,unknown>={}){return {context,sessionIds:['session'],expiresAt:Date.now()+2000,signal:new AbortController().signal,authorize:vi.fn(async()=>true),...overrides};}
function frame(value:unknown=change){return `event: session-updated\ndata: ${JSON.stringify(value)}\n\n`;}
beforeEach(()=>vi.useFakeTimers());
afterEach(()=>{vi.useRealTimers();});

describe('package event hub',()=>{
 it('safe-payload: emits exactly the identifier hint and rejects extra private payload',async()=>{
  const events=hub(), response=await events.subscribe(subscription()), reader=response.body!.getReader();
  await events.publish(context,change);
  const output=new TextDecoder().decode((await reader.read()).value);
  expect(output).toBe(frame());expect(output).not.toMatch(/token|email|joinUrl/);
  await expect(events.publish(context,{...change,joinUrl:'private-sentinel'} as any)).rejects.toThrow();
  await events.publish(context,{type:'session-updated',id:'session'});
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame({type:'session-updated',id:'session'}));
  events.dispose();expect(vi.getTimerCount()).toBe(0);
 });
 it('app-session-auth: denied subscription has no stream; authorized peers receive only matching scope/resources',async()=>{
  const events=hub();await expect(events.subscribe(subscription({authorize:async()=>false}))).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
  const a=await events.subscribe(subscription()), b=await events.subscribe(subscription({context:{...context,actorId:'peer'}}));
  await events.publish({...context,applicationId:'foreign'},change);
  await events.publish(context,{...change,id:'other'});
  await events.publish(context,change);
  for(const response of [a,b])expect(new TextDecoder().decode((await response.body!.getReader().read()).value)).toBe(frame());
  events.dispose();
 });
 it.each(['resource-disabled','runtime-replaced','session-revoked'])('event-time authority closes on %s',async()=>{
  const events=hub();let allowed=true;const authorize=vi.fn(async()=>allowed);
  const response=await events.subscribe(subscription({authorize})),reader=response.body!.getReader();
  await events.publish(context,change);expect((await reader.read()).done).toBe(false);
  allowed=false;await events.publish(context,change);expect((await reader.read()).done).toBe(true);
  expect(vi.getTimerCount()).toBe(0);events.dispose();
 });
 it('auth-expiry: earliest host deadline closes independently of idle traffic',async()=>{
  const events=hub(), response=await events.subscribe(subscription({expiresAt:Date.now()+50}));
  await vi.advanceTimersByTimeAsync(49);await events.publish(context,change);
  const reader=response.body!.getReader();expect((await reader.read()).done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);expect((await reader.read()).done).toBe(true);expect(vi.getTimerCount()).toBe(0);events.dispose();
 });
 it('idle authorization failure closes without another write',async()=>{
  const events=hub();let allowed=true;
  const response=await events.subscribe(subscription({authorize:async()=>allowed}));
  allowed=false;await vi.advanceTimersByTimeAsync(100);
  expect((await response.body!.getReader().read()).done).toBe(true);expect(vi.getTimerCount()).toBe(0);events.dispose();
 });
 it('deadline interrupts stalled initial admission and late approval cannot create a subscriber',async()=>{
  const events=hub(), waiting=deferred<boolean>();
  const result=events.subscribe(subscription({authorize:()=>waiting.promise}));
  const refusal=expect(result).rejects.toThrow();await vi.advanceTimersByTimeAsync(1000);await refusal;
  waiting.resolve(true);await flush();expect(vi.getTimerCount()).toBe(0);events.dispose();
 });
 it('dispose interrupts pending initial admission and rejects new streams',async()=>{
  const events=hub(), waiting=deferred<boolean>();
  const result=events.subscribe(subscription({authorize:()=>waiting.promise})),refusal=expect(result).rejects.toThrow();
  events.dispose();await refusal;expect(vi.getTimerCount()).toBe(0);
  await expect(events.subscribe(subscription())).rejects.toThrow();waiting.resolve(true);
 });
 it('abort/cancel disposes timers/listeners without affecting another reader',async()=>{
  const events=hub(), controller=new AbortController(), remove=vi.spyOn(controller.signal,'removeEventListener');
  const a=await events.subscribe(subscription({signal:controller.signal})),b=await events.subscribe(subscription());
  controller.abort();expect((await a.body!.getReader().read()).done).toBe(true);expect(remove).toHaveBeenCalled();
  await events.publish(context,change);expect((await b.body!.getReader().read()).done).toBe(false);
  events.dispose();expect(vi.getTimerCount()).toBe(0);
  const other=hub(), response=await other.subscribe(subscription());await response.body!.cancel();expect(vi.getTimerCount()).toBe(0);other.dispose();
 });
 it('bounded backpressure closes a stalled reader; active readers still receive hints',async()=>{
  const events=hub(), response=await events.subscribe(subscription());
  await events.publish(context,change);await events.publish(context,change);
  const reader=response.body!.getReader();expect((await reader.read()).done).toBe(false);expect((await reader.read()).done).toBe(true);events.dispose();
 });
 it('snapshots context, selected resources and hints before asynchronous authorization',async()=>{
  const events=hub(), selected=['session'], input={...context}, waiting=deferred<boolean>();let calls=0;
  const response=await events.subscribe(subscription({context:input,sessionIds:selected,authorize:async()=>++calls===1?true:waiting.promise}));
  const event={...change};const publishing=events.publish(context,event);input.applicationId='foreign';selected[0]='other';event.id='private-sentinel';
  waiting.resolve(true);await publishing;expect(new TextDecoder().decode((await response.body!.getReader().read()).value)).toBe(frame());events.dispose();
 });
 it.each([0,-1,NaN,Infinity])('requires finite positive lifecycle bounds (%s)',value=>{
  expect(()=>new SessionEvents({clock,maxStreamDurationMs:value,authorizationIntervalMs:100})).toThrow();
  expect(()=>new SessionEvents({clock,maxStreamDurationMs:100,authorizationIntervalMs:value})).toThrow();expect(vi.getTimerCount()).toBe(0);
 });
});

describe('SSE framing',()=>{
 it('handles split UTF-8 and CR/LF framing, multiple frames, comments and multiline data',async()=>{
  const bytes=encoder.encode(': comment\r\nevent: session-updated\r\ndata: {"type":"session-updated",\r\ndata: "id":"séssion"}\r\n\r\n'+frame());
  const stream=new ReadableStream<Uint8Array>({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}});
  const hint=vi.fn();await consumeSessionEventStream(stream,new AbortController().signal,4096,hint);expect(hint).toHaveBeenCalledTimes(2);
 });
 it('ignores malformed/extra-field/wrong-event/incomplete frames with valid neighbors intact',async()=>{
  const text='data: invalid\n\n'+frame({...change,private:'sentinel'})+'event: other\ndata: '+JSON.stringify(change)+'\n\n'+frame()+frame().slice(0,-1);
  const stream=new ReadableStream<Uint8Array>({start(c){c.enqueue(encoder.encode(text));c.close();}}),hint=vi.fn();
  await consumeSessionEventStream(stream,new AbortController().signal,4096,hint);expect(hint).toHaveBeenCalledTimes(1);
 });
 it('oversized frames fail closed and cancel the source; ordinary frames remain valid',async()=>{
  const cancel=vi.fn(),stream=new ReadableStream<Uint8Array>({start(c){c.enqueue(encoder.encode('data: '+ 'x'.repeat(100)));},cancel});
  await expect(consumeSessionEventStream(stream,new AbortController().signal,50,vi.fn())).rejects.toThrow(RangeError);expect(cancel).toHaveBeenCalledTimes(1);
 });
});

function clientHarness(){
 const listeners=new Set<()=>void>();let online=true, visible=true;
 const streams:ReadableStreamDefaultController<Uint8Array>[]=[],signals:AbortSignal[]=[];
 const connect=vi.fn(async(signal:AbortSignal)=>{signals.push(signal);return new Response(new ReadableStream<Uint8Array>({start(c){streams.push(c);}}),{headers:{'content-type':'text/event-stream'}});});
 const environment={isVisible:()=>visible,isOnline:()=>online,subscribe:(fn:()=>void)=>{listeners.add(fn);return()=>{listeners.delete(fn);};},setTimer:clock.setTimer,clearTimer:clock.clearTimer};
 const error=vi.fn(),client=createSessionEventClient({environment,reconnectDelayMs:50,maxFrameChars:4096,onError:error});
 return {client,connect,streams,signals,listeners,error,emit(){for(const fn of listeners)fn();},online(value:boolean){online=value;this.emit();},visible(value:boolean){visible=value;this.emit();}};
}
function view(){return {refresh:vi.fn(async()=>{}),clear:vi.fn()};}
describe('current client lifecycle',()=>{
 it('an admitted idle stream has no periodic read timer; explicit focus still refetches',async()=>{
  const h=clientHarness(),v=view();h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();
  expect(v.refresh).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(120_000);expect(v.refresh).toHaveBeenCalledTimes(1);expect(h.connect).toHaveBeenCalledTimes(1);
  h.emit();await flush();expect(v.refresh).toHaveBeenCalledTimes(2);h.client.dispose();expect(h.listeners.size).toBe(0);expect(vi.getTimerCount()).toBe(0);
 });
 it('route entry/reconnect-focus refetch with no replay; off/dispose leaves zero timers/listeners/requests',async()=>{
  const h=clientHarness(),v=view();expect(vi.getTimerCount()).toBe(0);expect(h.connect).not.toHaveBeenCalled();
  h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();expect(v.refresh).toHaveBeenCalledTimes(1);
  h.emit();h.emit();await flush();expect(v.refresh).toHaveBeenCalledTimes(2);
  h.streams[0]!.close();await flush();expect(v.clear).toHaveBeenCalledTimes(1);await vi.advanceTimersByTimeAsync(50);expect(h.connect).toHaveBeenCalledTimes(2);expect(v.refresh).toHaveBeenCalledTimes(3);
  h.client.setScope(null);expect(h.signals[1]!.aborted).toBe(true);expect(h.listeners.size).toBe(0);expect(vi.getTimerCount()).toBe(0);
  h.client.dispose();h.client.dispose();await vi.advanceTimersByTimeAsync(1000);expect(h.connect).toHaveBeenCalledTimes(2);
 });
 it('burst coalesces hints and one follow-up while a refresh is pending',async()=>{
  const h=clientHarness(),v=view(),waiting=deferred<void>();v.refresh.mockImplementationOnce(()=>waiting.promise);
  h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();
  for(let i=0;i<10;i++)h.streams[0]!.enqueue(encoder.encode(frame()));await flush();expect(v.refresh).toHaveBeenCalledTimes(1);
  waiting.resolve();await flush();expect(v.refresh).toHaveBeenCalledTimes(2);h.client.dispose();
 });
 it('context-change suppresses stale DTO application and stale transport completion',async()=>{
  const h=clientHarness(),old=deferred<string>(),applied:string[]=[],clear=vi.fn();
  const v=createSessionDtoRefresher({read:()=>old.promise,apply:value=>applied.push(value),clear});
  h.client.setScope({key:'old',connect:h.connect,refreshers:[v]});await flush();
  const next=createSessionDtoRefresher({read:async()=>'fresh',apply:value=>applied.push(value),clear});
  h.client.setScope({key:'new',connect:h.connect,refreshers:[next]});await flush();old.resolve('stale');await flush();
  expect(applied).toEqual(['fresh']);expect(h.signals[0]!.aborted).toBe(true);h.client.dispose();
 });
 it('late fetch after logout is cancelled and cannot refresh or reconnect',async()=>{
  const h=clientHarness(),waiting=deferred<Response>(),cancel=vi.fn(),v=view();
  h.client.setScope({key:'old',connect:()=>waiting.promise,refreshers:[v]});h.client.setScope(null);
  waiting.resolve(new Response(new ReadableStream({cancel}),{headers:{'content-type':'text/event-stream'}}));await flush();
  expect(cancel).toHaveBeenCalledTimes(1);expect(v.refresh).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);h.client.dispose();
 });
 it('hidden/offline aborts streams, then resume reopens and catches up',async()=>{
  const h=clientHarness(),v=view();h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();
  h.online(false);await flush();expect(h.signals[0]!.aborted).toBe(true);expect(vi.getTimerCount()).toBe(0);
  h.visible(false);h.online(true);await flush();expect(h.connect).toHaveBeenCalledTimes(1);
  h.visible(true);await flush();expect(h.connect).toHaveBeenCalledTimes(2);expect(v.refresh.mock.calls.length).toBeGreaterThan(1);h.client.dispose();
 });
 it('failed authentication clears views and retries using a fresh host invocation',async()=>{
  const h=clientHarness(),v=view();h.connect.mockImplementationOnce(async()=>new Response('',{status:403}));
  h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();expect(v.refresh).not.toHaveBeenCalled();expect(v.clear).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(50);expect(h.connect).toHaveBeenCalledTimes(2);expect(v.refresh).toHaveBeenCalledTimes(1);h.client.dispose();
 });
 it('same-key replacement also aborts the old host and clears scope state',async()=>{
  const h=clientHarness(),v=view();h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();
  h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();expect(h.signals[0]!.aborted).toBe(true);expect(h.connect).toHaveBeenCalledTimes(2);h.client.dispose();
 });
 it('scoped DTO refresher clears/aborts pending work and permits a fresh result',async()=>{
  const waiting=deferred<string>(),applied=vi.fn(),clear=vi.fn();let signal:AbortSignal|undefined;
  const read=vi.fn((value:AbortSignal)=>{signal=value;return waiting.promise;});
  const v=createSessionDtoRefresher({read,apply:applied,clear}),first=v.refresh();await flush();expect(v.refresh()).toBe(first);
  v.clear();expect(signal!.aborted).toBe(true);read.mockResolvedValueOnce('fresh');await v.refresh();waiting.resolve('stale');await first;
  expect(applied.mock.calls).toEqual([['fresh']]);expect(clear).toHaveBeenCalledTimes(1);
 });
});

it('fresh reconnect reads are not blocked by an old aborted DTO promise that ignores cancellation',async()=>{
 const h=clientHarness(),old=deferred<string>(),applied=vi.fn();
 const read=vi.fn(()=>old.promise).mockResolvedValueOnce('initial');
 const dto=createSessionDtoRefresher({read,apply:applied,clear:()=>{}});
 h.client.setScope({key:'scope',connect:h.connect,refreshers:[dto]});await flush();expect(applied).toHaveBeenLastCalledWith('initial');
 h.emit();await flush();expect(read).toHaveBeenCalledTimes(2);
 h.streams[0]!.close();await flush();read.mockResolvedValueOnce('reconnected');
 await vi.advanceTimersByTimeAsync(50);expect(applied).toHaveBeenLastCalledWith('reconnected');
 old.resolve('stale');await flush();expect(applied.mock.calls).toEqual([['initial'],['reconnected']]);h.client.dispose();
});
it('an interrupted queued refresh does not suppress the next foreground refresh',async()=>{
 const h=clientHarness(),v=view();h.client.setScope({key:'scope',connect:h.connect,refreshers:[v]});await flush();
 h.client.refreshNow();h.visible(false);await flush();h.visible(true);await flush();
 expect(v.refresh.mock.calls.length).toBeGreaterThan(1);h.client.dispose();
});

const collection = () => ({context, mode:'collection' as const, expiresAt:Date.now()+2000,
 signal:new AbortController().signal, authorize:vi.fn(async()=>true), authorizeSession:vi.fn(async(_context:typeof context,_id:string)=>true)});
it('explicit collection mode admits an empty organizer list, then checks and emits its first/new/imported sessions',async()=>{
 const events=hub(),input=collection(),response=await events.subscribe(input),reader=response.body!.getReader();
 expect(input.authorize).toHaveBeenCalledWith(context,[]);expect(input.authorizeSession).not.toHaveBeenCalled();
 for(const id of ['first-created','new-created','imported-session']){
  await events.publish(context,{...change,id});
  expect(input.authorizeSession).toHaveBeenLastCalledWith(context,id);
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame({...change,id}));
 }
 events.dispose();expect(vi.getTimerCount()).toBe(0);
});
it('empty IDs never imply collection authority; collection mode requires explicit current app and per-ID authority',async()=>{
 const events=hub();await expect(events.subscribe(subscription({sessionIds:[]}))).rejects.toThrow();
 await expect(events.subscribe({...collection(),authorize:async()=>false})).rejects.toThrow();
 await expect(events.subscribe({...collection(),authorizeSession:undefined} as any)).rejects.toThrow();
 await expect(events.subscribe({...collection(),sessionIds:[]} as any)).rejects.toThrow();
 const valid=await events.subscribe(collection());await events.publish(context,change);
 expect((await valid.body!.getReader().read()).done).toBe(false);events.dispose();expect(vi.getTimerCount()).toBe(0);
});
it('collection never receives foreign app hints and refuses a same-app hint whose actual resource ownership is foreign',async()=>{
 const events=hub(),input=collection(),response=await events.subscribe(input),reader=response.body!.getReader();
 for(const foreign of [{...context,organizationId:'foreign'},{...context,applicationId:'foreign'},{...context,environmentId:'foreign'}])await events.publish(foreign,change);
 expect(input.authorizeSession).not.toHaveBeenCalled();
 await events.publish(context,change);expect((await reader.read()).done).toBe(false);
 input.authorizeSession.mockImplementation(async(_ctx,id)=>id!=='foreign-resource');
 // The foreign hint is dropped, not delivered, and the stream stays open for the next visible one.
 await events.publish(context,{...change,id:'foreign-resource'});await events.publish(context,{...change,id:'own-next'});
 expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame({...change,id:'own-next'}));
 events.dispose();expect((await reader.read()).done).toBe(true);expect(vi.getTimerCount()).toBe(0);
});
it('collection rechecks current ownership/authority for every event and does not retain grants across events',async()=>{
 const events=hub(),input=collection(),response=await events.subscribe(input),reader=response.body!.getReader();
 await events.publish(context,change);expect((await reader.read()).done).toBe(false);
 input.authorizeSession.mockResolvedValueOnce(false);await events.publish(context,change);
 expect(input.authorizeSession).toHaveBeenCalledTimes(2);
 // Not retained: the refused event is dropped; the next one is checked afresh and delivered.
 await events.publish(context,{...change,id:'later'});expect(input.authorizeSession).toHaveBeenCalledTimes(3);
 expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame({...change,id:'later'}));
 // Losing the stream's own authority still closes it.
 input.authorize.mockResolvedValue(false);await events.publish(context,{...change,id:'after-revocation'});
 expect((await reader.read()).done).toBe(true);
 const peer=await events.subscribe(collection());await events.publish(context,change);expect((await peer.body!.getReader().read()).done).toBe(false);events.dispose();
});
it('exact-ID selection remains exact while a collection learns a new ID',async()=>{
 const events=hub(),exact=subscription(),a=await events.subscribe(exact),b=await events.subscribe(collection());
 const reads=exact.authorize.mock.calls.length;await events.publish(context,{...change,id:'new-session'});
 expect(exact.authorize).toHaveBeenCalledTimes(reads);
 expect(new TextDecoder().decode((await b.body!.getReader().read()).value)).toBe(frame({...change,id:'new-session'}));
 await events.publish(context,change);expect((await a.body!.getReader().read()).done).toBe(false);events.dispose();
});
it('collection authorization awaiting an event is deadline-bounded and cannot publish after late approval',async()=>{
 const events=hub(),waiting=deferred<boolean>(),input=collection();input.authorizeSession.mockImplementation(()=>waiting.promise);
 const response=await events.subscribe(input),reader=response.body!.getReader(),publishing=events.publish(context,change);
 await flush();await vi.advanceTimersByTimeAsync(1000);await publishing;expect((await reader.read()).done).toBe(true);
 waiting.resolve(true);await flush();expect(vi.getTimerCount()).toBe(0);events.dispose();
});
it.each(['abort','dispose'] as const)('admission continuation %s timing sweep never returns an orphan stream, with unaffected peers',async(kind)=>{
 for(let depth=0;depth<16;depth++){
  const events=hub(),abort=new AbortController();
  const later=(n:number,fn:()=>void):void=>{if(n===0)fn();else queueMicrotask(()=>later(n-1,fn));};
  let response:Response|undefined,denied=false,done:boolean|undefined;
  await events.subscribe(subscription({signal:abort.signal,authorize:async()=>{later(depth,()=>kind==='abort'?abort.abort():events.dispose());return true;}})).then(r=>{response=r;},()=>{denied=true;});
  const reader=response?.body?.getReader();void reader?.read().then(result=>{done=result.done;});await flush();events.dispose();await flush();
  expect(denied||done===true,`${kind} depth ${depth}`).toBe(true);expect(vi.getTimerCount()).toBe(0);
  const peerHub=hub(),peer=await peerHub.subscribe(subscription());await peerHub.publish(context,change);expect((await peer.body!.getReader().read()).done).toBe(false);peerHub.dispose();
 }
});
it('per-event collection authorization cancellation timing sweep always closes without orphaning its reader',async()=>{
 for(let depth=0;depth<12;depth++){
  const events=hub(),abort=new AbortController(),input=collection();input.signal=abort.signal;
  const later=(n:number):void=>{if(n===0)abort.abort();else queueMicrotask(()=>later(n-1));};
  input.authorizeSession.mockImplementation(async()=>{later(depth);return true;});
  const response=await events.subscribe(input),reader=response.body!.getReader();
  await events.publish(context,change);await flush();events.dispose();
  const result=await reader.read();if(!result.done)expect(new TextDecoder().decode(result.value)).toBe(frame());
  if(!result.done)expect((await reader.read()).done).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
 }
});
it('collection bursts keep the latest pending hint and authorize only IDs actually emitted',async()=>{
 const events=hub(),input=collection(),waiting=deferred<boolean>();let checks=0;
 input.authorizeSession.mockImplementation(async()=>++checks===1?waiting.promise:true);
 const response=await events.subscribe(input),reader=response.body!.getReader(),received:string[]=[];
 const consuming=(async()=>{for(let i=0;i<2;i++)received.push(new TextDecoder().decode((await reader.read()).value));})();
 const first=events.publish(context,{...change,id:'first'});await flush();
 const burst=Array.from({length:100},(_,i)=>events.publish(context,{...change,id:`new-${i}`}));
 waiting.resolve(true);await Promise.all([first,...burst,consuming]);
 expect(received).toEqual([frame({...change,id:'first'}),frame({...change,id:'new-99'})]);
 expect(input.authorizeSession.mock.calls.map(call=>call[1])).toEqual(['first','new-99']);events.dispose();
});
it('collection idle app-authority revocation closes without an event while an authorized collection remains usable',async()=>{
 const events=hub(),input=collection(),revoked=await events.subscribe(input),peer=await events.subscribe(collection());
 input.authorize.mockResolvedValue(false);await vi.advanceTimersByTimeAsync(100);
 expect((await revoked.body!.getReader().read()).done).toBe(true);expect(input.authorizeSession).not.toHaveBeenCalled();
 await events.publish(context,change);expect((await peer.body!.getReader().read()).done).toBe(false);events.dispose();expect(vi.getTimerCount()).toBe(0);
});

it('review S1: an event a collection subscriber may not see is skipped; its stream stays open',async()=>{
 const events=hub(),input=collection(),response=await events.subscribe(input),reader=response.body!.getReader();
 await events.publish(context,{...change,id:'visible-1'});
 expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame({...change,id:'visible-1'}));
 for(const answer of [async()=>false,async()=>{throw new Error('unknown id');}]){
  input.authorizeSession.mockImplementationOnce(answer as any);
  await events.publish(context,{...change,id:'other-organizers-command'});
 }
 // Positive control: the next visible event still arrives on the same stream.
 await events.publish(context,{...change,id:'visible-2'});
 expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame({...change,id:'visible-2'}));
 events.dispose();expect((await reader.read()).done).toBe(true);expect(vi.getTimerCount()).toBe(0);
});

it.each([true,false])('rechecks app access after pending ownership resolves (app access %s)',async retained=>{
 const events=hub(),input=collection(),ownership=deferred<boolean>();
 const started=deferred<void>();
 input.authorizeSession.mockImplementation(async()=>{started.resolve();return ownership.promise;});
 const response=await events.subscribe(input),reader=response.body!.getReader();
 const read=reader.read(),publishing=events.publish(context,change);
 await started.promise;
 input.authorize.mockResolvedValue(retained);
 ownership.resolve(true);
 await publishing;
 const result=await read;
 if(retained)expect(new TextDecoder().decode(result.value)).toBe(frame());
 else expect(result).toEqual({done:true,value:undefined});
 events.dispose();
});

it.each(['own-latest','denied-latest'])('recovers a displaced authorized change when the latest hint is %s',async last=>{
 const events=hub(),input=collection(),ownership=deferred<boolean>(),started=deferred<void>();
 input.authorizeSession.mockImplementation(async(_context,id)=>{
   if(id==='initial'){started.resolve();return ownership.promise;}
   return id==='own-pending'||id==='own-latest';
 });
 const response=await events.subscribe(input),reader=response.body!.getReader(),read=reader.read();
 const first=events.publish(context,{...change,id:'initial'});
 await started.promise;
 const queued=events.publish(context,{...change,id:'own-pending'});
 const latest=events.publish(context,{...change,id:last});
 ownership.resolve(false);
 await Promise.all([first,queued,latest]);
 const result=await Promise.race([read,Promise.resolve('still pending' as const)]);
 if(last==='own-latest'){
   expect(result).not.toBe('still pending');
   if(result!=='still pending')expect(new TextDecoder().decode(result.value)).toBe(frame({...change,id:last}));
 }else expect(result).toEqual({done:true,value:undefined});
 events.dispose();
});
