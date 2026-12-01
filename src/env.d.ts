declare module 'demucs-web' {
  type Stereo = { left: Float32Array; right: Float32Array };
  export const CONSTANTS: { DEFAULT_MODEL_URL: string; SAMPLE_RATE: number };
  export class DemucsProcessor {
    constructor(opts: { ort: unknown; sessionOptions?: object; onProgress?: (p: { progress: number }) => void });
    session: { release(): Promise<void> } | null;
    loadModel(model: string | ArrayBuffer): Promise<unknown>;
    separate(left: Float32Array, right: Float32Array): Promise<{ drums: Stereo; bass: Stereo; other: Stereo; vocals: Stereo }>;
  }
}
