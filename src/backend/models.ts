import {setShapeGraphs} from '@_linked/core/utils/graphRouting';
import type {RuntimeContext} from '@linked.cm/notifications';
import type {ModelBinding} from '@linked.cm/notifications/backend/models';
import {assertRuntimeScope,scopeFields} from '@linked.cm/notifications/models';
import {sessionsModelShapes,SessionOccurrence,SessionInstance,SessionConnection,SessionAppPolicy,Attendance} from '../shapes/models.js';

/** Named, scoped reads; writes are owned by the registration/sync services. */
export class SessionModelProvider {
  readonly binding:ModelBinding;
  constructor(binding:ModelBinding) {
    this.binding=Object.freeze({...binding,scope:Object.freeze({...binding.scope})});
    scopeFields(binding.scope);
    const root=new URL(binding.dataRoot);
    if (!['https:','http:'].includes(root.protocol)||root.username||root.password||root.search||root.hash) throw new TypeError('Invalid data root');
    if(binding.graphRouting!==undefined&&!['package','host'].includes(binding.graphRouting))throw new TypeError('Invalid graph routing owner');
    if(binding.executionBranchId!==undefined&&!binding.executionBranchId.trim())throw new TypeError('Invalid host execution branch');
    if(binding.graphRouting!=='host')setShapeGraphs(binding.dataset,Object.fromEntries(sessionsModelShapes.map(shape =>
      [shape.shape.id,binding.dataRoot.replace(/\/+$/,'')+'/graph/sessions'])));
  }
  async check(ctx:RuntimeContext,operation:'read'|'write'):Promise<void> {
    assertRuntimeScope(ctx,this.binding.scope);
    await this.binding.authorize(ctx,operation);
  }
  async occurrences(ctx:RuntimeContext) {
    await this.check(ctx,'read');const s=scopeFields(ctx);
    return SessionOccurrence.selectAll().where(p=>p.organizationId.equals(s.organizationId)
      .and(p.applicationId.equals(s.applicationId)).and(p.environmentId.equals(s.environmentId))
      .and(p.branchId.equals(s.branchId))).exec(this.binding.dataset);
  }
  async connection(ctx:RuntimeContext,id:string) {
    await this.check(ctx,'read');const s=scopeFields(ctx);
    const row=await SessionConnection.selectAll().where(p=>p.organizationId.equals(s.organizationId)
      .and(p.applicationId.equals(s.applicationId)).and(p.environmentId.equals(s.environmentId))
      .and(p.branchId.equals(s.branchId)).and(p.equals({id}))
      .and(p.grantedApplicationIds.equals(ctx.applicationId))).one().exec(this.binding.dataset);
    return row;
  }
  async policies(ctx:RuntimeContext) {
    await this.check(ctx,'read');const s=scopeFields(ctx);
    return SessionAppPolicy.selectAll().where(p=>p.organizationId.equals(s.organizationId)
      .and(p.applicationId.equals(s.applicationId)).and(p.environmentId.equals(s.environmentId))
      .and(p.branchId.equals(s.branchId))).exec(this.binding.dataset);
  }
  async instances(ctx:RuntimeContext,occurrenceId:string) {
    await this.check(ctx,'read');const s=scopeFields(ctx);
    return SessionInstance.selectAll().where(p=>p.organizationId.equals(s.organizationId)
      .and(p.applicationId.equals(s.applicationId)).and(p.environmentId.equals(s.environmentId))
      .and(p.branchId.equals(s.branchId)).and(p.occurrence.equals({id:occurrenceId}))).exec(this.binding.dataset);
  }
  async attendance(ctx:RuntimeContext,instanceId:string) {
    await this.check(ctx,'read');const s=scopeFields(ctx);
    return Attendance.selectAll().where(p=>p.organizationId.equals(s.organizationId)
      .and(p.applicationId.equals(s.applicationId)).and(p.environmentId.equals(s.environmentId))
      .and(p.branchId.equals(s.branchId)).and(p.instance.equals({id:instanceId}))).exec(this.binding.dataset);
  }
}
