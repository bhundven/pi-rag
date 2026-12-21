//! Fixture: a handful of named symbols so e2e tests can assert retrieval.
export interface Config {
  readonly embedBaseUrl: string;
  readonly rerankBaseUrl: string;
  readonly chunkChars: number;
}

export function loadConfig(path: string): Config {
  return { embedBaseUrl: "", rerankBaseUrl: "", chunkChars: 2000 };
}

export function chunkText(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

export class Indexer {
  constructor(private readonly config: Config) {}
  async index(paths: string[]): Promise<number> {
    return paths.length;
  }
}
