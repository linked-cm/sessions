import {afterEach,describe,expect,it,vi} from 'vitest';
import {createSessionHttpHandler} from '../src/backend/host/http.js';
import {inputDto,outputDto} from '../src/backend/host/dto.js';
import {Session,SessionConnection,SessionRegistration} from '../src/shapes/models.js';
import {hostFixture,ctx} from './fixtures/host.js';
import {connectionId} from './fixtures/main-dsl.js';
afterEach(()=>vi.restoreAllMocks());
function populated(){
  const f=hostFixture();
  f.ds.seed(Session,{...ctx,id:'series',title:'Fixture session',connection:{id:connectionId},providerSessionId:'123',revision:'r1',privateValue:'PRIVATE-SENTINEL'});
  f.ds.seed(SessionRegistration,{...ctx,id:'registration',session:{id:'series'},state:'approved',privateValue:'PRIVATE-SENTINEL'});
  return f;
}
describe('S1b independent review regressions — actual composed Main operations',()=>{
  it('actual populated overview preserves null-prototype registration counts and safe HTTP output; empty overview also works',async()=>{
    for(const populatedCase of [false,true]){
      const f=populatedCase?populated():hostFixture(),runtime=f.make();
      const native=await runtime.runNative(ctx,c=>c.services.organizer.overview(ctx));
      if(populatedCase){expect(Object.getPrototypeOf(native.sessions[0]!.registrationCounts)).toBeNull();expect(native.sessions[0]!.registrationCounts.approved).toBe(1);}
      const response=await createSessionHttpHandler(runtime)(f.request());expect(response.status).toBe(200);
      const body=await response.json();expect(body).toEqual(JSON.parse(JSON.stringify(native)));expect(JSON.stringify(body)).not.toContain('PRIVATE-SENTINEL');await runtime.stop();
    }
  });
  it('ordinary and null-prototype own-data input/output DTOs pass while exotic, inherited, accessor and prototype data refuses without reading getters',()=>{
    for(const prototype of [Object.prototype,null]){
      const input=Object.assign(Object.create(prototype),{connectionId});expect(inputDto('organizer.beginConnection',input,ctx.applicationId).body).toEqual(input);
      const counts=Object.assign(Object.create(prototype),{email:1});const output=Object.assign(Object.create(prototype),{total:1,recipients:1,byChannel:counts,staleOccurrenceIds:[]});
      expect(outputDto('organizer.preview',output)).toEqual({total:1,recipients:1,byChannel:{email:1},staleOccurrenceIds:[]});
    }
    let reads=0;const getter=()=>{reads++;return connectionId;};
    for(const bad of [Object.assign(new (class {})(),{connectionId}),Object.create({connectionId}),
      Object.defineProperty({},'connectionId',{enumerable:true,get:getter}),
      Object.defineProperty({connectionId},'hidden',{value:'PRIVATE-SENTINEL'}),
      {...{connectionId},[Symbol('private')]:'PRIVATE-SENTINEL'},JSON.parse('{"connectionId":"fixture","__proto__":{}}')]){
      expect(()=>inputDto('organizer.beginConnection',bad,ctx.applicationId)).toThrow();
    }
    for(const counts of [Object.assign(new (class {})(),{email:1}),Object.create({email:1}),Object.defineProperty({},'email',{enumerable:true,get:getter}),
      Object.assign(Object.create(null),{constructor:1}),JSON.parse('{"__proto__":1}'),Object.defineProperty({email:1},'secret',{value:1})]){
      expect(()=>outputDto('organizer.preview',{total:1,recipients:1,byChannel:counts,staleOccurrenceIds:[]})).toThrow();
    }
    const array=Object.defineProperty(['safe'],'0',{enumerable:true,get:getter});
    expect(()=>inputDto('events',{mode:'sessions',sessionIds:array},ctx.applicationId)).toThrow();
    expect(()=>inputDto('organizer.updateSettings',{operationId:'op',occurrenceId:'occ',expectedRevision:'r1',scope:'series',providerSettings:{settings:Object.defineProperty({},'waiting_room',{enumerable:true,get:getter})}},ctx.applicationId)).toThrow();
    expect(reads).toBe(0);
  });
  it.each(['SyntaxError','TypeError'] as const)('post-write authority %s withholds output as denied and preserves the committed grant; fresh control succeeds',async kind=>{
    const f=hostFixture(),runtime=f.make(),handler=createSessionHttpHandler(runtime),write=f.raw.updateQuery.bind(f.raw);let committed=false;
    vi.spyOn(f.raw,'updateQuery').mockImplementation(async query=>{const result=await write(query);committed=true;return result;});
    f.resource.mockImplementation(async()=>{if(committed){if(kind==='SyntaxError')JSON.parse('unavailable authority');else throw new TypeError('PRIVATE-SENTINEL');}});
    const denied=await handler(f.request('organizer/connectionGrants',{connectionId,grantedApplicationIds:[]}));
    expect(denied.status).toBe(403);expect(await denied.json()).toEqual({error:{code:'access-denied'}});expect(f.ds.all(SessionConnection)[0].grantedApplicationIds).toEqual([]);
    f.resource.mockResolvedValue(undefined);const valid=await handler(f.request('organizer/connectionGrants',{connectionId,grantedApplicationIds:[ctx.applicationId]}));
    expect(valid.status).toBe(200);expect(f.ds.all(SessionConnection)[0].grantedApplicationIds).toEqual([ctx.applicationId]);expect(f.raw.updateQuery).toHaveBeenCalledTimes(2);await runtime.stop();
  });
  it('only malformed pre-dispatch input gets invalid-input with zero effects; actual output/internal failures have separate safe classifications',async()=>{
    const f=populated(),runtime=f.make(),handler=createSessionHttpHandler(runtime),create=vi.spyOn(f.raw,'createQuery'),update=vi.spyOn(f.raw,'updateQuery');
    for(const raw of ['{','{"actorId":"forged"}','{"nested":{"__proto__":{}}}']){
      const response=await handler(new Request('https://app.example/sessions/runtime/organizer/overview',{method:'POST',headers:{'content-type':'application/json'},body:raw}));
      expect(response.status).toBe(400);expect(await response.json()).toEqual({error:{code:'invalid-input'}});
    }
    expect(f.authenticate).not.toHaveBeenCalled();expect(f.ds.queries).toHaveLength(0);
    const connection=f.ds.all(SessionConnection)[0],account=connection.providerAccountId;connection.providerAccountId={secret:'PRIVATE-SENTINEL'};
    const output=await handler(f.request());expect(output.status).toBe(503);expect(await output.json()).toEqual({error:{code:'unavailable'}});connection.providerAccountId=account;
    const row=f.ds.all(SessionRegistration)[0],session=row.session;delete row.session;
    const internal=await handler(f.request());expect(internal.status).toBe(403);expect(await internal.json()).toEqual({error:{code:'access-denied'}});row.session=session;
    const good=await handler(f.request());expect(good.status).toBe(200);expect((await good.json()).sessions[0].registrationCounts).toEqual({approved:1});
    expect(create).not.toHaveBeenCalled();expect(update).not.toHaveBeenCalled();await runtime.stop();
  });
});
