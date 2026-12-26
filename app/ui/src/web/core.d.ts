// The Rust core as WebAssembly (core/crates/vchat-web), made by
// scripts/build-web-core.sh into web-core/ (not in git).
declare module 'vchat-web-core' {
  export default function init(): Promise<unknown>;
  export function use_disk(key: Uint8Array): Promise<void>;
  export function new_signing_key(): Uint8Array<ArrayBuffer>;
  export class Device {
    constructor(server: string, token: string, signingKey: Uint8Array);
    free(): void;
    call(command: string, args: string): string;
    photo_seal(
      chat: string,
      bytes: Uint8Array,
      mime: string | undefined,
      width: number,
      height: number,
      preview: Uint8Array,
    ): number;
    photo_put_url(upload: number): string | undefined;
    photo_ciphertext(upload: number): Uint8Array<ArrayBuffer> | undefined;
    photo_uploaded(upload: number, ok: boolean): string | undefined;
    photo_url(message: string, index: number): string | undefined;
    photo_downloaded(message: string, index: number, ciphertext: Uint8Array): void;
    photo(message: string, index: number): string;
  }
}
