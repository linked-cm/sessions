import {readKindOf,readKindOfJSON,type ReadQuery,type ReadResult} from '@_linked/core/queries/readQuery';

/** Test-only Core 2.46 read dispatch. Select hooks remain observable for race probes.
 * Unsupported read families fail visibly; this is not a production dataset adapter. */
export function currentRead(select:(query:ReadQuery)=>Promise<unknown>){
  return async <Q extends ReadQuery>(query:Q):Promise<ReadResult<Q>>=>{
    const kind=readKindOf(query);
    if(kind!== 'select'&&kind!== 'count'&&kind!== 'ask')throw new Error('Fixture does not support '+kind);
    if(!('toJSON'in query)||readKindOfJSON(query.toJSON())!==kind)throw new Error('Fixture read kind mismatch');
    const rows=await select(query);
    if(kind==='select')return rows as ReadResult<Q>;
    if(!Array.isArray(rows))throw new Error('Fixture count/ask requires a match array');
    return (kind==='count'?rows.length:rows.length>0) as ReadResult<Q>;
  };
}
