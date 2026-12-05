import '@_linked/core/live';
import {withShapeCatalog,type ShapeCatalog} from '@_linked/core/utils/ShapeCatalog';
import type {LiveQuery} from '@_linked/core/live/LiveQueryStore';
import type {RuntimeScope} from '@linked.cm/notifications';
import {scopeFields} from '@linked.cm/notifications/models';
import {SessionOccurrence} from '../shapes/models.js';
import type {SessionScopedRefresher} from './sessionEvents.js';

export interface ManagementScheduleRow {id:string;title:string;startUtc:string;endUtc:string;timezone:string;state:string;revision:string}
export interface SessionManagementViewsOptions {
  /** Server-canonical domain partition. COW hosts leave branchId absent. */
  scope:RuntimeScope;
  /** Existing host catalog: its identity partitions Core's live cache across physical branches. */
  catalog:ShapeCatalog;
  /** Safe authorized backend DTO reads; never generic private Shape queries. */
  privateRefreshers: readonly SessionScopedRefresher[];
  onSchedule(rows:ManagementScheduleRow[]):void;
  onError?(error:unknown):void;
}
export interface SessionManagementViews {
  readonly schedule:LiveQuery<unknown>;
  readonly aggregateDependencies:readonly SessionScopedRefresher[];
  refresh():Promise<void>;
  dispose():void;
}

/**
 * Genuine Core .live() projection on the host's existing default/routed dataset.
 * This module creates no dataset, transport or result cache and queries no credentials.
 * The view owns its handle. The host event/lifecycle owner invokes explicit refreshes;
 * this projection never schedules reads or creates a stream.
 */
export function createSessionManagementViews(options:SessionManagementViewsOptions):SessionManagementViews {
  if(!options.catalog)throw new TypeError('An existing host catalog is required for management views');
  if(!Array.isArray(options.privateRefreshers)||options.privateRefreshers.some(view=>typeof view?.refresh!=='function'||typeof view?.clear!=='function'))throw new TypeError('Scoped safe DTO refreshers are required');
  const scope=scopeFields(options.scope);
  const schedule=withShapeCatalog(options.catalog,()=>SessionOccurrence.select(p=>[
    p.session.select(s=>[s.title]),p.startUtc,p.endUtc,p.timezone,p.state,p.revision,
  ]).where(p=>p.organizationId.equals(scope.organizationId).and(p.applicationId.equals(scope.applicationId))
    .and(p.environmentId.equals(scope.environmentId)).and(p.branchId.equals(scope.branchId))).live()) as LiveQuery<unknown>;
  const aggregateDependencies=[...options.privateRefreshers];
  let disposed=false;
  const report=(error:unknown)=>{try{options.onError?.(error);}catch{/* Host telemetry cannot break observer lifecycle. */}};
  const date=(value:unknown)=>{
    if(!(value instanceof Date)&&!(typeof value==='string'&&value.trim()))throw new TypeError('Schedule date is missing');
    const parsed=new Date(value as string|Date);if(!Number.isFinite(parsed.getTime()))throw new TypeError('Schedule date is invalid');
    return parsed.toISOString();
  };
  const watch=(handle:LiveQuery<unknown>,project:(rows:any[])=>any[],onData?:(rows:any)=>void)=>{
    return handle.subscribe(state=>{
      if(disposed)return;
      if(state.status==='error'){report(state.error);return;}
      if(state.status!=='success'||state.refreshing||!Array.isArray(state.data))return;
      try{
        const rows=project(state.data).sort((a,b)=>String(a.id).localeCompare(String(b.id)));
        onData?.(rows);
      }catch(error){report(error);}// Keep the last good view data.
    });
  };
  const unsubscribes=[
    watch(schedule,rows=>rows.map(row=>({id:row.id,title:row.session?.title??'',startUtc:date(row.startUtc),endUtc:date(row.endUtc),timezone:row.timezone,state:row.state,revision:row.revision})),rows=>options.onSchedule([...rows].sort((a,b)=>a.startUtc.localeCompare(b.startUtc)||a.id.localeCompare(b.id)))),
  ];
  const refresh=async()=>{if(!disposed)await Promise.all([schedule.refresh(),...aggregateDependencies.map(view=>view.refresh())]);};
  return {schedule,aggregateDependencies,refresh,dispose(){
    if(disposed)return;disposed=true;for(const unsubscribe of unsubscribes)unsubscribe();schedule.close();for(const view of aggregateDependencies){try{view.clear();}catch(error){report(error);}}try{options.onSchedule([]);}catch(error){report(error);}
  }};
}
