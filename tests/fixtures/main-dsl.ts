import {currentRead} from './current-read.js';
import {MainSessionStore,SessionProcessCoordinator} from '../../src/backend/main/context.js';
import {MainSessionSyncService} from '../../src/backend/main/sync.js';
import {MainZoomCommandService} from '../../src/backend/main/commands.js';
import {MainZoomConnector} from '../../src/backend/main/provider.js';
import {MainSessionOrganizerService} from '../../src/backend/main/organizer.js';
import {ZoomPrivateCodec} from '../../src/backend/providers/zoom/ZoomPrivateCodec.js';
import {zoomSnapshot} from '../../src/backend/providers/zoom/ZoomConnector.js';
import {SessionConnection,SessionCommandResult,SessionOccurrence,Session,SessionSyncCheckpoint,ZoomGrantRecord,ZoomOAuthState} from '../../src/shapes/models.js';
export const ctx={organizationId:'org-a',applicationId:'app-a',environmentId:'test',branchId:'main' as const,actorId:'human'};
export const connectionId='https://test.example/connection';
export const clock=()=>new Date('2026-11-06T00:00:00Z');
const clone=structuredClone;
function matches(row:any,where:any,resolve:(row:any)=>any):boolean {if(!where)return true;row=resolve(row);if(!row)return false;return Object.entries(where).every(([k,v]:any)=>{if(k==='')return row.id===v['@id'];if(k==='not')return !matches(row,v,resolve);if(k==='and')return v.every((x:any)=>matches(row,x,resolve));if(v&&typeof v==='object'&&!Array.isArray(v)){if('@id'in v)return row[k]?.id===v['@id'];if(Array.isArray(v.oneOf))return v.oneOf.includes(row[k]);return matches(row[k],v,resolve);}return Array.isArray(row[k])?row[k].includes(v):row[k]===v;});}
function flatAnd(where:unknown):Record<string,unknown>|undefined {
  if(!where||typeof where!=='object'||Array.isArray(where))return undefined;
  const input=where as Record<string,unknown>;
  const keys=Object.keys(input);
  if(keys.length===1&&keys[0]==='and'){
    if(!Array.isArray(input.and)||!input.and.length)return undefined;
    const merged:Record<string,unknown>={};
    for(const part of input.and){
      const inner=flatAnd(part);
      if(!inner)return undefined;
      for(const [key,value] of Object.entries(inner)){
        if(key in merged)return undefined;
        merged[key]=value;
      }
    }
    return merged;
  }
  if(keys.some(key=>key==='and'||key==='or'||key==='not'))return undefined;
  return input;
}
function scopedDelete(query:{op:unknown;mode:unknown;shape:unknown;where:unknown}):boolean {
  if(query.op!=='delete'||query.mode!=='where')return false;
  if(query.shape!==ZoomOAuthState.shape.id&&query.shape!==ZoomGrantRecord.shape.id)return false;
  const where=flatAnd(query.where);
  if(!where||!['organizationId','applicationId','environmentId','branchId'].every(key=>typeof where[key]==='string'&&where[key]))return false;
  if(query.shape===ZoomOAuthState.shape.id)return typeof where.connectionId==='string'&&where.connectionId.length>0;
  const references=[where.connection,where['']];
  return references.every(value=>value!==null&&typeof value==='object'&&
    '@id' in value&&typeof value['@id']==='string'&&value['@id'].length>0);
}
function decode(x:any):any{if(Array.isArray(x))return x.map(decode);if(x&&typeof x==='object'){if('@list'in x)return x['@list'].map(decode);if('@id'in x)return {id:x['@id']};if('@date'in x)return new Date(x['@date']);return Object.fromEntries(Object.entries(x).map(([k,v])=>[k,decode(v)]));}return x;}
/** Test-only serialized Core DSL dataset. This does not prove physical graph isolation. */
class Dataset {
 supports=['ask' as const];
 readQuery=currentRead(query=>this.selectQuery(query));
 rows=new Map<string,any[]>();queries:any[]=[];
 seed(shape:any,row:any){this.rows.set(shape.shape.id,[...(this.rows.get(shape.shape.id)??[]),clone(row)]);}
 all(shape:any){return this.rows.get(shape.shape.id)??[];}
 async selectQuery(q:any){const j=q.toJSON();this.queries.push(j);const rows=clone((this.rows.get(j.shape)??[]).filter(r=>matches(r,j.where,v=>v&&typeof v==='object'&&v.id?([...this.rows.values()].flat().find(r=>r.id===v.id)??v):v)));return j.one?(rows[0]??null):rows;}
 async createQuery(q:any){const j=q.toJSON();this.queries.push(j);let rows=this.rows.get(j.shape)??[];this.rows.set(j.shape,rows);const {__id:id,...rest}=j.data;if(!rows.some(r=>r.id===id))rows.push({id,...decode(rest)});return {id};}
 async updateQuery(q:any){const j=q.toJSON();this.queries.push(j);const rows=(this.rows.get(j.shape)??[]).filter(r=>matches(r,j.where,v=>v&&typeof v==='object'&&v.id?([...this.rows.values()].flat().find(r=>r.id===v.id)??v):v));for(const row of rows)Object.assign(row,decode(j.data));return rows.map(r=>r.id);}
 async deleteQuery(query:any){
   const descriptor=query.toJSON();
   this.queries.push(descriptor);
   if(!scopedDelete(descriptor))throw new Error('Scoped delete required');
   const resolve=(value:any)=>value&&typeof value==='object'&&value.id?
     ([...this.rows.values()].flat().find(row=>row.id===value.id)??value):value;
   const rows=this.rows.get(descriptor.shape)??[],removed=new Set<any>();
   for(const row of rows)if(matches(row,descriptor.where,resolve))removed.add(row);
   this.rows.set(descriptor.shape,rows.filter(row=>!removed.has(row)));
   return [...removed].map(row=>row.id);
 }
}
export function fixture(){const ds=new Dataset(),events:any[]=[],coordinator=new SessionProcessCoordinator();const binding:any={dataset:ds,dataRoot:'https://test.example/data',scope:{...ctx},graphRouting:'host',mainBranchId:'physical-main',executionBranchId:'physical-main',automationActorId:'worker',authorize:async(c:any)=>{if(!['human','worker'].includes(c.actorId))throw Error('principal denied')},verifyPrivateAccess:async()=>{}};
 ds.seed(SessionConnection,{id:connectionId,...ctx,providerKind:'zoom',providerAccountId:'acct',grantedApplicationIds:['app-a'],health:'connected'});
 const publisher={publish:async(c:any,e:any)=>{events.push({ctx:c,event:e});}};
 let raw:any={id:'90071992547409931234',type:8,topic:'Initial',start_time:'2026-12-01T01:00:00Z',duration:60,timezone:'Asia/Makassar',occurrences:[{occurrence_id:'o1',start_time:'2026-12-01T01:00:00Z',duration:60}],settings:{}};
 const calls:any[]=[];
 const oauth:any={grants:{coordinator},token:async()=>({accessToken:'synthetic',hostUserId:'h',accountId:'acct'}),fetcher:async(url:string,init:any)=>{calls.push({url,method:init.method,body:init.body});if(init.method==='PATCH'){const b=JSON.parse(init.body);if(b.start_time){raw.start_time=b.start_time;const occurrence=raw.occurrences.find((v:any)=>v.occurrence_id===new URL(url).searchParams.get('occurrence_id'));if(occurrence)occurrence.start_time=b.start_time;}if(b.duration)raw.duration=b.duration;if(b.topic)raw.topic=b.topic;if(b.settings)Object.assign(raw.settings,b.settings);if(b.recurrence)raw.recurrence=b.recurrence;return new Response(null,{status:204});}if(init.method==='POST')return Response.json(raw,{status:201});return Response.json(raw);}};
 const provider=new MainZoomConnector({binding,oauth,authorize:async()=>{},now:clock});
 const sync=new MainSessionSyncService(binding,provider,coordinator,{auditMs:60000,publisher,now:clock});
 const commands=new MainZoomCommandService(binding,provider,sync,new ZoomPrivateCodec({activeKeyId:'synthetic',readKey:()=>new Uint8Array(32)}),coordinator,{publisher,now:clock});
 return {ds,binding,events,provider,sync,commands,coordinator,calls,raw,publisher};}
