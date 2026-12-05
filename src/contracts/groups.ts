import type {RuntimeContext} from '@linked.cm/notifications';
export interface ApplicationGroup {
  id: string; label: string; personIds: readonly string[];
}
export interface GroupPlan {
  id: string; occurrenceId: string; version: string;
  groups: readonly ApplicationGroup[];
  assignments: Readonly<Record<string, string>>;
  unmatchedPersonIds: readonly string[];
  overrideActorId?: string;
}
export interface ApplicationGroupAdapter {
  read(ctx: RuntimeContext, occurrenceId: string): Promise<readonly ApplicationGroup[]>;
}
