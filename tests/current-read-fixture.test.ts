import {expect,it,vi} from 'vitest';
import {SessionConnection} from '../src/shapes/models.js';
import {fixture,ctx,connectionId} from './fixtures/main-dsl.js';
import {MainSessionStore} from '../src/backend/main/context.js';

it('current real Core select/count/ask builders reach readQuery and preserve their result shapes',async()=>{
  const f=fixture(),read=vi.spyOn(f.ds,'readQuery');
  expect((await SessionConnection.selectAll().exec(f.ds as never))).toHaveLength(1);
  expect(await SessionConnection.selectAll().count(f.ds as never)).toBe(1);
  expect(await SessionConnection.selectAll().exists(f.ds as never)).toBe(true);
  expect(await SessionConnection.selectAll().where(p=>p.equals({id:'missing'})).exists(f.ds as never)).toBe(false);
  expect(read.mock.calls.map(([q])=>'__queryKind'in q?q.__queryKind:q.kind)).toEqual(['select','count','ask','ask']);
});
it('write and ambiguous read operations fail before observation or mutation while canonical select succeeds',async()=>{
  const f=fixture(),before=structuredClone([...f.ds.rows]),select=vi.spyOn(f.ds,'selectQuery');
  for(const bad of [SessionConnection.create({providerKind:'zoom'}),{__queryKind:'select',toJSON:()=>({op:'delete'})},{__queryKind:'unknown',toJSON:()=>({})}])await expect(f.ds.readQuery(bad as never)).rejects.toThrow();
  expect(select).not.toHaveBeenCalled();expect([...f.ds.rows]).toEqual(before);
  expect(await SessionConnection.selectAll().for(connectionId).one().exec(f.ds as never)).toMatchObject({id:connectionId});
  expect(select).toHaveBeenCalledOnce();expect([...f.ds.rows]).toEqual(before);
});
it('current read dispatch retains awaited authorization and select observation hooks',async()=>{
  const f=fixture(),select=vi.spyOn(f.ds,'selectQuery'),store=new MainSessionStore(f.binding);
  await expect(store.occurrences({...ctx,actorId:'foreign'})).rejects.toThrow();expect(select).not.toHaveBeenCalled();
  let resume!:()=>void,entered!:()=>void;const waiting=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>resume=r);
  const original=f.ds.selectQuery.bind(f.ds);select.mockImplementationOnce(async q=>{entered();await gate;return original(q);});
  let done=false;const run=store.occurrences(ctx).then(v=>{done=true;return v;});await waiting;expect(done).toBe(false);resume();expect(await run).toEqual([]);expect(done).toBe(true);
});
