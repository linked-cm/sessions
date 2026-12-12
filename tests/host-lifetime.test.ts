import {afterEach,describe,expect,it,vi} from 'vitest';
import {createSessionHttpHandler} from '../src/backend/host/http.js';
import {hostFixture,ctx,deferred} from './fixtures/host.js';
import {SessionConnection} from '../src/shapes/models.js';
import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});
describe('retained stream and execution lifetime (unit ports)',()=>{
  it('explicit collection sees a newly created owned session, retains authority until cancel and closes exactly once',async()=>{
    vi.useFakeTimers();const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const response=await handler(f.request('events',{mode:'collection'}));expect(response.status).toBe(200);expect(f.close).not.toHaveBeenCalled();
    const reader=response.body!.getReader(),read=reader.read();await runtime.components.events.publish(ctx,{type:'session-updated',id:'new-session'});
    expect(new TextDecoder().decode((await read).value)).toContain('new-session');expect(f.resource.mock.calls.some(([resources])=>resources.some(value=>(value as {kind:string;id?:string}).kind==='session'&&(value as {id?:string}).id==='new-session'))).toBe(true);
    await reader.cancel();expect(f.close).toHaveBeenCalledOnce();await runtime.stop();expect(f.close).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
  });
  it('a foreign event is not disclosed and does not close the retained collection; the next owned event arrives',async()=>{
    vi.useFakeTimers();const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const response=await handler(f.request('events',{mode:'collection'})),reader=response.body!.getReader();
    const good=reader.read();await runtime.components.events.publish(ctx,{type:'session-updated',id:'owned'});expect((await good).done).toBe(false);
    f.resource.mockImplementation(async resources=>{if(resources.some(value=>(value as {id?:string}).id==='foreign'))throw Error('not owned');});
    const next=reader.read();await runtime.components.events.publish(ctx,{type:'session-updated',id:'foreign'});
    await runtime.components.events.publish(ctx,{type:'session-updated',id:'owned-again'});
    const text=new TextDecoder().decode((await next).value);expect(text).toContain('owned-again');expect(text).not.toContain('foreign');
    await reader.cancel();await runtime.stop();expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['idle-revocation','expiry','replacement','abort'] as const)('%s closes retained collection without disclosing an event; canonical stream emits',async change=>{
    vi.useFakeTimers();const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime),abort=new AbortController();
    const initial=f.request('events',{mode:'collection'}),request=new Request(initial,{signal:abort.signal});
    const response=await handler(request),reader=response.body!.getReader();const good=reader.read();await runtime.components.events.publish(ctx,{type:'session-updated',id:'owned'});expect((await good).done).toBe(false);
    const ended=reader.read();
    if(change==='idle-revocation'){f.resource.mockRejectedValue(Error('revoked'));await vi.advanceTimersByTimeAsync(1001);}
    if(change==='expiry')await vi.advanceTimersByTimeAsync(30001);
    if(change==='replacement'){f.current.mockReturnValue(false);await vi.advanceTimersByTimeAsync(1001);}
    if(change==='abort')abort.abort();
    expect((await ended).done).toBe(true);expect(f.close).toHaveBeenCalledOnce();await runtime.stop();expect(vi.getTimerCount()).toBe(0);
  });
  it('selected IDs remain exact and do not gain collection rights',async()=>{
    vi.useFakeTimers();const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const response=await handler(f.request('events',{mode:'sessions',sessionIds:['one']})),reader=response.body!.getReader();let observed=false;
    const next=reader.read().then(value=>{observed=true;return value;});await runtime.components.events.publish(ctx,{type:'session-updated',id:'two'});await Promise.resolve();expect(observed).toBe(false);
    await runtime.components.events.publish(ctx,{type:'session-updated',id:'one'});expect(new TextDecoder().decode((await next).value)).toContain('one');await reader.cancel();await runtime.stop();
  });
  it('stalled initial authentication is bounded and a verifier resolving after abort still gets cleanup once',async()=>{
    vi.useFakeTimers();const f=hostFixture(),original=f.authenticate.getMockImplementation()!,held=deferred<void>(),entered=deferred<void>();
    f.authenticate.mockImplementation(async request=>{entered.resolve();await held.promise;return original(request);});const runtime=f.make(),handler=createSessionHttpHandler(runtime);
    const pending=handler(f.request());await entered.promise;await vi.advanceTimersByTimeAsync(10001);expect((await pending).status).toBe(403);expect(f.ds.queries).toHaveLength(0);
    const stop=runtime.stop();held.resolve();await stop;expect(f.close).toHaveBeenCalledOnce();expect(vi.getTimerCount()).toBe(0);
  });
  it('native execution cannot leak usable authority to a detached continuation; automation retains its separate later tick',async()=>{
    vi.useFakeTimers();const f=hostFixture(),runtime=f.make(),held=deferred<void>();let detached!:Promise<unknown>;
    await runtime.runNative(ctx,async c=>{detached=held.promise.then(()=>c.services.organizer.overview(ctx));return c.services.organizer.overview(ctx);});
    const before=f.ds.queries.length,denial=detached.then(()=>false,()=>true);held.resolve();expect(await denial).toBe(true);expect(f.ds.queries).toHaveLength(before);await runtime.stop();
    vi.useRealTimers();const g=hostFixture();g.options.automation={...g.options.automation,auditLoopMs:10,pollMs:10};g.options.configuration!.deliveryActivation={enabled:true,runtime:g.options.runtime};const background=g.make();await background.start();
    expect(g.ds.queries).toHaveLength(0);await vi.waitFor(()=>expect(g.ds.queries.length).toBeGreaterThan(0),{interval:5,timeout:1000});const first=g.ds.queries.length;
    await vi.waitFor(()=>expect(g.ds.queries.length).toBeGreaterThan(first),{interval:5,timeout:1000});expect(g.authorize.mock.calls.every(([value])=>(value as typeof ctx).actorId==='worker')).toBe(true);
    expect(g.options.automation.onError).not.toHaveBeenCalled();await background.stop();expect(background.components.worker.running).toBe(false);expect(background.components.services.tasks.started).toBe(false);
  });
  it('request revocation does not poison concurrently authorized native execution and route drift fails closed',async()=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime);f.resource.mockRejectedValue(Error('request denied'));
    const [http,native]=await Promise.all([handler(f.request()),runtime.runNative(ctx,c=>c.services.organizer.overview(ctx))]);expect(http.status).toBe(403);expect(native.connections).toHaveLength(1);
    const before=f.ds.queries.length;setShapeGraphs(f.raw,{[SessionConnection.shape.id]:'https://test.example/data/graph/changed'});
    await expect(runtime.runNative(ctx,c=>c.services.organizer.overview(ctx))).rejects.toThrow();expect(f.ds.queries).toHaveLength(before);
    setShapeGraphs(f.raw,{[SessionConnection.shape.id]:'https://test.example/data/graph/sessions'});expect((await runtime.runNative(ctx,c=>c.services.organizer.overview(ctx))).connections).toHaveLength(1);await runtime.stop();
  });
});
