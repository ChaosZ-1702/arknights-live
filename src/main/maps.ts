import * as fs from 'node:fs';
import * as path from 'node:path';

export function loadTerrainMap(assetsOrAppRoot: string, levelId: unknown, stage: unknown): unknown | null {
  if (typeof levelId !== 'string' || !/^act3autochess_m\d{2}$/.test(levelId)) return null;
  if (stage !== 'initial' && stage !== 'boss') return null;
  const name = `${levelId.slice('act3autochess_'.length)}-${stage}`;
  const directDir = path.join(assetsOrAppRoot, 'maps', 'tunlab', 'maps');
  const fallbackDir = path.join(assetsOrAppRoot, 'assets', 'maps', 'tunlab', 'maps');
  const directory = fs.existsSync(directDir) ? directDir : fallbackDir;
  try {
    if (!fs.existsSync(path.join(directory, `${name}.webp`))) return null;
    const bundle = JSON.parse(fs.readFileSync(path.join(directory, `${name}.json`), 'utf8'));
    return bundle.levelId === levelId && bundle.stage === stage ? bundle : null;
  } catch {
    return null;
  }
}

export function loadRouteData(root: string): unknown | null {
  try {
    const dataDir = path.join(root, 'data');
    const data = JSON.parse(fs.readFileSync(path.join(dataDir, 'routes.json'), 'utf8'));
    if (!data || typeof data !== 'object' || !data.modes || !data.levels) return null;
    const versionsDir = path.join(dataDir, 'versions');
    if (fs.existsSync(versionsDir)) {
      const versions: Record<string, unknown> = {};
      for (const entry of fs.readdirSync(versionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const verFile = path.join(versionsDir, entry.name, 'routes.json');
        if (!fs.existsSync(verFile)) continue;
        try {
          const archived = JSON.parse(fs.readFileSync(verFile, 'utf8'));
          if (archived && typeof archived === 'object' && archived.modes && archived.levels) {
            versions[entry.name] = archived;
          }
        } catch {
          /* ignore broken archived file */
        }
      }
      if (Object.keys(versions).length) {
        return { ...data, versions };
      }
    }
    return data;
  } catch {
    return null;
  }
}
