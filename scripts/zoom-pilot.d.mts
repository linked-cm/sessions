import type {EventEmitter} from 'node:events';
import type {Readable, Writable} from 'node:stream';
import type {OperatorPilotHost} from '../tests/fixtures/operator-pilot-live.js';

export type SshChild = EventEmitter & {stdin: Writable; stdout: Readable; stderr?: Readable};
export interface RemotePorts {
  input: Readable;
  output: Writable;
  maxFrameBytes: number;
  abort?: () => void;
}
export interface LocalPorts {
  input: Readable;
  output: Writable;
  openBrowser?: boolean;
  spawn?: (command: string, args: string[], options: {shell: false; stdio: ['pipe', 'pipe', 'pipe']}) => SshChild;
  opener?: (url: string) => Promise<void>;
}
/** prepare is a closed, zero-delivery operation; status may read durable scoped history. */
export declare function serveHost(host: OperatorPilotHost | Promise<OperatorPilotHost>, ports: RemotePorts): Promise<void>;
export declare function runLocal(target: unknown, ports: LocalPorts): Promise<void>;
export declare function sshArguments(target: unknown): string[];
export declare function main(argv?: string[]): Promise<void>;
