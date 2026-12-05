import {types} from 'node:util';

/** Copy only plain own data. Reject accessors/exotics before evaluating caller code. */
export function snapshotZoomInput<T>(input:T):T {
  const seen=new Set<object>();
  const copy=(value:unknown):unknown=>{
    if(value===null||value===undefined||typeof value==='string'||typeof value==='boolean'||typeof value==='number')return value;
    if(typeof value!=='object'||types.isProxy(value))throw new TypeError('Plain Zoom input data required');
    if(seen.has(value))throw new TypeError('Cyclic Zoom input is unsupported');
    const array=Array.isArray(value),prototype=Object.getPrototypeOf(value);
    if(array?prototype!==Array.prototype:prototype!==Object.prototype&&prototype!==null)throw new TypeError('Plain Zoom input record required');
    const descriptors=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(descriptors);
    if(keys.some(key=>typeof key!=='string'||!('value'in descriptors[key]!)))throw new TypeError('Zoom input accessors and symbols are unsupported');
    seen.add(value);
    let result:unknown;
    if(array){
      const length=descriptors.length!.value as number,items:unknown[]=[];
      if(keys.length!==length+1||keys.some(key=>key!=='length'&&!(typeof key==='string'&&/^(0|[1-9][0-9]*)$/.test(key)&&Number(key)<length)))throw new TypeError('Plain dense Zoom input array required');
      for(let i=0;i<length;i++)items.push(copy(descriptors[String(i)]!.value));result=items;
    }else{
      const record:Record<string,unknown>=Object.create(null) as Record<string,unknown>;
      for(const key of keys as string[])record[key]=copy(descriptors[key]!.value);result=record;
    }
    seen.delete(value);return result;
  };
  return copy(input) as T;
}
