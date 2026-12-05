import {Shape} from '@_linked/core/shapes/Shape';
import type {ShapeSet} from '@_linked/core/collections/ShapeSet';
import {literalProperty,objectProperty} from '@_linked/core/shapes/SHACL';
import {xsd} from '@_linked/core/ontologies/xsd';
import {linkedShape} from '../package.js';
import {ns} from '@linked.cm/sessions-ont';

// Explicit metadata works in runtimes without decorator transforms.
function literals(type: typeof Shape, fields:Record<string,string>):void {
  for (const [name,kind] of Object.entries(fields)) {
    const datatype = kind==='Date'?xsd.dateTime:kind==='number'||kind==='number[]'?xsd.integer:kind==='boolean'?xsd.boolean:xsd.string;
    literalProperty({path:ns(name),datatype,...(kind.endsWith('[]')?{}:{maxCount:1})})(type.prototype,name,{});
  }
}

/** Every backend query also enforces these fields; metadata is not auth. */
export class SessionRecord extends Shape {
  static targetClass = ns('SessionRecord');
  declare readonly organizationId:string;
  declare readonly applicationId:string;
  declare readonly environmentId:string;
  declare readonly branchId:string;
}
literals(SessionRecord,{organizationId:'string',applicationId:'string',environmentId:'string',branchId:'string'});
linkedShape(SessionRecord);

export class SessionInitializationMarker extends SessionRecord {
  static targetClass=ns('SessionInitializationMarker');
  declare readonly flag:boolean;
}
literals(SessionInitializationMarker,{flag:'boolean'});
linkedShape(SessionInitializationMarker);

