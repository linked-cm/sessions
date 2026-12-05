import {currentRead} from './fixtures/current-read.js';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {LinkedStorage} from '@_linked/core/utils/LinkedStorage';
import {ShapeCatalog} from '@_linked/core/utils/ShapeCatalog';
import {sessionsModelShapes} from '../src/models.js';
import {createSessionDtoRefresher} from '../src/client/sessionEvents.js';
import {createSessionManagementViews} from '../src/client/sessionManagementViews.js';
const scope={organizationId:'synthetic-org',applicationId:'synthetic-app',environmentId:'test'};
let queries:any[],read:ReturnType<typeof vi.fn<(query:any)=>Promise<any[]>>>;
const catalog=()=>ShapeCatalog.from(sessionsModelShapes.map(s=>s.shape));
beforeEach(()=>{queries=[];read=vi.fn(async(q:any)=>{queries.push(q.toJSON());return [];});LinkedStorage.setDefaultDataset({readQuery:currentRead(read)} as any);});
afterEach(()=>vi.useRealTimers());
it('owns a genuine Core live handle with a safe explicit projection on the existing dataset',async()=>{
 const rows:any[]=[];const view=createSessionManagementViews({scope,catalog:catalog(),privateRefreshers:[],onSchedule:r=>rows.push(r)});
 await view.schedule;
 expect(read).toHaveBeenCalled();expect(rows.at(-1)).toEqual([]);expect(typeof view.schedule.key).toBe('string');
 const serialized=JSON.stringify(queries);
 expect(serialized).toContain('startUtc');expect(serialized).not.toMatch(/credentialReference|encryptedGrant|privateDestination|personalJoin/);
 const count=read.mock.calls.length;view.dispose();await Promise.resolve();expect(read.mock.calls.length).toBe(count);
});
it('catalog identity gives separate handles to the same app physical branches',async()=>{
 const a=ShapeCatalog.from(sessionsModelShapes.map(s=>s.shape),{name:'main'}),b=ShapeCatalog.from(sessionsModelShapes.map(s=>s.shape),{name:'draft'});
 const main=createSessionManagementViews({scope,catalog:a,privateRefreshers:[],onSchedule:()=>{}});
 const draft=createSessionManagementViews({scope,catalog:b,privateRefreshers:[],onSchedule:()=>{}});
 expect(main.schedule.key).not.toBe(draft.schedule.key);await main.schedule;await draft.schedule;main.dispose();draft.dispose();
});
it('has no periodic refresh owner and keeps explicit refresh/disposal usable',async()=>{
 vi.useFakeTimers();const dto={refresh:vi.fn(async()=>{}),clear:vi.fn()};
 const view=createSessionManagementViews({scope,catalog:catalog(),privateRefreshers:[dto],onSchedule:()=>{}});
 await view.schedule;const initial=read.mock.calls.length;
 await vi.advanceTimersByTimeAsync(120_000);expect(read.mock.calls.length).toBe(initial);expect(dto.refresh).not.toHaveBeenCalled();
 await view.refresh();expect(read.mock.calls.length).toBeGreaterThan(initial);expect(dto.refresh).toHaveBeenCalledTimes(1);
 view.dispose();expect(dto.clear).toHaveBeenCalledTimes(1);const settled=read.mock.calls.length;
 await view.refresh();await vi.advanceTimersByTimeAsync(120_000);expect(read.mock.calls.length).toBe(settled);expect(dto.refresh).toHaveBeenCalledTimes(1);
});

it('private aggregates use only safe DTO reads and invalid dates retain the last valid schedule',async()=>{
 let registration='pending',invalid=false;
 read.mockImplementation(async(q:any)=>{
  const json=q.toJSON();queries.push(json);
  if(json.shape===sessionsModelShapes.find(s=>s.name==='SessionOccurrence')!.shape.id)return [{id:'occurrence',session:{title:'Call'},startUtc:invalid?null:new Date('2026-11-01T18:00:00Z'),endUtc:new Date('2026-11-01T19:00:00Z'),timezone:'UTC',state:'scheduled',revision:'r1'}];
  return [];
 });
 const schedule=vi.fn(),changed=vi.fn(),error=vi.fn();
 const dto=createSessionDtoRefresher({read:async()=>({state:registration}),apply:changed,clear:()=>{}});
 const view=createSessionManagementViews({scope,catalog:catalog(),privateRefreshers:[dto],onSchedule:schedule,onError:error});
 await view.schedule;await Promise.all(view.aggregateDependencies.map(h=>h.refresh()));
 expect(schedule).toHaveBeenCalled();registration='approved';await view.aggregateDependencies[0]!.refresh();await Promise.resolve();
 expect(changed).toHaveBeenLastCalledWith({state:'approved'});
 expect(queries.every(q=>q.shape===sessionsModelShapes.find(s=>s.name==='SessionOccurrence')!.shape.id)).toBe(true);
 const good=schedule.mock.calls.length;invalid=true;await view.schedule.refresh();
 expect(error).toHaveBeenCalled();expect(schedule.mock.calls.length).toBe(good);view.dispose();
});
