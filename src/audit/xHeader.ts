export type DirectXFormat = 'txt' | 'bin' | 'tzip' | 'bzip' | 'invalid';

export interface DirectXHeaderInfo {
  format: DirectXFormat;
  version: string;
  floatBits: 32 | 64 | null;
  templates: string[];
}

const KNOWN_TEMPLATES = [
  'Frame',
  'FrameTransformMatrix',
  'Mesh',
  'MeshNormals',
  'MeshTextureCoords',
  'MeshMaterialList',
  'MeshVertexColors',
  'Material',
  'TextureFilename',
  'AnimationSet',
  'Animation',
  'AnimationKey',
  'SkinWeights',
  'XSkinMeshHeader',
];

export function inspectDirectXHeader(bytes: Uint8Array): DirectXHeaderInfo {
  if (bytes.length < 16) {
    return { format: 'invalid', version: '', floatBits: null, templates: [] };
  }

  let header = '';
  for (let i = 0; i < 16; i++) {
    header += String.fromCharCode(bytes[i]!);
  }

  // Standard DirectX .x 16-byte header: "xof " + 4-char version + 4-char format + 4-char float-bits
  if (!header.startsWith('xof ')) {
    return { format: 'invalid', version: '', floatBits: null, templates: [] };
  }

  const version = header.slice(4, 8).trim();
  const rawFormat = header.slice(8, 12).trim().toLowerCase();
  const rawBits = header.slice(12, 16).trim();

  let format: DirectXFormat = 'invalid';
  if (rawFormat === 'txt' || rawFormat === 'bin' || rawFormat === 'tzip' || rawFormat === 'bzip') {
    format = rawFormat;
  }

  const floatBits: 32 | 64 | null = rawBits === '0032' ? 32 : rawBits === '0064' ? 64 : null;

  const templates: string[] = [];
  if (format === 'txt') {
    // Scan ASCII text for template keywords followed by optional name and `{`
    const slice = bytes.subarray(16, Math.min(bytes.length, 512 * 1024));
    const rawText = new TextDecoder('latin1').decode(slice);
    // Strip // and # line comments so commented-out templates are not counted
    const text = rawText.replace(/(?:\/\/|#)[^\r\n]*/g, '');
    for (const tpl of KNOWN_TEMPLATES) {
      const re = new RegExp(`\\b${tpl}\\b\\s*[A-Za-z0-9_]*\\s*\\{`);
      if (re.test(text)) {
        templates.push(tpl);
      }
    }
  }

  return { format, version, floatBits, templates };
}
