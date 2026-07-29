import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

export class JsonStateStore {
  constructor(filePath) {
    this.filePath = resolve(filePath);
  }

  load() {
    if (!existsSync(this.filePath)) return {};
    return JSON.parse(readFileSync(this.filePath, 'utf8'));
  }

  save(snapshot) {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(temporaryPath, this.filePath);
  }

  reset() {
    this.save({});
  }
}
