// TODO(CLEANUP): 疑似舊 Test 遺留；暫保留 History 依賴，待確認後清理。
/** App-owned Cache inbox. This module reads at most 44 bytes per WAV,
 * never modifies the file or reads PCM.
 */
export interface CacheFilesystem {
  readdir(args: { path: string; directory: 'CACHE' }): Promise<{ files: Array<string | { name: string }> }>;
  getUri(args: { path: string; directory: 'CACHE' }): Promise<{ uri: string }>;
  stat(args: { path: string; directory: 'CACHE' }): Promise<{ size: number }>;
  readFile(args: { path: string; directory: 'CACHE'; offset: number; length: number }):
    Promise<{ data: string | Blob }>;
  rename(args: {
    from: string; fromDirectory: 'CACHE'; to: string; toDirectory: string;
  }): Promise<unknown>;
}
export interface PreviousWav {
  name: string;
  uri: string;
  size: number;
  status: 'valid' | 'invalid';
  detail?: string;
}
export interface RecorderCacheInbox {
  files: PreviousWav[];
  errors: string[];
}
const cacheDirectory = 'CACHE' as const;
const fileName = (entry: string | { name: string }) =>
  typeof entry === 'string' ? entry : entry.name;
const safeName = (name: string) => name !== '.' && name !== '..' &&
  !name.includes('/') && !name.includes('\\') && name.toLowerCase().endsWith('.wav');

/** Serialize only the UI's destructive Cache operations and Start, not audio
 * callbacks. Always release on error, including permission denial. */
let pendingCacheAction = Promise.resolve();
export async function serializeCacheOperation<T>(action: () => Promise<T>): Promise<T> {
  const before = pendingCacheAction;
  let release!: () => void;
  pendingCacheAction = new Promise<void>((resolve) => { release = resolve; });
  await before;
  try { return await action(); }
  finally { release(); }
}

/** Validate the fixed PCM16 RIFF layout emitted by our Encoder. For native
 * Filesystem 8.1+, readFile(offset,length) never loads a long recording.
 * A partial trailing frame makes the file invalid.
 */
export function checkRecorderWavHeader(header: Uint8Array, fileSize: number): string | null {
  if (!Number.isSafeInteger(fileSize) || fileSize < 44 || header.length !== 44) {
    return 'WAV shorter than 44-byte header or invalid file length';
  }
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const tag = (at: number, value: string) =>
    [...value].every((char, i) => header[at + i] === char.charCodeAt(0));
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const channels = u16(22);
  const rate = u32(24);
  const align = channels * 2;
  if (!tag(0, 'RIFF') || !tag(8, 'WAVE') || !tag(12, 'fmt ') ||
      !tag(36, 'data') || u32(16) !== 16 || u16(20) !== 1 ||
      (channels !== 1 && channels !== 2) || rate < 4000 || rate > 192000 ||
      u16(32) !== align || u16(34) !== 16 || u32(28) !== rate * align) {
    return 'Unsupported/corrupt PCM16 WAV header';
  }
  const actualBytes = fileSize - 44;
  if (actualBytes === 0) return 'WAV contains no PCM data';
  if (actualBytes % align !== 0 || actualBytes > 0xffffffff - 36 || u32(40) !== actualBytes || u32(4) !== 36 + actualBytes) {
    return 'WAV data size does not match file';
  }
  return null;
}

async function validateWav(fs: CacheFilesystem, path: string, size: number): Promise<string | null> {
  if (size < 44) return 'WAV shorter than 44-byte header';
  const read = await fs.readFile({ path, directory: cacheDirectory, offset: 0, length: 44 });
  if (typeof read.data !== 'string') return 'Native WAV header was not base64';
  const raw = atob(read.data);
  const header = Uint8Array.from(raw, (char) => char.charCodeAt(0));
  return checkRecorderWavHeader(header, size);
}

/** Keep damaged WAVs visible so users can discard them explicitly. Missing
 * evidence or read errors are INVALID, never silently treated as playable.
 */
export async function inspectRecorderCacheInbox(fs: CacheFilesystem): Promise<RecorderCacheInbox> {
  const result: RecorderCacheInbox = { files: [], errors: [] };
  try {
    const roots = await fs.readdir({ path: '', directory: cacheDirectory });
    if (!roots.files.some((entry) => fileName(entry) === 'recorder')) return result;
    const files = await fs.readdir({ path: 'recorder', directory: cacheDirectory });
    for (const entry of files.files) {
      const name = fileName(entry);
      if (!safeName(name)) continue;
      const path = `recorder/${name}`;
      try {
        const [location, stat] = await Promise.all([
          fs.getUri({ path, directory: cacheDirectory }),
          fs.stat({ path, directory: cacheDirectory }),
        ]);
        let detail: string | null;
        try { detail = await validateWav(fs, path, stat.size); }
        catch (error) { detail = `WAV header read failed: ${String(error)}`; }
        result.files.push({ name, uri: location.uri, size: stat.size,
          status: detail ? 'invalid' : 'valid', ...(detail ? { detail } : {}) });
        if (detail) result.errors.push(`${name}: ${detail}`);
      } catch (error) {
        result.errors.push(`${name}: ${String(error)}`);
      }
    }
  } catch (error) {
    result.errors.push(`Recorder Cache scan failed: ${String(error)}`);
  }
  return result;
}

/** History is App-owned. The UI must verify Recorder idle, re-scan and compare
 * the exact source file while holding serializeCacheOperation before calling.
 */
export async function keepRecorderWav(
  fs: CacheFilesystem, wav: PreviousWav, toPath: string, toDirectory: string,
): Promise<void> {
  if (!safeName(wav.name) || wav.status !== 'valid' || !toPath ||
      !toDirectory || toDirectory === 'CACHE') {
    throw new Error('A validated WAV and safe App History destination are required');
  }
  await fs.rename({ from: `recorder/${wav.name}`, fromDirectory: cacheDirectory,
    to: toPath, toDirectory });
}
