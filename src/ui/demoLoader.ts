import { MemoryVfs } from '../vfs/index.ts';

interface FixtureManifest {
  name: string;
  scenarioPath: string;
  files: string[];
}

export async function loadBuiltInDemoVfs(): Promise<MemoryVfs> {
  const baseUrl = './fixtures/minimal-route/';
  const manifestRes = await fetch(`${baseUrl}manifest.json`);
  if (!manifestRes.ok) {
    throw new Error(`Failed to fetch demo fixture manifest (${manifestRes.status})`);
  }
  const manifest = (await manifestRes.json()) as FixtureManifest;

  const entries: Record<string, Uint8Array> = {};
  await Promise.all(
    manifest.files.map(async (relPath) => {
      const encodedPath = relPath.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(`${baseUrl}${encodedPath}`);
      if (!res.ok) {
        throw new Error(`Failed to fetch fixture file: ${relPath} (${res.status})`);
      }
      entries[relPath] = new Uint8Array(await res.arrayBuffer());
    }),
  );

  return MemoryVfs.fromMap(manifest.name, entries);
}
