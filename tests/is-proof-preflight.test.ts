import {expect,it} from 'vitest';
import {preflight,ports} from './fixtures/is-host/supervisor.mjs';
it('requires explicit disposable opt-in and current Node, with a positive isolated control',()=>{
 for(const optIn of [undefined,'yes','production'])expect(()=>preflight({optIn,mode:'storage',node:'24.22.0'})).toThrow();
 expect(()=>preflight({optIn:'owned-disposable',mode:'live',node:'24.22.0'})).toThrow();
 expect(()=>preflight({optIn:'owned-disposable',mode:'storage',node:'23.11.0'})).toThrow();
 expect(()=>preflight({optIn:'owned-disposable',mode:'storage',node:'24.22.0'})).not.toThrow();
 expect(Object.values(ports)).toEqual([49381,49382,49383,49384]);
});
