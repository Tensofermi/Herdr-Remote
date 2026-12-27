import { Connection as Transport, type Link } from '../../../ui/direct/connection';
import { onConnected, setKeepAlive } from '../lib/android';
export { idle, size } from '../../../ui/direct/connection';

declare global {
  interface Window {
    HerdrDirect?: {
      publicKey(): string;
      generationBase?(): number;
      keyState?(): 'empty' | 'ready' | 'locked' | 'invalid' | 'unavailable';
      previousPublicKey?(): string;
      copyPublicKey(): boolean;
      appSettings(): void;
      chatBars?(darkBackground:boolean): void;
      voice(request?: string): void;
      pickImages(request?: string): void;
    };
    __herdrVoice?: (result: string, error: string, request?: string) => void;
    __herdrPhoto?: (jpeg: string, error: string, request?: string) => void;
  }
}

export const keep = () => localStorage.getItem('herdr.keep') === '1';
const base = window.HerdrDirect?.generationBase?.() || Date.now() * 1000 + Math.floor(Math.random() * 100);

export class Connection extends Transport {
  constructor(node:HTMLElement, changed:(s:Link)=>void, warn:(s:string)=>void) {
    super(node,changed,warn,{
      base,
      // Rust reads the device credential directly from the native Keystore.
      credentials: () => ({}),
      onConnected: () => { if (keep()) onConnected(true); },
      onVisible: () => { if (keep()) setKeepAlive(true); },
      onStopped: () => setKeepAlive(false),
    });
  }
}
