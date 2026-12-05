import type {GeneratedAddressService, ProviderSnapshot, SessionProvider} from '../../src/index.js';
export interface StubSettings { roomLabel: string }
const snapshot: ProviderSnapshot = {
  ref:{connectionId:'conn-a',providerSessionId:'90071992547409931'},
  common:{title:'Fixture call',kind:'meeting',startUtc:'2026-11-01T18:00:00Z',endUtc:'2026-11-01T19:00:00Z',timezone:'Etc/UTC'},
  revision:'r1',cancelled:false,occurrences:[],settings:{roomLabel:'test'},
};
/** Contract fixture only: deliberately not a queue, Zoom connector or persistence implementation. */
export function nonZoomProvider(): SessionProvider<StubSettings> {
  return {
    kind:'contract-stub',
    capabilities:{sessionKinds:['meeting'],create:true,import:true,registration:true,personalJoinLinks:true,attendance:true,recordings:true,breakoutPreassign:false,hostSurface:false},
    listImportable:async()=>({items:[{ref:snapshot.ref,title:snapshot.common.title,kind:'meeting'}]}),
    read:async()=>snapshot,
    create:async()=>({state:'confirmed',value:snapshot}),
    update:async()=>({state:'confirmed',value:snapshot}),
    cancel:async()=>({state:'confirmed',value:{...snapshot,cancelled:true}}),
    listRegistrants:async()=>({items:[]}),
    register:async(_ctx,input)=>({state:'confirmed',value:{ref:{...input.ref,providerRegistrantId:'registrant-1'},email:input.email,state:'approved'}}),
    cancelRegistration:async()=>({state:'confirmed',value:undefined}),
    attendance:async()=>({items:[]}),
    recordings:async()=>({items:[]}),
  };
}
export const fakeAddressService: GeneratedAddressService = {
  ensure:async()=>({mappingId:'mapping-fixture',address:'fixture@id.example.test'}),
};
