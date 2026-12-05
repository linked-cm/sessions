import {AsyncLocalStorage} from 'node:async_hooks';
import {describe,expect,it} from 'vitest';
import {SessionProcessCoordinator,sessionSchedulePath} from '../src/backend/main/context.js';
import {deferred} from './fixtures/host.js';
import {ctx} from './fixtures/main-dsl.js';

const path=(connection:string,session?:string,occurrence?:string)=>sessionSchedulePath(ctx,connection,session,occurrence);

describe('schedule reservations',()=>{
  it('gives an earlier connection-wide operation priority over later descendants',async()=>{
    const coordinator=new SessionProcessCoordinator(),entered=deferred<void>(),finish=deferred<void>(),order:string[]=[];
    const sending=coordinator.runSchedule([path('connection','series','first')],async()=>{
      entered.resolve();
      await finish.promise;
      order.push('first handoff');
    });
    await entered.promise;
    const disable=coordinator.runSchedule([path('connection')],async()=>{order.push('disable');});
    const later=coordinator.runSchedule([path('connection','another series','second')],async()=>{order.push('same connection');});
    try{
      await coordinator.runSchedule([path('other connection','other series','third')],async()=>{order.push('other connection');});
      expect(order).toEqual(['other connection']);
      expect(await coordinator.trySchedule([path('connection','another series','second')],async()=>true)).toBeUndefined();
    }finally{
      finish.resolve();
      await Promise.all([sending,disable,later]);
    }
    expect(order).toEqual(['other connection','first handoff','disable','same connection']);
  });

  it('allows overlapping handoffs on one occurrence and never overtakes a queued writer',async()=>{
    const coordinator=new SessionProcessCoordinator(),entered=deferred<void>(),release=deferred<void>(),firstFinished=deferred<void>();
    const target=path('connection','series','one'),sibling=path('connection','series','two'),events:string[]=[];
    let active=0;
    const run=()=>coordinator.tryDelivery(target,async()=>{
      if(++active===2)entered.resolve();
      await release.promise;
      events.push('settled');
      if(--active===1)firstFinished.resolve();
      return true;
    });
    const first=run(),second=run();
    await entered.promise;
    const write=coordinator.runSchedule([target],async()=>{events.push('updated');});
    try{
      expect(await coordinator.tryDelivery(target,async()=>true)).toBeUndefined();
      expect(await coordinator.tryDelivery(sibling,async()=>true)).toBe(true);
      await expect(coordinator.tryDelivery(path('connection'),async()=>true)).rejects.toThrow();
      expect(events).toEqual([]);
    }finally{
      release.resolve();
      await firstFinished.promise;
      await Promise.all([first,second,write]);
    }
    expect(events).toEqual(['settled','settled','updated']);
    expect(await coordinator.tryDelivery(target,async()=>true)).toBe(true);
  });

  it('allows planning and serial delivery during a roster read but respects a queued occurrence writer',async()=>{
    const coordinator=new SessionProcessCoordinator(),reading=deferred<void>(),release=deferred<void>();
    const series=path('connection','series'),occurrence=path('connection','series','one'),sibling=path('connection','series','two');
    const reader=coordinator.readSchedule([series],async()=>{reading.resolve();await release.promise;},true);
    await reading.promise;
    let wrote=false;
    let writer:Promise<void>|undefined;
    try{
      expect(await coordinator.tryScheduleObservation(occurrence,async()=>true)).toBe(true);
      expect(await coordinator.tryDelivery(occurrence,async()=>{
        expect(await coordinator.tryScheduleObservation(occurrence,async()=>true)).toBeUndefined();
        expect(await coordinator.tryDelivery(occurrence,async()=>true)).toBeUndefined();
        return true;
      },false)).toBe(true);
      writer=coordinator.runSchedule([occurrence],async()=>{wrote=true;});
      expect(await coordinator.tryScheduleObservation(occurrence,async()=>true)).toBeUndefined();
      expect(await coordinator.tryDelivery(occurrence,async()=>true,false)).toBeUndefined();
      expect(await coordinator.tryDelivery(sibling,async()=>true,false)).toBe(true);
      expect(wrote).toBe(false);
    }finally{
      release.resolve();
      await Promise.all([reader,writer]);
    }
    expect(wrote).toBe(true);
  });

  it('reserves only the specified occurrences and releases all of them after rejection',async()=>{
    const coordinator=new SessionProcessCoordinator(),entered=deferred<void>(),finish=deferred<void>();
    const first=path('connection','series','first'),middle=path('connection','series','middle'),last=path('connection','series','last');
    const mutation=coordinator.runSchedule([first,last],async()=>{entered.resolve();await finish.promise;throw new Error('fixture update failed');});
    const observed=expect(mutation).rejects.toThrow('fixture update failed');
    await entered.promise;
    try{
      for(const affected of [first,last,path('connection','series')]){
        expect(await coordinator.trySchedule([affected],async()=>true)).toBeUndefined();
      }
      expect(await coordinator.trySchedule([middle],async()=>true)).toBe(true);
    }finally{
      finish.resolve();
      await observed;
    }
    expect(await coordinator.trySchedule([first,last],async()=>true)).toBe(true);
  });

  it('preserves caller context across a wait and only permits nested reads in the reservation',async()=>{
    const coordinator=new SessionProcessCoordinator(),actor=new AsyncLocalStorage<string>();
    const held=deferred<void>(),release=deferred<void>();
    const own=path('connection','series','one'),sibling=path('connection','series','two');
    const first=actor.run('worker',()=>coordinator.runSchedule([own],async()=>{
      held.resolve();
      await release.promise;
      expect(actor.getStore()).toBe('worker');
    }));
    await held.promise;
    const second=actor.run('organizer',()=>coordinator.runSchedule([own],async()=>{
      expect(actor.getStore()).toBe('organizer');
      expect(await coordinator.readSchedule([own],async()=>actor.getStore())).toBe('organizer');
      const widened=()=>coordinator.readSchedule([sibling],async()=>true);
      await expect(widened()).rejects.toThrow('outside schedule reservation');
    }));
    release.resolve();
    await Promise.all([first,second]);
    expect(await coordinator.readSchedule([sibling],async()=>true)).toBe(true);
  });

  it('does not acquire part of a set while an earlier overlapping operation is active',async()=>{
    const coordinator=new SessionProcessCoordinator(),held=deferred<void>(),release=deferred<void>(),order:string[]=[];
    const left=path('connection','series','left'),right=path('connection','series','right');
    const alreadySending=coordinator.runSchedule([left],async()=>{held.resolve();await release.promise;order.push('left');});
    await held.promise;
    const pair=coordinator.runSchedule([left,right],async()=>{order.push('pair');});
    const following=coordinator.runSchedule([right],async()=>{order.push('right');});
    try{
      expect(await coordinator.trySchedule([right],async()=>true)).toBeUndefined();
      expect(order).toEqual([]);
    }finally{
      release.resolve();
      await Promise.all([alreadySending,pair,following]);
    }
    expect(order).toEqual(['left','pair','right']);
  });
});
