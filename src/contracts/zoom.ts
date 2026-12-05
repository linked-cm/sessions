/** Zoom settings are explicit/versioned; unrecognized settings stay on Zoom. Backend host selection only. */
export interface ZoomSettingsV1 {
  version:1;
  hostUserId:string;
  type?:2|3|8;
  recurrence?:Readonly<Record<string,unknown>>;
  settings?: {
    approval_type?:0|1|2;
    registration_type?:1|2|3;
    meeting_authentication?:boolean;
    authentication_option?:string;
    waiting_room?:boolean;
    join_before_host?:boolean;
    mute_upon_entry?:boolean;
    host_video?:boolean;
    participant_video?:boolean;
    auto_recording?:'local'|'cloud'|'none';
    registrants_email_notification?:boolean;
    registrants_confirmation_email?:boolean;
    breakout_room?:{enable:boolean;rooms?:Array<{name:string;participants:string[]}>};
  };
}
/** Organizer settings: host is selected from the authorized connection. */
export type OrganizerZoomSettings = Omit<ZoomSettingsV1, 'hostUserId'>;
