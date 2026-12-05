import type {NotificationDispatcher} from '@linked.cm/notifications';
import type {RegistrationAccountAdapter, SessionChange, SessionChangePublisher, SessionViewRefresher} from '../../src/index.js';

/** Typed fixture ports, never defaults for production authorization, delivery or persistence. */
export function sessionContractFixtures() {
  const events: SessionChange[]=[];
  let refreshes=0;
  const accounts: RegistrationAccountAdapter={current:async()=>({accountId:'account-a',personId:'person-a',displayName:'Fixture',storedEmail:'existing@example.test'})};
  const publisher: SessionChangePublisher={publish:async(_ctx,event)=>{events.push({...event});}};
  const refresher: SessionViewRefresher={refresh:async()=>{refreshes++;}};
  const dispatcher: NotificationDispatcher={dispatch:async()=>({state:'skipped',key:'fixture',reason:'ineligible'})};
  return {accounts,publisher,refresher,dispatcher,events,get refreshes(){return refreshes;}};
}
