import {afterEach,describe,expect,it,vi} from 'vitest';
import {browserSessionRefreshEnvironment} from '../src/client/index.js';
afterEach(()=>vi.unstubAllGlobals());

describe('browser lifecycle binding',()=>{
  it('is inert on server import and reports no browser environment',()=>{
    expect(browserSessionRefreshEnvironment()).toBeNull();
  });
  it('wires and removes visibility, focus, pageshow and connectivity listeners',()=>{
    const page=Object.assign(new EventTarget(),{visibilityState:'visible'});
    const browser=Object.assign(new EventTarget(),{
      navigator:{onLine:true},
      setTimeout:(callback:()=>void,ms:number)=>setTimeout(callback,ms),
      clearTimeout:(handle:ReturnType<typeof setTimeout>)=>clearTimeout(handle),
    });
    vi.stubGlobal('window',browser);vi.stubGlobal('document',page);
    const environment=browserSessionRefreshEnvironment()!;
    const callback=vi.fn();const off=environment.subscribe(callback);
    page.dispatchEvent(new Event('visibilitychange'));
    for(const name of ['focus','pageshow','online','offline'])browser.dispatchEvent(new Event(name));
    expect(callback).toHaveBeenCalledTimes(5);
    page.visibilityState='hidden';browser.navigator.onLine=false;
    expect(environment.isVisible()).toBe(false);
    expect(environment.isOnline()).toBe(false);
    off();off();
    browser.dispatchEvent(new Event('focus'));
    expect(callback).toHaveBeenCalledTimes(5);
  });
});
