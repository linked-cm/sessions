import {parseInstant} from '@linked.cm/notifications/models';
import {snapshotZoomInput} from './snapshotZoomInput.js';
import type {ZoomSettingsV1,OrganizerZoomSettings} from '../../../contracts/zoom.js';

const object=(value:unknown):Record<string,unknown>=>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw new TypeError('Zoom settings object required');
  return value as Record<string,unknown>;
};
const keys=(value:Record<string,unknown>,allowed:readonly string[])=>{
  if(Object.keys(value).some(key=>!allowed.includes(key)))throw new TypeError('Unsupported Zoom setting');
};
const integer=(value:unknown,min:number,max=Number.MAX_SAFE_INTEGER)=>{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)throw new TypeError('Invalid Zoom integer setting');
};
const string=(value:unknown)=>{if(typeof value!=='string'||!value.trim())throw new TypeError('Invalid Zoom string setting');};
const boolean=(value:unknown)=>{if(typeof value!=='boolean')throw new TypeError('Invalid Zoom boolean setting');};
const enumValue=(value:unknown,allowed:readonly unknown[])=>{if(!allowed.includes(value))throw new TypeError('Invalid Zoom enum setting');};
/** Strict requested-write subset. Omitted and unsupported provider-owned fields remain on Zoom. */
export function validateZoomSettings(value:unknown,allowHost=false,full=false):Partial<ZoomSettingsV1>|Partial<OrganizerZoomSettings>{
  const source=object(snapshotZoomInput(value));
  if(!allowHost&&'hostUserId'in source)throw new TypeError('Host is selected by the authorized connection');
  keys(source,['version','type','recurrence','settings',...(allowHost?['hostUserId']:[])]);
  if(full||source.version!==undefined)enumValue(source.version,[1]);
  if((full&&allowHost)||source.hostUserId!==undefined)string(source.hostUserId);
  if(source.type!==undefined)enumValue(source.type,[2,3,8]);
  if(source.recurrence!==undefined){
    const recurrence=object(source.recurrence);
    keys(recurrence,['type','repeat_interval','weekly_days','monthly_day','monthly_week','monthly_week_day','end_times','end_date_time']);
    enumValue(recurrence.type,[1,2,3]);
    if(recurrence.repeat_interval!==undefined)integer(recurrence.repeat_interval,1);
    if(recurrence.weekly_days!==undefined){
      string(recurrence.weekly_days);
      const days=(recurrence.weekly_days as string).split(',');
      if(days.some(day=>! /^[1-7]$/.test(day))||new Set(days).size!==days.length||recurrence.type!==2)throw new TypeError('Invalid Zoom weekly recurrence');
    }
    if(recurrence.monthly_day!==undefined)integer(recurrence.monthly_day,1,31);
    if(recurrence.monthly_week!==undefined)enumValue(recurrence.monthly_week,[-1,1,2,3,4]);
    if(recurrence.monthly_week_day!==undefined)integer(recurrence.monthly_week_day,1,7);
    if(['monthly_day','monthly_week','monthly_week_day'].some(key=>recurrence[key]!==undefined)&&recurrence.type!==3)throw new TypeError('Invalid Zoom monthly recurrence');
    if((recurrence.monthly_week!==undefined)!==(recurrence.monthly_week_day!==undefined)||
      (recurrence.monthly_day!==undefined&&recurrence.monthly_week!==undefined))throw new TypeError('Choose one Zoom monthly recurrence form');
    if(recurrence.end_times!==undefined)integer(recurrence.end_times,1);
    if(recurrence.end_date_time!==undefined){string(recurrence.end_date_time);parseInstant(recurrence.end_date_time as string);}
    if(recurrence.end_times!==undefined&&recurrence.end_date_time!==undefined)throw new TypeError('Choose one Zoom recurrence ending');
  }
  if(source.settings!==undefined){
    const settings=object(source.settings),booleans=['meeting_authentication','waiting_room','join_before_host','mute_upon_entry','host_video',
      'participant_video','registrants_email_notification','registrants_confirmation_email'];
    keys(settings,[...booleans,'approval_type','registration_type','authentication_option','auto_recording','breakout_room']);
    for(const key of booleans)if(settings[key]!==undefined)boolean(settings[key]);
    if(settings.approval_type!==undefined)enumValue(settings.approval_type,[0,1,2]);
    if(settings.registration_type!==undefined)enumValue(settings.registration_type,[1,2,3]);
    if(settings.authentication_option!==undefined)string(settings.authentication_option);
    if(settings.auto_recording!==undefined)enumValue(settings.auto_recording,['local','cloud','none']);
    if(settings.breakout_room!==undefined){
      const breakout=object(settings.breakout_room);keys(breakout,['enable','rooms']);boolean(breakout.enable);
      if(breakout.rooms!==undefined){
        if(!Array.isArray(breakout.rooms))throw new TypeError('Invalid Zoom breakout rooms');
        for(const value of breakout.rooms){const room=object(value);keys(room,['name','participants']);string(room.name);
          if(!Array.isArray(room.participants))throw new TypeError('Invalid Zoom breakout participants');
          room.participants.forEach(string);}
      }
    }
  }
  return source as Partial<ZoomSettingsV1>;
}
