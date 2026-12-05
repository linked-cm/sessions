import type {CalEventData} from '@linked.cm/calendar/types';
import {parseInstant,assertTimeZone} from '@linked.cm/notifications/models';

export interface SessionCalendarOccurrence {
  id:string;title:string;startUtc:string;endUtc:string;timezone:string;
  revision:string;state:string;syncState:string;categoryId?:string;
}
export interface SessionJoinRoutes {baseUrl:string;pathForOccurrence?:(id:string)=>string}

/** Stable application route only: no provider link, access token or recipient ID. */
export function sessionJoinUrl(id:string,routes:SessionJoinRoutes):string {
  const base=new URL(routes.baseUrl);
  const loopback=['localhost','127.0.0.1','[::1]'].includes(base.hostname);
  if((base.protocol!=='https:'&&!(base.protocol==='http:'&&loopback))||base.username||base.password||base.search||base.hash) {
    throw new TypeError('Trusted application base URL required');
  }
  const path=routes.pathForOccurrence?.(id)??'/sessions/'+encodeURIComponent(id)+'/join';
  if(!path.startsWith('/')||path.startsWith('//'))throw new TypeError('Application-relative join path required');
  const url=new URL(path,base);
  if(url.origin!==base.origin||url.username||url.password||url.search||url.hash)throw new TypeError('Join URL must be a path on the application origin');
  return url.toString();
}

/** Controlled projection into the existing Linked Calendar; this stores or fetches nothing. */
export function toCalendarEvent(occurrence:SessionCalendarOccurrence,routes:SessionJoinRoutes,
  translate:(key:'sessions.calendar.syncPending'|'sessions.calendar.cancelled')=>string,
  policy:{staleData:'suppress'|'last-known'}={staleData:'suppress'}):CalEventData {
  const start=parseInstant(occurrence.startUtc),end=parseInstant(occurrence.endUtc);
  if(end<=start)throw new TypeError('Calendar occurrence must end after start');
  const cancelled=occurrence.state==='cancelled';
  const stale=occurrence.syncState!=='synced'||occurrence.state!=='scheduled';
  return {id:occurrence.id,title:occurrence.title,start,end,tz:assertTimeZone(occurrence.timezone),kind:'session',
    ...(occurrence.categoryId?{colorKey:occurrence.categoryId}:{}),
    ...(!cancelled&&occurrence.state==='scheduled'&&(!stale||policy.staleData==='last-known')?{virtualUrl:sessionJoinUrl(occurrence.id,routes)}:{}),
    ...(cancelled?{alert:{tone:'danger' as const,label:translate('sessions.calendar.cancelled')}}:
      stale?{alert:{tone:'warn' as const,label:translate('sessions.calendar.syncPending')}}:{}),
    meta:{revision:occurrence.revision,state:occurrence.state,syncState:occurrence.syncState}};
}
