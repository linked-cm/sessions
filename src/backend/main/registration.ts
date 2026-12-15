import type {AuthorizedMainContext,SessionChangePublisher} from '../../index.js';
import {RegistrationWorkflow,type RegistrationWorkflowOptions} from './registrationWorkflow.js';
import {MainSessionStore,SessionProcessCoordinator,sessionSchedulePath,type MainSessionBinding} from './context.js';
import {canonicalMeeting} from '../registration/values.js';

export interface MainRegistrationOptions extends Omit<RegistrationWorkflowOptions<AuthorizedMainContext>,'admit'|'run'>{
  binding:MainSessionBinding;coordinator:SessionProcessCoordinator;publisher:SessionChangePublisher;
}
/** The same registration state machine, with main admission and process-only serialization. */
export class MainRegistrationService extends RegistrationWorkflow<AuthorizedMainContext>{
  constructor(options:MainRegistrationOptions){
    const store=new MainSessionStore(options.binding);
    const repository=options.repository;
    const run:RegistrationWorkflowOptions<AuthorizedMainContext>['run']['run']=(ctx,account,target,operation)=>
      options.coordinator.run(store.key(ctx,'registration',canonicalMeeting(target)+'|'+account.personId),operation);
    super({...options,admit:store.admit.bind(store),repository:{...repository,
      id:repository.id.bind(repository),target:repository.target.bind(repository),policy:repository.policy.bind(repository),
      ...(repository.joinScheduleHeld?{joinScheduleHeld:repository.joinScheduleHeld.bind(repository)}:{}),
      read:repository.read.bind(repository),list:repository.list.bind(repository),preview:repository.preview.bind(repository),readPreview:repository.readPreview.bind(repository),
      consumePreview:repository.consumePreview.bind(repository),bindProvider:repository.bindProvider.bind(repository),
      create:async(ctx,row)=>{const saved=await repository.create(ctx,row);await store.changed(ctx,options.publisher,saved.occurrenceId,saved.revision);return saved;},
      save:async(ctx,before,next)=>{const saved=await repository.save(ctx,before,next);await store.changed(ctx,options.publisher,saved.occurrenceId,saved.revision);return saved;},
    },run:{
      run,
      readJoin:(ctx,account,target,operation)=>run(ctx,account,target,()=>options.coordinator.readSchedule(
        [sessionSchedulePath(ctx,target.ref.connectionId,target.sessionId,target.occurrenceId)],operation,true)),
      checkpoint:async ctx=>{await store.admit(ctx,'write');},
    }});
  }
}
