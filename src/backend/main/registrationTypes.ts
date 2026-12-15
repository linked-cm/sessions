import type {RuntimeContext} from '@linked.cm/notifications';
import type {AuthorizedMainContext} from '../../contracts/runtime.js';
import type {EditScope} from '../../contracts/provider.js';
import type {SessionRef} from '../../contracts/sessions.js';
import type {RegistrationRecord,RegistrationTarget,RegistrationPolicy,RegistrationPreviewRecord} from '../registration/types.js';

export type WorkflowRegistrationRecord=RegistrationRecord;
/** Domain persistence; serialization belongs to the single runtime, not graph claims. */
export interface WorkflowRegistrationRepository<Context extends RuntimeContext = AuthorizedMainContext> {
  id(ctx:Context,kind:string,key:string):string;
  target(ctx:Context,ref:SessionRef,scope:EditScope):Promise<RegistrationTarget>;
  joinScheduleHeld?(ctx:Context,target:RegistrationTarget):Promise<boolean>;
  policy(ctx:Context,target:RegistrationTarget):Promise<RegistrationPolicy>;
  read(ctx:Context,id:string):Promise<WorkflowRegistrationRecord|null>;
  list(ctx:Context,target:RegistrationTarget,personId:string):Promise<WorkflowRegistrationRecord[]>;
  create(ctx:Context,row:WorkflowRegistrationRecord):Promise<WorkflowRegistrationRecord>;
  save(ctx:Context,before:WorkflowRegistrationRecord,next:WorkflowRegistrationRecord):Promise<WorkflowRegistrationRecord>;
  preview(ctx:Context,value:RegistrationPreviewRecord):Promise<void>;
  readPreview(ctx:Context,id:string):Promise<RegistrationPreviewRecord|null>;
  consumePreview(ctx:Context,value:RegistrationPreviewRecord,operationId:string):Promise<boolean>;
  bindProvider(ctx:Context,target:RegistrationTarget,registration:WorkflowRegistrationRecord,providerId:string):Promise<boolean>;
}