export class SessionConnection extends SessionRecord {
  static targetClass = ns('SessionConnection');
  declare readonly providerKind:string;
  declare readonly providerAccountId:string;
  declare readonly credentialReference:string;
  declare readonly health:string;
  declare readonly grantedScopes:string[];
  declare readonly grantedApplicationIds:string[];
  declare readonly authorizedBy:string;
  /** Server time at which this authorization became authoritative. Absent on legacy rows. */
  declare readonly authorizedNotBefore:Date;
  /** Set with the disconnect fence; cleared only after provider account metadata is removed. */
  declare readonly pendingUnlink:boolean;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(SessionConnection,{"providerKind":"string","providerAccountId":"string","credentialReference":"string","health":"string","grantedScopes":"string[]","grantedApplicationIds":"string[]","authorizedBy":"string","authorizedNotBefore":"Date","pendingUnlink":"boolean"});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(SessionConnection.prototype,'initialized',{});
linkedShape(SessionConnection);

export class ZoomGrantRecord extends SessionRecord {
  static targetClass=ns('ZoomGrantRecord');
  declare readonly connection:SessionConnection;
  declare readonly version:string;
  declare readonly encryptedGrant:string;
  declare readonly state:string;
  declare readonly ownerToken:string;
  declare readonly generation:number;
  declare readonly leaseUntil:Date;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(ZoomGrantRecord,{version:'string',encryptedGrant:'string',state:'string',ownerToken:'string',generation:'number',leaseUntil:'Date'});
objectProperty({path:ns('connection'),shape:SessionConnection,maxCount:1})(ZoomGrantRecord.prototype,'connection',{});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(ZoomGrantRecord.prototype,'initialized',{});
linkedShape(ZoomGrantRecord);

export class ZoomOAuthState extends SessionRecord {
  static targetClass=ns('ZoomOAuthState');
  declare readonly actorId:string;
  declare readonly connectionId:string;
  declare readonly redirectUri:string;
  declare readonly encryptedVerifier:string;
  declare readonly expiresAt:Date;
  declare readonly used:boolean;
  /** Server time when this pending OAuth authorization was initiated. Absent on legacy states. */
  declare readonly initiatedAt:Date;
  declare readonly ownerToken:string;
}
literals(ZoomOAuthState,{actorId:'string',connectionId:'string',redirectUri:'string',encryptedVerifier:'string',expiresAt:'Date',used:'boolean',initiatedAt:'Date',ownerToken:'string'});
linkedShape(ZoomOAuthState);

export class SessionCommandResult extends SessionRecord {
  static targetClass=ns('SessionCommandResult');
  declare readonly actorId:string;
  declare readonly jobId:string;
  declare readonly operationId:string;
  declare readonly outcomeState:string;
  declare readonly encryptedResult:string;
}
literals(SessionCommandResult,{actorId:'string',jobId:'string',operationId:'string',outcomeState:'string',encryptedResult:'string'});
linkedShape(SessionCommandResult);

export class SessionAppPolicy extends SessionRecord {
  static targetClass = ns('SessionAppPolicy');
  declare readonly connection:SessionConnection;
  declare readonly allowedIdentityRoutes:string[];
  declare readonly defaultIdentityRoute:string;
  declare readonly joinEarlyMinutes:number;
  declare readonly requireRecordingConsent:boolean;
  declare readonly publication:string;
}
literals(SessionAppPolicy,{"allowedIdentityRoutes":"string[]","defaultIdentityRoute":"string","joinEarlyMinutes":"number","requireRecordingConsent":"boolean","publication":"string"});
objectProperty({path:ns('connection'),shape:SessionConnection,maxCount:1})(SessionAppPolicy.prototype,'connection',{});
linkedShape(SessionAppPolicy);

export class Session extends SessionRecord {
  static targetClass = ns('Session');
  declare readonly connection:SessionConnection;
  declare readonly title:string;
  declare readonly description:string;
  declare readonly kind:string;
  declare readonly publication:string;
  declare readonly categoryId:string;
  declare readonly origin:string;
  declare readonly providerSessionId:string;
  declare readonly timezone:string;
  declare readonly revision:string;
  declare readonly providerRegistrationMode?:'zoom:scheduled:v1'|'zoom:recurring:1:v1'|'zoom:recurring:2:v1'|'zoom:recurring:3:v1'|'unsupported:v1';
  declare readonly syncCheckpoint:SessionSyncCheckpoint;
}
literals(Session,{"title":"string","description":"string","kind":"string","publication":"string","categoryId":"string","origin":"string","providerSessionId":"string","timezone":"string","revision":"string","providerRegistrationMode":"string"});
objectProperty({path:ns('connection'),shape:SessionConnection,maxCount:1})(Session.prototype,'connection',{});
objectProperty({path:ns('syncCheckpoint'),shape:['@linked.cm/sessions','SessionSyncCheckpoint'],maxCount:1})(Session.prototype,'syncCheckpoint',{});
linkedShape(Session);

export class SessionOccurrence extends SessionRecord {
  static targetClass = ns('SessionOccurrence');
  declare readonly session:Session;
  declare readonly providerOccurrenceId:string;
  declare readonly reminderGeneration:string;
  declare readonly reminderState?:string;
  declare readonly activeReminderRevisionId?:string;
  declare readonly startUtc:Date;
  declare readonly endUtc:Date;
  declare readonly timezone:string;
  declare readonly revision:string;
  declare readonly state:string;
  declare readonly lastSyncedAt:Date;
}
literals(SessionOccurrence,{"providerOccurrenceId":"string","reminderGeneration":"string","reminderState":"string","activeReminderRevisionId":"string","startUtc":"Date","endUtc":"Date","timezone":"string","revision":"string","state":"string","lastSyncedAt":"Date"});
objectProperty({path:ns('session'),shape:Session,maxCount:1})(SessionOccurrence.prototype,'session',{});
linkedShape(SessionOccurrence);

export class SessionInstance extends SessionRecord {
  static targetClass = ns('SessionInstance');
  declare readonly occurrence:SessionOccurrence;
  declare readonly providerInstanceId:string;
  declare readonly actualStart:Date;
  declare readonly actualEnd:Date;
  declare readonly state:string;
}
literals(SessionInstance,{"providerInstanceId":"string","actualStart":"Date","actualEnd":"Date","state":"string"});
objectProperty({path:ns('occurrence'),shape:SessionOccurrence,maxCount:1})(SessionInstance.prototype,'occurrence',{});
linkedShape(SessionInstance);

export class SessionRegistration extends SessionRecord {
  static targetClass = ns('SessionRegistration');
  declare readonly session:Session;
  declare readonly occurrence:SessionOccurrence;
  declare readonly accountId:string;
  declare readonly personId:string;
  declare readonly identityRoute:string;
  declare readonly privateIdentityReference:string;
  declare readonly providerRegistrantId:string;
  declare readonly privateJoinReference:string;
  declare readonly state:string;
  declare readonly revision:string;
  declare readonly coverageScope:string;
  declare readonly replacedRegistrationId:string;
  declare readonly coveredOccurrenceIds:string[];
  declare readonly operationId:string;
  declare readonly operationState:string;
  declare readonly encryptedOperation:string;
  declare readonly guard:RegistrationGuard;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(SessionRegistration,{"accountId":"string","personId":"string","identityRoute":"string","privateIdentityReference":"string","providerRegistrantId":"string","privateJoinReference":"string","state":"string","revision":"string","coverageScope":"string","replacedRegistrationId":"string"});
objectProperty({path:ns('session'),shape:Session,maxCount:1})(SessionRegistration.prototype,'session',{});
objectProperty({path:ns('occurrence'),shape:SessionOccurrence,maxCount:1})(SessionRegistration.prototype,'occurrence',{});
literals(SessionRegistration,{coveredOccurrenceIds:'string[]',operationId:'string',operationState:'string',encryptedOperation:'string'});
objectProperty({path:ns('guard'),shape:['@linked.cm/sessions','RegistrationGuard'],maxCount:1})(SessionRegistration.prototype,'guard',{});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(SessionRegistration.prototype,'initialized',{});
linkedShape(SessionRegistration);

/** One lease for all overlapping coverage of a canonical person/provider meeting. */
export class RegistrationGuard extends SessionRecord {
  static targetClass=ns('RegistrationGuard');
  declare readonly session:Session;
  declare readonly personId:string;
  declare readonly ownerToken:string;
  declare readonly generation:number;
  declare readonly leaseUntil:Date;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(RegistrationGuard,{personId:'string',ownerToken:'string',generation:'number',leaseUntil:'Date'});
objectProperty({path:ns('session'),shape:Session,maxCount:1})(RegistrationGuard.prototype,'session',{});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(RegistrationGuard.prototype,'initialized',{});
linkedShape(RegistrationGuard);

export class RegistrationIdentityPreview extends SessionRecord {
  static targetClass=ns('RegistrationIdentityPreview');
  declare readonly registration:SessionRegistration;
  declare readonly actorId:string;
  declare readonly personId:string;
  declare readonly registrationRevision:string;
  declare readonly policyRevision:string;
  declare readonly coveredOccurrenceIds:string[];
  declare readonly encryptedPreview:string;
  declare readonly expiresAt:Date;
  declare readonly used:boolean;
  declare readonly operationId:string;
}
literals(RegistrationIdentityPreview,{actorId:'string',personId:'string',registrationRevision:'string',policyRevision:'string',
  coveredOccurrenceIds:'string[]',encryptedPreview:'string',expiresAt:'Date',used:'boolean',operationId:'string'});
objectProperty({path:ns('registration'),shape:SessionRegistration,maxCount:1})(RegistrationIdentityPreview.prototype,'registration',{});
linkedShape(RegistrationIdentityPreview);

/** A provider registrant cannot silently attach to a second canonical person. */
export class RegistrationProviderBinding extends SessionRecord {
  static targetClass=ns('RegistrationProviderBinding');
  declare readonly connectionId:string;
  declare readonly providerSessionId:string;
  declare readonly providerRegistrantId:string;
  declare readonly personId:string;
  declare readonly accountId:string;
  declare readonly registrationId:string;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(RegistrationProviderBinding,{connectionId:'string',providerSessionId:'string',providerRegistrantId:'string',personId:'string',accountId:'string',registrationId:'string'});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(RegistrationProviderBinding.prototype,'initialized',{});
linkedShape(RegistrationProviderBinding);

export class RegistrationRevision extends SessionRecord {
  static targetClass=ns('RegistrationRevision');
  declare readonly registration:SessionRegistration;
  declare readonly revision:string;
  declare readonly operationId:string;
  declare readonly providerRegistrantId:string;
  declare readonly state:string;
  declare readonly actorId:string;
  declare readonly recordedAt:Date;
  declare readonly encryptedSnapshot:string;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(RegistrationRevision,{revision:'string',operationId:'string',providerRegistrantId:'string',state:'string',actorId:'string',recordedAt:'Date',encryptedSnapshot:'string'});
objectProperty({path:ns('registration'),shape:SessionRegistration,maxCount:1})(RegistrationRevision.prototype,'registration',{});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(RegistrationRevision.prototype,'initialized',{});
linkedShape(RegistrationRevision);

export class SessionReminderPolicy extends SessionRecord {
  static targetClass=ns('SessionReminderPolicy');
  declare readonly connection:SessionConnection;
  declare readonly session?:Session;
  declare readonly revision:string;
  declare readonly enabled:boolean;
  declare readonly offsetsMinutes:number[];
  declare readonly channels:string[];
  declare readonly reminderTemplateKey:string;
  declare readonly reminderTemplateVersion:string;
  declare readonly changeTemplateKey:string;
  declare readonly changeTemplateVersion:string;
  declare readonly notifyChanges:boolean;
  declare readonly lateGraceMinutes:number;
  declare readonly expiryMinutesAfterStart:number;
  declare readonly staleData:string;
}
literals(SessionReminderPolicy,{revision:'string',enabled:'boolean',offsetsMinutes:'number[]',channels:'string[]',
  reminderTemplateKey:'string',reminderTemplateVersion:'string',changeTemplateKey:'string',changeTemplateVersion:'string',
  notifyChanges:'boolean',lateGraceMinutes:'number',expiryMinutesAfterStart:'number',staleData:'string'});
objectProperty({path:ns('connection'),shape:SessionConnection,maxCount:1})(SessionReminderPolicy.prototype,'connection',{});
objectProperty({path:ns('session'),shape:Session,maxCount:1})(SessionReminderPolicy.prototype,'session',{});
linkedShape(SessionReminderPolicy);

/** Per-recipient projection revision; roster changes never re-key another person's reminders. */
export class SessionReminderSource extends SessionRecord {
  static targetClass=ns('SessionReminderSource');
  declare readonly occurrence:SessionOccurrence;
  declare readonly personId:string;
  declare readonly fingerprint:string;
  declare readonly revision:string;
  declare readonly generation:number;
  declare readonly scheduleFingerprint:string;
  declare readonly changeId:string;
  declare readonly changeAt:Date;
  declare readonly title:string;
  declare readonly startUtc:Date;
  declare readonly endUtc:Date;
  declare readonly timezone:string;
  declare readonly state:string;
  declare readonly previousStartUtc:Date;
  declare readonly previousEndUtc:Date;
  declare readonly previousTimezone:string;
  declare readonly previousState:string;
  declare readonly previousTitle:string;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(SessionReminderSource,{personId:'string',fingerprint:'string',revision:'string',generation:'number',scheduleFingerprint:'string',
  changeId:'string',changeAt:'Date',title:'string',startUtc:'Date',endUtc:'Date',timezone:'string',state:'string',previousStartUtc:'Date',
  previousEndUtc:'Date',previousTimezone:'string',previousState:'string',previousTitle:'string'});
objectProperty({path:ns('occurrence'),shape:SessionOccurrence,maxCount:1})(SessionReminderSource.prototype,'occurrence',{});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(SessionReminderSource.prototype,'initialized',{});
linkedShape(SessionReminderSource);

/** One occurrence row for a provider registrant. Contact fields stay in authenticated ciphertext. */
export class SessionProviderRegistrant extends SessionRecord {
  static targetClass=ns('SessionProviderRegistrant');
  declare readonly connection:SessionConnection;
  declare readonly session:Session;
  declare readonly occurrence:SessionOccurrence;
  declare readonly providerRegistrantId:string;
  declare readonly providerAccountId:string;
  declare readonly personId:string;
  declare readonly aliasId:string;
  declare readonly revision:string;
  declare readonly dataRevision:string;
  declare readonly state:string;
  declare readonly recordedAt:Date;
  declare readonly encryptedRegistrant:string;
  declare readonly present?:boolean;
  declare readonly completedObservationRevision?:string;
}
literals(SessionProviderRegistrant,{providerRegistrantId:'string',providerAccountId:'string',personId:'string',aliasId:'string',revision:'string',dataRevision:'string',state:'string',recordedAt:'Date',encryptedRegistrant:'string',present:'boolean',completedObservationRevision:'string'});
objectProperty({path:ns('connection'),shape:SessionConnection,maxCount:1})(SessionProviderRegistrant.prototype,'connection',{});
objectProperty({path:ns('session'),shape:Session,maxCount:1})(SessionProviderRegistrant.prototype,'session',{});
objectProperty({path:ns('occurrence'),shape:SessionOccurrence,maxCount:1})(SessionProviderRegistrant.prototype,'occurrence',{});
linkedShape(SessionProviderRegistrant);

/** Session audience selection. A missing row is disabled, and a stored false value remains stored. */
export class SessionReminderAudience extends SessionRecord {
  static targetClass=ns('SessionReminderAudience');
  declare readonly session:Session;
  /** Provider-registry audience selection. The stored predicate remains source. */
  declare readonly audienceSource:string;
  declare readonly enabled:boolean;
  declare readonly revision:string;
  declare readonly coverageRevision?:string;
  declare readonly registryRefreshEvidence?:string;
  declare readonly registryRefreshEpoch?:string;
  declare readonly health:string;
  declare readonly lastCompleteAt:Date;
}
literals(SessionReminderAudience,{enabled:'boolean',revision:'string',coverageRevision:'string',registryRefreshEvidence:'string',registryRefreshEpoch:'string',health:'string',lastCompleteAt:'Date'});
literalProperty({path:ns('source'),datatype:xsd.string,maxCount:1})(SessionReminderAudience.prototype,'audienceSource',{});
objectProperty({path:ns('session'),shape:Session,maxCount:1})(SessionReminderAudience.prototype,'session',{});
linkedShape(SessionReminderAudience);

/** Content-addressed recipient references. Contact details stay in the existing registry. */
export class SessionReminderRevision extends SessionRecord {
  static targetClass=ns('SessionReminderRevision');
  declare readonly occurrence:SessionOccurrence;
  declare readonly manifest:string;
}
literals(SessionReminderRevision,{manifest:'string'});
objectProperty({path:ns('occurrence'),shape:SessionOccurrence,maxCount:1})(SessionReminderRevision.prototype,'occurrence',{});
linkedShape(SessionReminderRevision);

export class Attendance extends SessionRecord {
  static targetClass = ns('Attendance');
  declare readonly instance:SessionInstance;
  declare readonly registration:SessionRegistration;
  declare readonly providerParticipantId:string;
  declare readonly matchingEvidence:string;
  declare readonly confidence:string;
  declare readonly correctionActorId:string;
  declare readonly privateIdentityReference:string;
  declare readonly joinedAt:Date;
  declare readonly leftAt:Date;
}
literals(Attendance,{"providerParticipantId":"string","matchingEvidence":"string","confidence":"string","correctionActorId":"string","privateIdentityReference":"string","joinedAt":"Date","leftAt":"Date"});
objectProperty({path:ns('instance'),shape:SessionInstance,maxCount:1})(Attendance.prototype,'instance',{});
objectProperty({path:ns('registration'),shape:SessionRegistration,maxCount:1})(Attendance.prototype,'registration',{});
linkedShape(Attendance);

export class Recording extends SessionRecord {
  static targetClass = ns('Recording');
  declare readonly instance:SessionInstance;
  declare readonly providerRecordingId:string;
  declare readonly state:string;
  declare readonly privateAccessReference:string;
  declare readonly expiresAt:Date;
  declare readonly entitlementPolicyId:string;
  declare readonly consentNoticeId:string;
}
literals(Recording,{"providerRecordingId":"string","state":"string","privateAccessReference":"string","expiresAt":"Date","entitlementPolicyId":"string","consentNoticeId":"string"});
objectProperty({path:ns('instance'),shape:SessionInstance,maxCount:1})(Recording.prototype,'instance',{});
linkedShape(Recording);

export class GroupPlan extends SessionRecord {
  static targetClass = ns('GroupPlan');
  declare readonly occurrence:SessionOccurrence;
  declare readonly groupIds:string[];
  declare readonly version:string;
  declare readonly snapshotReference:string;
  declare readonly state:string;
  declare readonly overrideActorId:string;
}
literals(GroupPlan,{"groupIds":"string[]","version":"string","snapshotReference":"string","state":"string","overrideActorId":"string"});
objectProperty({path:ns('occurrence'),shape:SessionOccurrence,maxCount:1})(GroupPlan.prototype,'occurrence',{});
linkedShape(GroupPlan);

export class SessionSyncCheckpoint extends SessionRecord {
  static targetClass = ns('SessionSyncCheckpoint');
  declare readonly connection:SessionConnection;
  declare readonly session:Session;
  declare readonly eventId:string;
  declare readonly operationId:string;
  declare readonly lastEventAt:Date;
  declare readonly nextAuditAt:Date;
  declare readonly state:string;
  declare readonly providerSessionId:string;
  declare readonly ownerToken:string;
  declare readonly generation:number;
  declare readonly leaseUntil:Date;
  declare readonly pendingSnapshot:string;
  declare readonly initialized:ShapeSet<SessionInitializationMarker>;
}
literals(SessionSyncCheckpoint,{"eventId":"string","operationId":"string","lastEventAt":"Date","nextAuditAt":"Date","state":"string"});
objectProperty({path:ns('connection'),shape:SessionConnection,maxCount:1})(SessionSyncCheckpoint.prototype,'connection',{});
objectProperty({path:ns('session'),shape:Session,maxCount:1})(SessionSyncCheckpoint.prototype,'session',{});
literals(SessionSyncCheckpoint,{providerSessionId:'string',ownerToken:'string',generation:'number',leaseUntil:'Date',pendingSnapshot:'string'});
objectProperty({path:ns('initialized'),shape:SessionInitializationMarker})(SessionSyncCheckpoint.prototype,'initialized',{});
linkedShape(SessionSyncCheckpoint);

export const sessionsModelShapes = [SessionRecord,SessionInitializationMarker,SessionConnection,ZoomGrantRecord,ZoomOAuthState,SessionCommandResult,SessionAppPolicy,Session,SessionOccurrence,SessionInstance,SessionRegistration,RegistrationGuard,RegistrationIdentityPreview,RegistrationProviderBinding,RegistrationRevision,SessionReminderPolicy,SessionReminderSource,SessionProviderRegistrant,SessionReminderAudience,SessionReminderRevision,Attendance,Recording,GroupPlan,SessionSyncCheckpoint] as const;
